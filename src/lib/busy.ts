import { useImageStore } from "../stores/imageStore";
import { useQueueStore } from "../stores/queueStore";
import { isProcessBusy } from "./currentImage";
import { isQueueRunActive } from "./queueRunner";

/** True while single-image or queue processing (including cancel/start handoff). */
export function isUiLocked(): boolean {
  return isProcessBusy() || isQueueRunActive();
}

export function useUiLocked() {
  const processing = useImageStore(isProcessBusy);
  const running = useQueueStore((state) => state.running);
  return processing || running;
}
