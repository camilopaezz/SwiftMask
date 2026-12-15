import { useEffect, useRef, useState } from "react";
import { refreshModels, selectDownloadedModel } from "../stores/settingsStore";
import { uiStore } from "../stores/uiStore";
import { formatDownloadCancelUnconfirmedNotice } from "./errorCopy";
import { isModelReady, type ModelMeta } from "./models";
import { needsNcLicenseAck, setNcLicenseAck } from "./ncLicense";
import { type AppErrorPayload, parseAppError } from "./parseAppError";
import { showAppNotice } from "./showAppErrorNotice";
import {
  invokeCancelDownload,
  invokeDownloadModel,
  listenModelDownload,
} from "./tauri";
import { useAnimatedPresence, usePresentValue } from "./useAnimatedPresence";

type DownloadErrorState = AppErrorPayload & { model: ModelMeta };
type Session = { unsubscribe?: () => void };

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
  const active = useRef<Session | null>(null);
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

  useEffect(
    () => () => {
      active.current?.unsubscribe?.();
      active.current = null;
    },
    [],
  );

  // Replace the session before awaiting IPC. A stale result must neither
  // select a cancelled model nor overwrite a newer catalog refresh.
  function nextSession() {
    active.current?.unsubscribe?.();
    const session: Session = {};
    active.current = session;
    return { session, isCurrent: () => active.current === session };
  }

  async function beginDownload(model: ModelMeta) {
    const { session, isCurrent } = nextSession();
    setDownloadProgress(0);
    setDownloadStage("download");
    setDownloadError(null);
    setDownloading(model);

    try {
      // Register before starting so even the first progress event is delivered.
      const stop = await listenModelDownload(({ model_id, pct, stage }) => {
        if (!isCurrent() || model_id !== model.id) return;
        setDownloadProgress(Math.max(0, Math.min(100, pct)));
        setDownloadStage(stage === "verify" ? "verify" : "download");
      });
      if (!isCurrent()) return stop();
      session.unsubscribe = stop;
      await invokeDownloadModel(model.id);
    } catch (err) {
      if (!isCurrent()) return;
      const error = parseAppError(err);
      if (error.code !== "cancelled") {
        console.error("download failed", err);
        setDownloadError({ model, ...error });
      }
      return;
    } finally {
      if (isCurrent()) {
        session.unsubscribe?.();
        session.unsubscribe = undefined;
        setDownloading(null);
      }
    }
    if (!isCurrent()) return;
    selectDownloadedModel(model.id);
    await refreshModels("download", isCurrent);
  }

  const startDownload = (model: ModelMeta) => {
    if (downloading || isModelReady(model)) return;
    if (needsNcLicenseAck(model)) {
      setNcAckModel(model);
      return;
    }
    void beginDownload(model);
  };

  const handleNcAckAccept = () => {
    if (!ncAckModel) return;
    setNcLicenseAck();
    setNcAckModel(null);
    void beginDownload(ncAckModel);
  };

  const handleDownloadRetry = () => {
    if (!downloadError || downloading) return;
    void beginDownload(downloadError.model);
  };

  const handleCancel = async () => {
    if (!downloading || cancelling) return;
    const { isCurrent } = nextSession();
    setCancelling(true);
    try {
      await invokeCancelDownload();
    } catch (err) {
      console.error("failed to cancel download", err);
      if (isCurrent()) {
        showAppNotice(
          formatDownloadCancelUnconfirmedNotice(),
          "warning",
          "download_cancel_unconfirmed",
        );
      }
    }
    if (!isCurrent()) return;
    setCancelling(false);
    setDownloading(null);
    await refreshModels("download", isCurrent);
  };

  return {
    downloading,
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
