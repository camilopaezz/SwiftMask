import { ask } from "@tauri-apps/plugin-dialog";
import type { Update } from "@tauri-apps/plugin-updater";
import { type RefObject, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useUiLocked } from "../lib/busy";
import { epLabel } from "../lib/epLabel";
import {
  formatUnavailableEp,
  formatUpdateCheckFailedCopy,
  formatUpdateInstallFailedCopy,
  formatUpToDateCopy,
} from "../lib/errorCopy";
import { showAppErrorNotice, showAppNotice } from "../lib/showAppErrorNotice";
import {
  invokeClearOutputDir,
  invokeDetectGpu,
  invokePickOutputDir,
  invokeSetEp,
} from "../lib/tauri";
import { THEME_OPTIONS } from "../lib/theme";
import {
  type CheckUpdateResult,
  canCheckForUpdates,
  checkForUpdate,
  classifyUpdaterError,
  installUpdateAndRelaunch,
  type UpdateUiStatus,
} from "../lib/updater";
import {
  refreshRuntimeInfo,
  runBenchmark,
  settingsStore,
  useSettingsStore,
} from "../stores/settingsStore";
import { stageLabel } from "./ProgressBar";

export type SettingsPanelProps = {
  /**
   * Settings shell is open (fetch lifecycle). View visibility / inert is owned
   * by the modal-view wrapper in App so GPU/runtime are not re-fetched on
   * About → Settings return.
   */
  shellOpen: boolean;
  onOpenAbout: () => void;
  aboutEntryRef?: RefObject<HTMLButtonElement | null>;
};

const UPDATE_PILLS = {
  idle: ["settings.pillStable", "neutral"],
  checking: ["settings.pillChecking", "neutral"],
  "up-to-date": ["settings.pillCurrent", "ok"],
  available: ["settings.pillReady", "accent"],
  downloading: ["settings.pillDownloading", "accent"],
  restarting: ["settings.pillRestarting", "accent"],
  error: ["settings.pillFailed", "warn"],
} as const satisfies Record<UpdateUiStatus, readonly [string, string]>;

function reportFailure(operation: string) {
  return (err: unknown) => {
    console.error(`${operation} failed`, err);
    showAppErrorNotice(err);
  };
}

function formatVram(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) return `${gib.toFixed(1)} GiB`;
  const mib = bytes / 1024 ** 2;
  return `${mib.toFixed(0)} MiB`;
}

function formatSeconds(seconds: number): string {
  if (seconds < 0.001) return "<1ms";
  if (seconds < 1) return `${(seconds * 1000).toFixed(0)}ms`;
  return `${seconds.toFixed(3)}s`;
}

export function SettingsPanel({
  shellOpen,
  onOpenAbout,
  aboutEntryRef,
}: SettingsPanelProps) {
  const { t, i18n } = useTranslation();
  const { ep, outputDir, theme, gpuInfo, runtimeInfo, lastJobTimings } =
    useSettingsStore();
  const epLocked = useUiLocked();
  const [loading, setLoading] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateUiStatus>("idle");

  const [updatePercent, setUpdatePercent] = useState<number | null>(null);
  const [check, setCheck] = useState<Promise<CheckUpdateResult> | null>(null);
  const [pendingUpdate, setPendingUpdate] = useState<Update | null>(null);

  const updateVersion = pendingUpdate?.version;

  useEffect(() => {
    if (!shellOpen) return;
    invokeDetectGpu()
      .then((gpuInfo) => settingsStore.setState({ gpuInfo }))
      .catch(reportFailure("detect_gpu"));
    void refreshRuntimeInfo();
  }, [shellOpen]);

  const handleEpChange = (ep: string) => {
    if (epLocked) return;
    return invokeSetEp(ep)
      .then(() => settingsStore.setState({ ep }))
      .catch(reportFailure("set_ep"));
  };

  const changeOutputDir = async (action: "pick" | "clear") => {
    try {
      if (action === "clear") {
        await invokeClearOutputDir();
        settingsStore.setState({ outputDir: null });
      } else {
        const outputDir = await invokePickOutputDir();
        if (outputDir) settingsStore.setState({ outputDir });
      }
    } catch (err) {
      reportFailure(`${action}_output_dir`)(err);
    }
  };

  const handleBenchmark = async () => {
    if (epLocked) return;
    setLoading(true);
    await runBenchmark().catch(reportFailure("benchmark"));
    setLoading(false);
  };

  // The panel owns the native update handle, even if the check finishes after unmount.
  useEffect(() => {
    if (!check) return;
    let closed = false;
    void check
      .then((result) => {
        if (closed) return;
        if (result.status === "unavailable") {
          setUpdateStatus("error");
          showAppNotice(
            formatUpdateCheckFailedCopy(
              i18n.t("errors.updateUnavailable.body"),
            ),
            "warning",
            "update_unavailable",
          );
        } else if (result.status === "up-to-date") {
          setUpdateStatus(result.status);
          showAppNotice(formatUpToDateCopy(), "info", "update_up_to_date");
        } else {
          setPendingUpdate(result.update);
          setUpdateStatus(result.status);
        }
      })
      .catch((err) => {
        if (closed) return;
        console.error("check for updates failed", err);
        setUpdateStatus("error");
        const { code, message } = classifyUpdaterError(err, "check");
        showAppNotice(formatUpdateCheckFailedCopy(message), "error", code);
      });
    return () => {
      closed = true;
      void check
        .then((result) => {
          if (result.status === "available") return result.update.close();
        })
        .catch(() => undefined);
    };
  }, [check, i18n]);

  const handleCheckForUpdates = () => {
    if (!canCheckForUpdates(updateStatus)) return;
    setPendingUpdate(null);
    setUpdatePercent(null);
    setUpdateStatus("checking");
    setCheck(checkForUpdate());
  };

  const handleInstallAndRestart = async () => {
    if (!pendingUpdate || !canCheckForUpdates(updateStatus)) return;
    const { version } = pendingUpdate;
    const confirmed = await ask(t("settings.installConfirm", { version }), {
      title: t("settings.installTitle"),
      kind: "info",
    });
    if (!confirmed) return;

    setUpdateStatus("downloading");
    setUpdatePercent(null);
    try {
      await installUpdateAndRelaunch(pendingUpdate, (progress) => {
        if (progress.percent != null) setUpdatePercent(progress.percent);
        if (progress.phase === "finished") {
          setUpdateStatus("restarting");
        }
      });
      setUpdateStatus("restarting");
    } catch (err) {
      console.error("install update failed", err);
      // Keep the pending Update so the user can retry Install without re-checking.
      setUpdateStatus("available");
      setUpdatePercent(null);
      const { code, message } = classifyUpdaterError(err, "install");
      showAppNotice(formatUpdateInstallFailedCopy(message), "error", code);
    }
  };

  const appVersion = runtimeInfo?.app_version;
  const epOptions = gpuInfo?.available_eps ?? [];

  const [pillKey, tone] = UPDATE_PILLS[updateStatus];
  const pillLabel =
    updateStatus === "downloading" && updatePercent != null
      ? `${updatePercent}%`
      : t(pillKey);

  const updateCardSubLines = (() => {
    switch (updateStatus) {
      case "checking":
        return [t("settings.subLooking")];
      case "up-to-date":
        return [
          appVersion
            ? t("settings.subOnVersionLatest", { version: appVersion })
            : t("settings.subLatestStable"),
        ];
      case "available":
        return [
          t("settings.subReadyToInstall"),
          ...(appVersion
            ? [t("settings.subYoureOn", { version: appVersion })]
            : []),
        ];
      case "downloading":
        return [
          updateVersion
            ? t("settings.subDownloadingVersion", { version: updateVersion })
            : t("settings.subDownloadingUpdate"),
        ];
      case "restarting":
        return [t("settings.subInstallingRestarting")];
      case "error":
        return [t("settings.subCheckFailed")];
      default:
        return appVersion
          ? [t("settings.subOnVersionChannel", { version: appVersion })]
          : [t("settings.subStableChannel")];
    }
  })();

  const showUpdateVersionBadge =
    (updateStatus === "available" ||
      updateStatus === "downloading" ||
      updateStatus === "restarting") &&
    Boolean(updateVersion);

  const checkLabel =
    updateStatus === "checking"
      ? t("settings.checking")
      : t("settings.checkForUpdates");

  return (
    <div className="settings-panel">
      <div className="settings-field">
        <div className="settings-field-label">{t("settings.theme")}</div>
        <div
          className="settings-seg"
          style={{
            ["--seg-count" as string]: String(THEME_OPTIONS.length),
            ["--seg-index" as string]: String(
              Math.max(
                0,
                THEME_OPTIONS.findIndex((opt) => opt.value === theme),
              ),
            ),
          }}
        >
          <span className="settings-seg-indicator" aria-hidden />
          {THEME_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className="settings-seg-btn"
              aria-pressed={theme === opt.value}
              onClick={() => settingsStore.setState({ theme: opt.value })}
            >
              {t(opt.labelKey)}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-field">
        <div className="settings-field-label">
          {t("settings.executionProvider")}
        </div>
        <div className="settings-provider-block">
          <div className="settings-ep-chips">
            {epOptions.length === 0 ? (
              <span className="settings-provider-status">
                {t("settings.detectingProviders")}
              </span>
            ) : (
              epOptions.map((epOption) => (
                <button
                  key={epOption}
                  type="button"
                  className="settings-ep-chip"
                  aria-pressed={ep === epOption}
                  disabled={epLocked}
                  title={epLocked ? t("settings.epLockedTitle") : undefined}
                  onClick={() => void handleEpChange(epOption)}
                >
                  {epLabel(epOption)}
                </button>
              ))
            )}
          </div>
          <button
            type="button"
            className="settings-mini-bench"
            onClick={handleBenchmark}
            disabled={loading || epLocked}
            title={
              epLocked
                ? t("settings.benchmarkLockedTitle")
                : t("settings.benchmarkTitle")
            }
          >
            <span className="settings-mini-bench-icon" aria-hidden="true">
              <svg
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                focusable="false"
                aria-hidden="true"
              >
                <path d="M2.5 8a5.5 5.5 0 0 1 9.6-3.7M13.5 8a5.5 5.5 0 0 1-9.6 3.7" />
                <path d="M12.5 2.5v2.8H9.7M3.5 13.5v-2.8h2.8" />
              </svg>
            </span>
            {loading ? t("settings.benchmarkRunning") : t("settings.benchmark")}
          </button>
        </div>
        {loading ? (
          <div className="settings-provider-status">
            {t("settings.benchmarking")}
          </div>
        ) : epLocked ? (
          <div className="settings-provider-status">
            {t("settings.lockedWhileQueue")}
          </div>
        ) : null}
        {!loading &&
          (gpuInfo?.unavailable_eps ?? []).map((unavailable) => (
            <div
              key={unavailable.ep}
              className="settings-provider-status settings-provider-unavailable"
              title={unavailable.detail}
            >
              {formatUnavailableEp(unavailable.ep, unavailable.kind)}
            </div>
          ))}
      </div>

      <div className="settings-field">
        <div className="settings-field-head">
          <div className="settings-field-label">
            {t("settings.outputDirectory")}
          </div>
          {outputDir ? (
            <button
              type="button"
              className="settings-path-reset"
              aria-label={t("settings.resetOutputDirAria")}
              title={t("settings.resetOutputDirTitle")}
              onClick={() => void changeOutputDir("clear")}
            >
              {t("common.reset")}
            </button>
          ) : null}
        </div>
        <div className="settings-path-row">
          <div
            className="settings-path-value"
            title={outputDir ?? t("settings.sameAsInputDefault")}
          >
            <span>{outputDir ?? t("settings.sameAsInput")}</span>
          </div>
          <button
            type="button"
            aria-label={
              outputDir
                ? t("settings.changeOutputDirAria", { path: outputDir })
                : t("settings.chooseOutputDirAria")
            }
            onClick={() => void changeOutputDir("pick")}
          >
            {t("common.browse")}
          </button>
        </div>
      </div>

      {/* S2: sparse rules — prefs | system | about (footer keeps its own rule). */}
      <hr className="settings-rule" />

      <div className="settings-field">
        <div className="settings-update-card">
          <div className="settings-update-head">
            <div className="settings-update-copy">
              <div className="settings-update-title-row">
                <div className="settings-update-title">
                  {t("settings.updates")}
                </div>
                {showUpdateVersionBadge ? (
                  <span className="settings-update-ver-badge">
                    {updateVersion}
                  </span>
                ) : null}
              </div>
              <div className="settings-update-sub">
                {updateCardSubLines.map((line) => (
                  <div key={line}>{line}</div>
                ))}
              </div>
            </div>
            <span className={`settings-status-pill tone-${tone}`}>
              <span className="settings-status-dot" aria-hidden="true" />
              {pillLabel}
            </span>
          </div>
          <div className="settings-update-actions">
            <button
              type="button"
              onClick={handleCheckForUpdates}
              disabled={!canCheckForUpdates(updateStatus)}
            >
              {checkLabel}
            </button>
            {updateStatus === "available" && pendingUpdate && (
              <button
                type="button"
                className="btn-primary"
                onClick={handleInstallAndRestart}
              >
                {t("settings.installAndRestart")}
              </button>
            )}
            {(updateStatus === "downloading" ||
              updateStatus === "restarting") && (
              <button type="button" disabled>
                {updateStatus === "downloading" && updatePercent != null
                  ? t("settings.downloadingPercent", { percent: updatePercent })
                  : pillLabel}
              </button>
            )}
          </div>
        </div>
      </div>

      {(gpuInfo || (lastJobTimings && lastJobTimings.stages.length > 0)) && (
        <hr className="settings-rule" />
      )}

      {gpuInfo && (
        <div className="settings-meta">
          <div>{t("settings.gpu", { vendor: gpuInfo.vendor })}</div>
          <div>
            {t("settings.vram", {
              value:
                gpuInfo.vram_bytes != null
                  ? formatVram(gpuInfo.vram_bytes)
                  : t("settings.vramUnknown"),
            })}
          </div>
          <div>
            {t("settings.eps", {
              list: gpuInfo.available_eps
                .map((epOption) => epLabel(epOption))
                .join(", "),
            })}
          </div>
          <div>{t("settings.opt", { value: gpuInfo.optimization })}</div>
        </div>
      )}

      {lastJobTimings && lastJobTimings.stages.length > 0 && (
        <div className="settings-meta">
          <div>{t("settings.lastJob")}</div>
          {lastJobTimings.stages.map((timing) => (
            <div key={timing.stage}>
              {stageLabel(timing.stage, t)}: {formatSeconds(timing.seconds)}
            </div>
          ))}
          <div>
            {t("settings.total", {
              value: formatSeconds(lastJobTimings.total_seconds),
            })}
          </div>
        </div>
      )}

      <div className="settings-footer">
        <button
          ref={aboutEntryRef}
          type="button"
          className="settings-about-link"
          onClick={onOpenAbout}
        >
          {t("settings.aboutAndLicenses")}
        </button>
      </div>
    </div>
  );
}
