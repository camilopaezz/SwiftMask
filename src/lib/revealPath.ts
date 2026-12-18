import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { formatRevealFailedNotice } from "./errorCopy";
import { showAppNotice } from "./showAppErrorNotice";

export async function revealPath(path: string) {
  try {
    await revealItemInDir(path);
  } catch (err) {
    console.error("reveal in folder failed", err);
    showAppNotice(formatRevealFailedNotice(), "error", "reveal_failed");
  }
}
