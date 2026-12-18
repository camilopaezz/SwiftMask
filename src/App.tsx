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
  formatUpdateAvailableNotice,
} from "./lib/errorCopy";
import { enqueueFromDrop, queueHasWork } from "./lib/queue";
import { cancelQueueProcess } from "./lib/queueRunner";
import { showAppErrorNotice, showAppNotice } from "./lib/showAppErrorNotice";
import { invokeDetectGpu, invokeGetConfig } from "./lib/tauri";
import { applyTheme, persistTheme } from "./lib/theme";
import { checkForUpdate, STARTUP_UPDATE_CHECK_DELAY_MS } from "./lib/updater";
import { usePresentValue } from "./lib/useAnimatedPresence";
import { useKeyboardShortcuts } from "./lib/useKeyboardShortcuts";
import { useTauriFileDrop } from "./lib/useTauriFileDrop";
import {
  onWindowDragDoubleClick,
  onWindowDragMouseDown,
} from "./lib/windowControls";
import { useImageStore } from "./stores/imageStore";
import { resolveQueuePreview, useQueueStore } from "./stores/queueStore";
import {
  refreshModels,
  runBenchmark,
  settingsStore,
  useSettingsStore,
} from "./stores/settingsStore";
import { useUiStore } from "./stores/uiStore";
import "./App.css";

type SettingsShellView = "settings" | "about";

// --duration-normal (the theme variable crossfade) plus a frame.
const THEME_CROSSFADE_MS = 260;

function handleDrop(paths: string[]) {
  if (paths.length) void enqueueFromDrop(paths, settingsStore.getState());
}

function App() {
  const { t } = useTranslation();
  const [settingsView, setSettingsView] = useState<SettingsShellView | null>(
    null,
  );
  const settingsPresence = usePresentValue(settingsView);
  const about = settingsPresence.value === "about";
  const [ready, setReady] = useState(false);
  const [firstRun, setFirstRun] = useState(false);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const settingsCloseRef = useRef<HTMLButtonElement>(null);
  const aboutBackRef = useRef<HTMLButtonElement>(null);
  const aboutEntryRef = useRef<HTMLButtonElement>(null);
  const current = useImageStore((state) => state.current);
  const queueActive = useQueueStore((state) => state.active);
  const selectedQueueItem = useQueueStore(resolveQueuePreview);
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
  const isDragging = useTauriFileDrop(handleDrop);
  const themeSyncedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const listeners = initCurrentImageListeners().catch((err: unknown) => {
      if (cancelled) return;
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
          await runBenchmark(() => !cancelled);
          if (cancelled) return;
          setFirstRun(false);
        }
      } catch (err) {
        console.error("first-run initialization failed", err);
        if (!cancelled) {
          settingsStore.setState({ ep: "cpu" });
          setFirstRun(false);
          showAppNotice(
            formatFirstRunGpuDegradeNotice(),
            "warning",
            "first_run_gpu",
          );
        }
      }

      if (cancelled) return;
      await refreshModels("startup", () => !cancelled);
      if (!cancelled) setReady(true);
    };

    initialize();

    return () => {
      cancelled = true;
      void listeners.then((stop) => stop?.());
    };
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
    const timer = window.setTimeout(async () => {
      try {
        const result = await checkForUpdate();
        if (result.status !== "available") return;
        try {
          if (!cancelled)
            showAppNotice(
              formatUpdateAvailableNotice(result.update.version),
              "info",
              "update_available",
            );
        } finally {
          // Settings opens a fresh resource for install.
          await result.update.close().catch(() => undefined);
        }
      } catch (err) {
        if (!cancelled) console.error("startup update check failed", err);
      }
    }, STARTUP_UPDATE_CHECK_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [ready]);

  const previousView = useRef<SettingsShellView | null>(null);

  useKeyboardShortcuts({
    ready,
    firstRun,
    // Block until exit animation unmounts, not only while `open` is true.
    settingsOpen: settingsPresence.rendered,
    modalBlocksShortcuts,
  });

  useEffect(() => {
    const previous = previousView.current;
    const view = settingsPresence.open ? settingsPresence.value : null;
    previousView.current = view;
    if (view === previous) return;
    if (!view) settingsButtonRef.current?.focus();
    else if (!previous) settingsCloseRef.current?.focus();
    else if (view === "about") aboutBackRef.current?.focus();
    else aboutEntryRef.current?.focus();
  }, [settingsPresence.open, settingsPresence.value]);

  useEffect(() => {
    if (!settingsPresence.open) return;

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setSettingsView(about ? "settings" : null);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [settingsPresence.open, about]);

  // Confirm quit when the queue still has work (running/pending).
  // Note: preventDefault must run before any await, or the close is already gone.
  useEffect(() => {
    const setup = async () => {
      try {
        const win = getCurrentWindow();
        return await win.onCloseRequested(async (event) => {
          if (!queueHasWork(true)) return;
          event.preventDefault();
          const ok = await ask(i18n.t("app.quitBody"), {
            title: i18n.t("app.quitTitle"),
            kind: "warning",
          });
          if (!ok) return;

          await cancelQueueProcess().catch((err) =>
            console.error("cancel queue on quit failed", err),
          );
          // Destroy directly so the close handler does not run twice.
          try {
            await win.destroy();
          } catch (err) {
            console.error("window destroy failed", err);
            await exit(0).catch((error) =>
              console.error("process exit failed", error),
            );
          }
        });
      } catch (err) {
        // Web / non-Tauri: weak beforeunload fallback only.
        console.debug("onCloseRequested unavailable", err);
        const onBeforeUnload = (e: BeforeUnloadEvent) => {
          if (!queueHasWork(true)) return;
          e.preventDefault();
          e.returnValue = "";
        };
        window.addEventListener("beforeunload", onBeforeUnload);
        return () => window.removeEventListener("beforeunload", onBeforeUnload);
      }
    };

    const listener = setup();
    return () => {
      void listener.then((stop) => stop());
    };
  }, []);

  // Frameless window: always mount TitleBar so drag/close work during first-run
  // and cold-start. Blocker overlays content only (CSS leaves titlebar free).
  const preview = queueActive ? selectedQueueItem : current;
  return (
    <div className="app-shell">
      <TitleBar
        ep={ep}
        unavailable={unavailableEp}
        settingsButtonRef={settingsButtonRef}
        onOpenSettings={() =>
          setSettingsView(
            settingsPresence.rendered && about ? "about" : "settings",
          )
        }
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
              inputPath={preview?.inputPath ?? null}
              outputPath={
                preview?.status === "done" ? preview.outputPath : null
              }
              isDragging={isDragging}
            />
            {queueActive && <QueueDrawer />}
          </section>

          {settingsPresence.rendered && (
            <div
              className={`modal-backdrop${settingsPresence.open ? " is-open" : ""}`}
              role="presentation"
              onClick={(e) => {
                if (e.target === e.currentTarget) setSettingsView(null);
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
                    className={`modal-header-start${about ? " has-back" : ""}`}
                  >
                    <button
                      ref={aboutBackRef}
                      type="button"
                      className={`modal-back${about ? " is-visible" : ""}`}
                      aria-label={t("app.back")}
                      aria-hidden={!about}
                      tabIndex={about ? undefined : -1}
                      onClick={() => setSettingsView("settings")}
                    >
                      ←
                    </button>
                    <h2 id="settings-shell-title" className="modal-title">
                      {about ? t("app.about") : t("app.settings")}
                    </h2>
                  </div>
                  <button
                    ref={settingsCloseRef}
                    type="button"
                    className="modal-close"
                    aria-label={
                      about ? t("app.closeAbout") : t("app.closeSettings")
                    }
                    onClick={() => setSettingsView(null)}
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
                      !about ? " is-active" : ""
                    }`}
                    // Single a11y gate for the inactive view (panel itself stays
                    // "shell-open" for fetch lifecycle).
                    inert={about}
                    aria-hidden={about}
                  >
                    <SettingsPanel
                      // Shell open, not view — avoid re-fetch on About → Settings.
                      shellOpen={settingsPresence.open}
                      onOpenAbout={() => setSettingsView("about")}
                      aboutEntryRef={aboutEntryRef}
                    />
                  </div>
                  <div
                    className={`modal-view modal-view--about${
                      about ? " is-active" : ""
                    }`}
                    inert={!about}
                    aria-hidden={!about}
                  >
                    <AboutPanel visible={settingsPresence.open && about} />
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
