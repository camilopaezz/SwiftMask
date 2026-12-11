import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask } from "@tauri-apps/plugin-dialog";
import { exit } from "@tauri-apps/plugin-process";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import appLogoSvg from "./assets/app-logo.svg?raw";
import { AboutPanel } from "./components/AboutPanel";
import { AppNotice } from "./components/AppNotice";
import { FileBlock } from "./components/FileBlock";
import { ImagePanel } from "./components/ImagePanel";
import { InlineSvg } from "./components/InlineSvg";
import { ModeSelector } from "./components/ModeSelector";
import { PreviewCanvas } from "./components/PreviewCanvas";
import { QueueDrawer } from "./components/QueueDrawer";
import { SettingsPanel } from "./components/SettingsPanel";
import { TitleBar } from "./components/TitleBar";
import i18n from "./i18n";
import { initCurrentImageListeners, syncOutputPath } from "./lib/currentImage";
import {
  formatFirstRunGpuDegradeNotice,
  formatModelsUnavailableNotice,
  formatUpdateAvailableNotice,
} from "./lib/errorCopy";
import { PREFERRED_DEFAULT_MODE, parseModelPrecision } from "./lib/models";
import {
  clearQueue,
  enqueueFromDrop,
  openFolderAsQueue,
  selectQueueItem,
} from "./lib/queue";
import { cancelQueueProcess, isQueueRunActive } from "./lib/queueRunner";
import { showAppErrorNotice, showAppNotice } from "./lib/showAppErrorNotice";
import {
  invokeDetectGpu,
  invokeGetConfig,
  invokeListModels,
  invokeRunBenchmark,
} from "./lib/tauri";
import { applyTheme, persistTheme } from "./lib/theme";
import { checkForUpdate, STARTUP_UPDATE_CHECK_DELAY_MS } from "./lib/updater";
import { useAnimatedPresence } from "./lib/useAnimatedPresence";
import { useKeyboardShortcuts } from "./lib/useKeyboardShortcuts";
import { useTauriFileDrop } from "./lib/useTauriFileDrop";
import {
  onWindowDragDoubleClick,
  onWindowDragMouseDown,
} from "./lib/windowControls";
import { useImageStore } from "./stores/imageStore";
import {
  queueStore,
  resolveQueuePreviewId,
  useQueueStore,
} from "./stores/queueStore";
import { settingsStore, useSettingsStore } from "./stores/settingsStore";
import { useUiStore } from "./stores/uiStore";
import "./App.css";

type SettingsShellView = "settings" | "about";

// --duration-normal (the theme variable crossfade) plus a frame.
const THEME_CROSSFADE_MS = 260;

function App() {
  const { t } = useTranslation();
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [settingsView, setSettingsView] =
    useState<SettingsShellView>("settings");
  // Match --duration-normal (220ms) on .modal-backdrop / .modal-card.
  const settingsPresence = useAnimatedPresence(settingsVisible);
  const [ready, setReady] = useState(false);
  const [firstRun, setFirstRun] = useState(false);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const settingsCloseRef = useRef<HTMLButtonElement>(null);
  const aboutBackRef = useRef<HTMLButtonElement>(null);
  const aboutEntryRef = useRef<HTMLButtonElement>(null);
  const current = useImageStore((state) => state.current);
  const queueActive = useQueueStore((state) => state.active);
  const queueItems = useQueueStore((state) => state.items);
  const queueSelectedId = useQueueStore((state) => state.selectedId);
  const queuePinnedId = useQueueStore((state) => state.pinnedId);
  const ep = useSettingsStore((state) => state.ep);
  const unavailableEp = useSettingsStore(
    (state) =>
      state.gpuInfo?.unavailable_eps?.find(
        (u) => u.ep === state.ep?.toLowerCase(),
      ) ?? null,
  );
  const mode = useSettingsStore((state) => state.mode);
  const outputDir = useSettingsStore((state) => state.outputDir);
  const theme = useSettingsStore((state) => state.theme);
  const modalBlocksShortcuts = useUiStore(
    (state) => state.modalBlocksShortcuts,
  );
  const { isDragging, paths } = useTauriFileDrop();
  const lastProcessedRef = useRef<string[] | null>(null);
  const themeSyncedRef = useRef(false);

  const selectedQueueItem = queueActive
    ? (() => {
        const id = resolveQueuePreviewId({
          items: queueItems,
          selectedId: queueSelectedId,
          pinnedId: queuePinnedId,
        });
        return queueItems.find((i) => i.id === id) ?? queueItems[0] ?? null;
      })()
    : null;

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;

    initCurrentImageListeners()
      .then((unsub) => {
        if (cancelled) {
          unsub();
        } else {
          unsubscribe = unsub;
        }
      })
      .catch((err: unknown) => {
        console.error("inference listeners failed", err);
        showAppErrorNotice(err, { code: "listeners_failed" });
      });

    const initialize = async () => {
      try {
        const config = await invokeGetConfig();
        if (cancelled) return;
        settingsStore.setState({
          ep: config.execution_provider,
          outputDir: config.output_dir,
          modelPrecision: parseModelPrecision(config.model_precision),
        });
        if (
          config.execution_provider &&
          config.execution_provider.toLowerCase() !== "cpu"
        ) {
          // Check the saved GPU provider in the background (about a second,
          // in a child process) so the title bar can say if jobs will run on
          // CPU instead. Failures only matter for that hint.
          void invokeDetectGpu()
            .then((gpuInfo) => {
              if (!cancelled) settingsStore.setState({ gpuInfo });
            })
            .catch((err: unknown) => {
              console.error("startup detect_gpu failed", err);
            });
        }
        if (!config.execution_provider) {
          setFirstRun(true);
          // The benchmark checks each GPU provider and returns the result, so
          // a separate detect_gpu call would only check them twice.
          const result = await invokeRunBenchmark();
          if (cancelled) return;
          settingsStore.setState({ gpuInfo: result.gpu });
          const updated = await invokeGetConfig();
          if (cancelled) return;
          settingsStore.setState({ ep: updated.execution_provider });
          // EP work is done; drop the acceleration copy before mode reconcile.
          if (!cancelled) setFirstRun(false);
        }
      } catch (err) {
        console.error("first-run initialization failed", err);
        if (!cancelled) {
          settingsStore.setState({ ep: "cpu" });
          setFirstRun(false);
          showAppErrorNotice(err, {
            severity: "warning",
            copy: formatFirstRunGpuDegradeNotice(),
            code: "first_run_gpu",
          });
        }
      }

      // Single list_models for cold start: catalog + mode for ModeSelector / Process.
      // Uses the generic !ready blocker (not the first-run acceleration message).
      try {
        const models = await invokeListModels();
        if (!cancelled) {
          // Seed preferred mode before catalog reconcile (strict: never Turbo).
          settingsStore.setState({ mode: PREFERRED_DEFAULT_MODE });
          settingsStore.getState().applyModels(models);
        }
      } catch (err) {
        console.error("failed to list models during init", err);
        if (!cancelled) {
          // Empty catalog — Process stays blocked until list_models works.
          settingsStore.setState({ mode: PREFERRED_DEFAULT_MODE, models: [] });
          showAppErrorNotice(err, {
            severity: "warning",
            copy: formatModelsUnavailableNotice(),
            code: "first_run_models",
          });
        }
      }

      if (!cancelled) {
        setReady(true);
      }
    };

    initialize();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  // Window-level drop → queue. Highlight is preview-only via isDragging.
  useEffect(() => {
    if (!paths || paths.length === 0) return;
    if (lastProcessedRef.current === paths) return;
    lastProcessedRef.current = paths;
    void enqueueFromDrop(paths, { mode, outputDir });
  }, [paths, outputDir, mode]);

  // DEV computer-use helpers (not production shortcuts).
  // Ctrl+Alt+Q multi-drop; F open folder fixture; C clear; J next row.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey && event.altKey)) return;
      const k = event.key.toLowerCase();
      if (k === "q") {
        event.preventDefault();
        window.__swiftmaskInjectDrop?.([
          "/tmp/swiftmask-cp1-fixtures/photo-a.png",
          "/tmp/swiftmask-cp1-fixtures/photo-b.png",
          "/tmp/swiftmask-cp1-fixtures/photo-c.png",
        ]);
        return;
      }
      if (k === "f") {
        event.preventDefault();
        const { mode: m, outputDir: o } = settingsStore.getState();
        void openFolderAsQueue("/tmp/swiftmask-cp4-folder", {
          mode: m,
          outputDir: o,
        });
        return;
      }
      if (k === "c") {
        event.preventDefault();
        void clearQueue();
        return;
      }
      if (k === "j") {
        event.preventDefault();
        const { items, selectedId } = queueStore.getState();
        if (items.length === 0) return;
        const idx = Math.max(
          0,
          items.findIndex((i) => i.id === selectedId),
        );
        const next = items[(idx + 1) % items.length];
        if (next) selectQueueItem(next.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    syncOutputPath({ mode, outputDir });
  }, [mode, outputDir]);

  // Keep the DOM + localStorage in sync with the theme store. `main.tsx`
  // applies and reads the initial value pre-paint; skip the first run here.
  // The theme variables crossfade on :root (App.css); `is-theme-switching`
  // pauses elements' own color transitions for that beat.
  useEffect(() => {
    if (!themeSyncedRef.current) {
      themeSyncedRef.current = true;
      applyTheme(theme);
      return;
    }
    const root = document.documentElement;
    root.classList.add("is-theme-switching");
    applyTheme(theme);
    persistTheme(theme);
    const timer = window.setTimeout(() => {
      root.classList.remove("is-theme-switching");
    }, THEME_CROSSFADE_MS);
    return () => {
      window.clearTimeout(timer);
      root.classList.remove("is-theme-switching");
    };
  }, [theme]);

  // Silent signed-updater check after cold start (stable channel only).
  // Failures stay in the console — no error banner on startup.
  useEffect(() => {
    if (!ready) return;

    let cancelled = false;
    let heldUpdate: { close: () => Promise<void> } | null = null;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const result = await checkForUpdate();
          if (cancelled) {
            if (result.status === "available") {
              await result.update.close().catch(() => undefined);
            }
            return;
          }
          if (result.status !== "available") return;
          heldUpdate = result.update;
          showAppNotice(
            formatUpdateAvailableNotice(result.info.version),
            "info",
            "update_available",
          );
          // Notice is dismiss-only; Settings owns install. Close the resource
          // so a later Settings check opens a fresh one.
          await result.update.close().catch(() => undefined);
          heldUpdate = null;
        } catch (err) {
          if (!cancelled) {
            console.error("startup update check failed", err);
          }
        }
      })();
    }, STARTUP_UPDATE_CHECK_DELAY_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      void heldUpdate?.close().catch(() => undefined);
    };
  }, [ready]);

  const settingsWasOpenRef = useRef(settingsPresence.open);
  const prevSettingsViewRef = useRef(settingsView);

  useKeyboardShortcuts({
    ready,
    firstRun,
    // Block until exit animation unmounts, not only while `open` is true.
    settingsOpen: settingsPresence.rendered,
    modalBlocksShortcuts,
  });

  // Reset after exit animation unmounts so the fade still shows About if that
  // was the active view. Next open always starts on Settings.
  useEffect(() => {
    if (!settingsPresence.rendered) {
      setSettingsView("settings");
    }
  }, [settingsPresence.rendered]);

  useEffect(() => {
    const wasOpen = settingsWasOpenRef.current;
    const prevView = prevSettingsViewRef.current;
    settingsWasOpenRef.current = settingsPresence.open;
    prevSettingsViewRef.current = settingsView;

    if (!settingsPresence.open) {
      if (wasOpen) {
        settingsButtonRef.current?.focus();
      }
      return;
    }

    // Shell just opened → focus close (Settings is the initial view).
    if (!wasOpen) {
      settingsCloseRef.current?.focus();
      return;
    }

    // Navigated Settings → About → focus Back.
    if (settingsView === "about" && prevView !== "about") {
      aboutBackRef.current?.focus();
      return;
    }

    // Navigated About → Settings (Back / Escape) → focus About entry.
    if (settingsView === "settings" && prevView === "about") {
      aboutEntryRef.current?.focus();
    }
  }, [settingsPresence.open, settingsView]);

  useEffect(() => {
    if (!settingsPresence.open) return;

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (settingsView === "about") {
        setSettingsView("settings");
      } else {
        setSettingsVisible(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [settingsPresence.open, settingsView]);

  // Confirm quit when the queue still has work (running/pending).
  // Note: preventDefault must run before any await, or the close is already gone.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    const queueHasLiveWork = () => {
      const q = queueStore.getState();
      return (
        q.running ||
        isQueueRunActive() ||
        q.items.some((i) => i.status === "pending" || i.status === "processing")
      );
    };

    const forceQuit = async () => {
      const win = getCurrentWindow();
      try {
        await win.destroy();
        return;
      } catch (err) {
        console.error("window destroy failed", err);
      }
      // Last resort — process:default includes allow-exit.
      try {
        await exit(0);
      } catch (err) {
        console.error("process exit failed", err);
      }
    };

    const setup = async () => {
      try {
        const win = getCurrentWindow();
        const fn = await win.onCloseRequested(async (event) => {
          if (!queueHasLiveWork()) {
            // Idle: allow the default close path (win.close / titlebar ×).
            return;
          }

          // Async confirm — hold the close until the user decides.
          event.preventDefault();
          const ok = await ask(i18n.t("app.quitBody"), {
            title: i18n.t("app.quitTitle"),
            kind: "warning",
          });
          if (!ok) return;

          try {
            if (isQueueRunActive() || queueStore.getState().running) {
              await cancelQueueProcess();
            }
          } catch (err) {
            console.error("cancel queue on quit failed", err);
          }
          // destroy (not close) so we don't re-enter this handler.
          await forceQuit();
        });
        if (cancelled) {
          fn();
          return;
        }
        unlisten = fn;
      } catch (err) {
        // Web / non-Tauri: weak beforeunload fallback only.
        if (cancelled) return;
        console.debug("onCloseRequested unavailable", err);
        const onBeforeUnload = (e: BeforeUnloadEvent) => {
          if (!queueHasLiveWork()) return;
          e.preventDefault();
          e.returnValue = "";
        };
        window.addEventListener("beforeunload", onBeforeUnload);
        unlisten = () =>
          window.removeEventListener("beforeunload", onBeforeUnload);
      }
    };

    void setup();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const openAbout = () => {
    setSettingsView("about");
  };

  const backToSettings = () => {
    setSettingsView("settings");
  };

  const closeSettingsShell = () => {
    setSettingsVisible(false);
  };

  // Frameless window: always mount TitleBar so drag/close work during first-run
  // and cold-start. Blocker overlays content only (CSS leaves titlebar free).
  const previewInputPath = queueActive
    ? (selectedQueueItem?.inputPath ?? null)
    : (current?.inputPath ?? null);
  const previewOutputPath = queueActive
    ? selectedQueueItem?.status === "done" && selectedQueueItem.outputPath
      ? selectedQueueItem.outputPath
      : null
    : (current?.outputPath ?? null);
  const canCompare = queueActive
    ? selectedQueueItem?.status === "done" &&
      Boolean(selectedQueueItem.inputPath && selectedQueueItem.outputPath)
    : current?.status === "done" &&
      Boolean(current.inputPath && current.outputPath);

  return (
    <div className="app-shell">
      <TitleBar
        ep={ep}
        unavailable={unavailableEp}
        settingsButtonRef={settingsButtonRef}
        onOpenSettings={() => setSettingsVisible(true)}
      />

      <AppNotice />

      {/* U14: first-run acceleration detector only — not a generic cold-start splash. */}
      {firstRun && (
        <div className="fullscreen-blocker" role="status">
          {t("app.detectingAcceleration")}
        </div>
      )}

      {!ready && !firstRun && (
        <div
          className="fullscreen-blocker"
          role="status"
          aria-busy="true"
          aria-label={t("app.loadingModelsAria")}
        >
          {t("app.loadingModels")}
        </div>
      )}

      {!ready && (
        <aside
          className="app-rail app-rail--placeholder"
          aria-hidden
          data-tauri-drag-region
          onMouseDown={onWindowDragMouseDown}
          onDoubleClick={onWindowDragDoubleClick}
        />
      )}

      {ready && (
        <>
          <aside className="app-rail">
            <div
              className="app-rail-brand"
              data-tauri-drag-region
              onMouseDown={onWindowDragMouseDown}
              onDoubleClick={onWindowDragDoubleClick}
            >
              <InlineSvg
                svg={appLogoSvg}
                role="img"
                aria-label={t("app.logoAria")}
              />
            </div>

            {/* Scrollable controls; footer stays pinned so Process/Cancel survive short tiles. */}
            <div className="app-rail-scroll">
              <div className="app-rail-section">
                <FileBlock />
              </div>

              <div className="app-rail-section">
                <ModeSelector />
              </div>
            </div>

            <div className="app-rail-footer">
              <ImagePanel />
            </div>
          </aside>

          <section
            className={`app-preview${queueActive ? " has-queue-drawer" : ""}`}
            aria-label={t("app.preview")}
          >
            <PreviewCanvas
              inputPath={previewInputPath}
              outputPath={previewOutputPath}
              canCompare={canCompare}
              isDragging={isDragging}
            />
            {queueActive && <QueueDrawer />}
          </section>

          {settingsPresence.rendered && (
            <div
              className={`modal-backdrop${settingsPresence.open ? " is-open" : ""}`}
              role="presentation"
              onClick={(e) => {
                if (e.target === e.currentTarget) closeSettingsShell();
              }}
            >
              <div
                className={`modal-card${settingsPresence.open ? " is-open" : ""}`}
                role="dialog"
                aria-modal="true"
                aria-labelledby="settings-shell-title"
              >
                <div className="modal-header">
                  <div
                    className={`modal-header-start${
                      settingsView === "about" ? " has-back" : ""
                    }`}
                  >
                    <button
                      ref={aboutBackRef}
                      type="button"
                      className={`modal-back${settingsView === "about" ? " is-visible" : ""}`}
                      aria-label={t("app.back")}
                      aria-hidden={settingsView !== "about"}
                      tabIndex={settingsView === "about" ? undefined : -1}
                      onClick={backToSettings}
                    >
                      ←
                    </button>
                    <h2 id="settings-shell-title" className="modal-title">
                      {settingsView === "about"
                        ? t("app.about")
                        : t("app.settings")}
                    </h2>
                  </div>
                  <button
                    ref={settingsCloseRef}
                    type="button"
                    className="modal-close"
                    aria-label={
                      settingsView === "about"
                        ? t("app.closeAbout")
                        : t("app.closeSettings")
                    }
                    onClick={closeSettingsShell}
                  >
                    ✕
                  </button>
                </div>
                {/* Keep both mounted for the shell lifetime so Settings does not
                    re-fetch GPU/runtime on every About → Settings return.
                    Crossfade + directional slide is CSS-driven via is-active. */}
                <div className="modal-view-stack">
                  <div
                    className={`modal-view modal-view--settings${
                      settingsView === "settings" ? " is-active" : ""
                    }`}
                    // Single a11y gate for the inactive view (panel itself stays
                    // "shell-open" for fetch lifecycle).
                    inert={settingsView !== "settings" ? true : undefined}
                    aria-hidden={settingsView !== "settings"}
                  >
                    <SettingsPanel
                      // Shell open, not view — avoid re-fetch on About → Settings.
                      shellOpen={settingsPresence.open}
                      onOpenAbout={openAbout}
                      aboutEntryRef={aboutEntryRef}
                    />
                  </div>
                  <div
                    className={`modal-view modal-view--about${
                      settingsView === "about" ? " is-active" : ""
                    }`}
                    inert={settingsView !== "about" ? true : undefined}
                    aria-hidden={settingsView !== "about"}
                  >
                    <AboutPanel
                      visible={
                        settingsPresence.open && settingsView === "about"
                      }
                    />
                  </div>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default App;
