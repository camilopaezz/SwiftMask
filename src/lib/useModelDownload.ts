import { useEffect, useRef, useState } from "react";
import { refreshModels, selectDownloadedModel } from "../stores/settingsStore";
import { uiStore } from "../stores/uiStore";
import { formatDownloadCancelUnconfirmedNotice } from "./errorCopy";
import { isModelReady, type ModelMeta } from "./models";
import { needsNcLicenseAck, setNcLicenseAck } from "./ncLicense";
import { isCancelledError, parseAppError } from "./parseAppError";
import { showAppNotice } from "./showAppErrorNotice";
import {
  invokeCancelDownload,
  invokeDownloadModel,
  listenModelDownload,
} from "./tauri";
import { useAnimatedPresence, usePresentValue } from "./useAnimatedPresence";

export type DownloadErrorState = {
  model: ModelMeta;
  code: string;
  message: string;
};

/**
 * Model download session machine: progress events, cancel races, NC license
 * ack, and catalog refresh after completion or cancellation.
 */
export function useModelDownload() {
  const [downloading, setDownloading] = useState<ModelMeta | null>(null);

  const [downloadProgress, setDownloadProgress] = useState(0);
  const [downloadStage, setDownloadStage] = useState<"download" | "verify">(
    "download",
  );
  const [cancelling, setCancelling] = useState(false);
  const [ncAckModel, setNcAckModel] = useState<ModelMeta | null>(null);
  const [downloadError, setDownloadError] = useState<DownloadErrorState | null>(
    null,
  );
  // Starting or cancelling invalidates earlier progress, completion and catalog replies.
  const downloadSessionRef = useRef(0);
  const downloadPresence = usePresentValue(downloading);
  const ncAckPresence = useAnimatedPresence(Boolean(ncAckModel));

  useEffect(() => {
    uiStore
      .getState()
      .setModalBlocksShortcuts(
        ncAckPresence.rendered || downloadPresence.rendered,
      );
    return () => uiStore.getState().setModalBlocksShortcuts(false);
  }, [ncAckPresence.rendered, downloadPresence.rendered]);

  useEffect(() => {
    if (!downloading) return;

    let unsubscribe: (() => void) | undefined;
    let cleanedUp = false;
    const modelId = downloading.id;

    const session = downloadSessionRef.current;
    const isCurrentSession = () => downloadSessionRef.current === session;

    // Subscribe first, then start the transfer. Starting both in parallel can
    // miss early progress/verify events (worse on slower Windows WebView2 IPC).
    void (async () => {
      try {
        const unsub = await listenModelDownload((payload) => {
          if (cleanedUp || !isCurrentSession() || payload.model_id !== modelId)
            return;
          setDownloadProgress(Math.max(0, Math.min(100, payload.pct)));
          setDownloadStage(payload.stage === "verify" ? "verify" : "download");
        });
        if (cleanedUp || !isCurrentSession()) {
          unsub();
          return;
        }
        unsubscribe = unsub;

        await invokeDownloadModel(modelId);
        if (cleanedUp || !isCurrentSession()) return;

        // Close the modal as soon as the backend finishes — do not wait on
        // list_models (that left "Verifying" up while the badge already updated).
        setDownloading(null);

        // Optimistic ready flag so the Download chip flips even if list is slow.
        selectDownloadedModel(modelId);
        await refreshModels("download", isCurrentSession);
      } catch (err) {
        if (cleanedUp || !isCurrentSession()) return;
        if (!isCancelledError(err)) {
          console.error("download failed", err);
          setDownloadError({ model: downloading, ...parseAppError(err) });
        }
        setDownloading(null);
      }
    })();

    return () => {
      cleanedUp = true;
      unsubscribe?.();
    };
  }, [downloading]);

  const beginDownload = (model: ModelMeta) => {
    downloadSessionRef.current += 1;
    setDownloadProgress(0);
    setDownloadStage("download");
    setDownloadError(null);
    setDownloading(model);
  };

  const startDownload = (model: ModelMeta) => {
    if (downloading || isModelReady(model)) return;
    if (needsNcLicenseAck(model)) {
      setNcAckModel(model);
      return;
    }
    beginDownload(model);
  };

  const handleNcAckAccept = () => {
    if (!ncAckModel) return;
    setNcLicenseAck();
    setNcAckModel(null);
    beginDownload(ncAckModel);
  };

  const handleDownloadRetry = () => {
    if (!downloadError || downloading) return;
    beginDownload(downloadError.model);
  };

  const handleCancel = async () => {
    if (!downloading || cancelling) return;
    const session = ++downloadSessionRef.current;
    const isCurrentSession = () => downloadSessionRef.current === session;
    setCancelling(true);
    try {
      await invokeCancelDownload();
    } catch (err) {
      console.error("failed to cancel download", err);
      if (isCurrentSession()) {
        showAppNotice(
          formatDownloadCancelUnconfirmedNotice(),
          "warning",
          "download_cancel_unconfirmed",
        );
      }
    }
    if (!isCurrentSession()) return;
    setCancelling(false);
    setDownloading(null);
    await refreshModels("download", isCurrentSession);
  };

  return {
    downloading,
    displayModel: downloadPresence.value,
    downloadProgress,
    downloadStage,
    cancelling,
    ncAckModel,
    downloadError,
    downloadPresence,
    ncAckPresence,
    startDownload,
    handleNcAckAccept,
    handleNcAckCancel: () => setNcAckModel(null),
    handleDownloadRetry,
    handleDownloadErrorDismiss: () => setDownloadError(null),
    handleCancel,
  };
}
