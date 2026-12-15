import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useUiLocked } from "../lib/busy";
import {
  cancelProcess,
  isCancelPending,
  startProcess,
} from "../lib/currentImage";
import { formatError } from "../lib/errorCopy";
import { isProcessableMode } from "../lib/models";
import { cancelQueueProcess, startQueueProcess } from "../lib/queueRunner";
import { revealPath } from "../lib/revealPath";
import { usePresentValue } from "../lib/useAnimatedPresence";
import { useImageStore } from "../stores/imageStore";
import {
  fileNameFromPath,
  summarizeQueue,
  useQueueStore,
} from "../stores/queueStore";
import { useSettingsStore } from "../stores/settingsStore";
import { useUiStore } from "../stores/uiStore";
import { Collapse } from "./Collapse";
import { ProgressBar, stageLabel } from "./ProgressBar";

export function ImagePanel() {
  const { t } = useTranslation();
  const current = useImageStore((state) => state.current);
  const queueActive = useQueueStore((state) => state.active);
  const queueItems = useQueueStore((state) => state.items);
  const queueRunning = useQueueStore((state) => state.running);
  const mode = useSettingsStore((state) => state.mode);
  const models = useSettingsStore((state) => state.models);
  const modalBlocksShortcuts = useUiStore(
    (state) => state.modalBlocksShortcuts,
  );
  const starting = useImageStore((state) => state.starting);
  const cancelPending = useImageStore(isCancelPending);
  const busy = useUiLocked();
  const [cancelling, setCancelling] = useState(false);
  const cancellingRef = useRef(false);

  const isProcessing = current?.status === "processing";
  const showCancel = queueActive
    ? queueRunning || cancelling
    : isProcessing || cancelling || cancelPending;
  const hasImage = Boolean(current);
  const isDone = current?.status === "done";
  const canShowInFolder = isDone && Boolean(current?.outputPath);
  // Strict: never Process on Turbo or an undownloaded quality mode.
  const modeReady = isProcessableMode(mode, models);

  const { pending, done, failed, processing } = summarizeQueue(queueItems);

  const processDisabled =
    busy ||
    cancelling ||
    !modeReady ||
    modalBlocksShortcuts ||
    (queueActive ? !pending : !hasImage);

  const handleProcess = () => {
    if (!processDisabled)
      void (queueActive ? startQueueProcess() : startProcess());
  };

  const handleCancel = async () => {
    if (cancellingRef.current || !showCancel) return;
    cancellingRef.current = true;
    setCancelling(true);
    try {
      await (queueActive ? cancelQueueProcess() : cancelProcess());
    } finally {
      cancellingRef.current = false;
      setCancelling(false);
    }
  };

  const progress = usePresentValue(
    queueActive ? queueRunning && processing : isProcessing && current,
  );
  const showInFolder = usePresentValue(
    canShowInFolder && !showCancel && !queueActive,
  );

  const errorTitle = current?.error
    ? formatError(current.error.code, current.error.message).title
    : null;

  let statusText: string | null;
  if (queueActive) {
    if (queueRunning && processing) {
      statusText = t("imagePanel.queueRunningStatus", {
        done,
        total: queueItems.length,
        name: fileNameFromPath(processing.inputPath),
        stage: stageLabel(processing.stage, t),
      });
    } else if (cancelling) {
      statusText = t("status.cancelling");
    } else {
      statusText = t(
        failed
          ? "imagePanel.queueIdleStatusWithFailed"
          : "imagePanel.queueIdleStatus",
        { total: queueItems.length, pending, failed },
      );
    }
  } else if (!current) {
    statusText = t("imagePanel.nothingToProcess");
  } else if (isProcessing) {
    statusText = null;
  } else if (cancelling) {
    statusText = t("status.cancelling");
  } else if (errorTitle) {
    statusText = t("imagePanel.statusWithError", {
      status: t(`status.${current.status}`),
      error: errorTitle,
    });
  } else {
    statusText = t(`status.${current.status}`);
  }

  return (
    <div className="image-panel">
      {progress.rendered && progress.value && (
        <Collapse open={progress.open}>
          {/* Keyed per job so the fill starts from 0, not slides back. */}
          <ProgressBar
            key={progress.value.id}
            stage={progress.value.stage}
            progress={progress.value.progress}
          />
        </Collapse>
      )}

      {statusText !== null && (
        <div
          className={`image-panel-status${current?.status === "error" || failed > 0 ? " is-error" : ""}`}
        >
          {statusText}
        </div>
      )}

      <div className="image-panel-actions">
        {showInFolder.rendered && (
          <Collapse open={showInFolder.open}>
            <button
              type="button"
              onClick={() =>
                current?.outputPath && void revealPath(current.outputPath)
              }
            >
              {t("imagePanel.showInFolder")}
            </button>
          </Collapse>
        )}

        {!showCancel ? (
          <button
            type="button"
            className="btn-primary"
            title={
              queueActive
                ? t("imagePanel.processPendingTitle")
                : t("imagePanel.processTitle")
            }
            onClick={handleProcess}
            disabled={processDisabled}
            aria-disabled={processDisabled}
          >
            {starting
              ? t("status.starting")
              : queueActive
                ? pending > 0
                  ? t("imagePanel.processAll")
                  : t("imagePanel.process")
                : isDone
                  ? t("imagePanel.reRun")
                  : t("imagePanel.process")}
          </button>
        ) : (
          <button
            type="button"
            className="btn-primary"
            title={t("imagePanel.cancelTitle")}
            onClick={handleCancel}
            disabled={cancelling}
            aria-disabled={cancelling}
          >
            {cancelling ? t("status.cancelling") : t("common.cancel")}
          </button>
        )}
      </div>
    </div>
  );
}
