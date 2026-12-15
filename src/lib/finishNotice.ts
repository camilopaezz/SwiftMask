import i18n from "../i18n";
import { maybeDesktopNotifyQueueFinished } from "./desktopNotify";
import { type FallbackInfo, formatFallbackNotice } from "./errorCopy";
import { showAppNotice } from "./showAppErrorNotice";

/**
 * Terminal finish banner for queue batch and single-image Process.
 * Dual-surface: always AppNotice; OS toast when background + terminalCount > 0.
 */
export function showFinishNotice(
  succeeded: number,
  failed: number,
  fallback: FallbackInfo | null,
): void {
  // Prefer the GPU→CPU warning over a generic finish banner when any job fell back.
  const counts = { succeeded, failed };
  const copy = fallback
    ? formatFallbackNotice(fallback.from_ep, fallback.to_ep, fallback.reason)
    : null;
  const title = copy?.title ?? i18n.t("finish.finishedWithCounts", counts);
  const body = copy
    ? `${copy.body} ${i18n.t("finish.fallbackSuffix", counts)}`
    : undefined;
  showAppNotice(
    { title, body },
    fallback || failed > 0 ? "warning" : "info",
    fallback ? "inference_fallback" : "queue_finished",
  );

  void maybeDesktopNotifyQueueFinished(
    { title, body },
    { terminalCount: succeeded + failed },
  );
}
