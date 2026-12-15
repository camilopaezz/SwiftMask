import { isTauri } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import {
  check,
  type DownloadEvent,
  type Update,
} from "@tauri-apps/plugin-updater";

/** Delay after cold start before the silent network check. */
export const STARTUP_UPDATE_CHECK_DELAY_MS = 3000;

export type CheckUpdateResult =
  | { status: "unavailable" }
  | { status: "up-to-date" }
  | { status: "available"; update: Update };

type ProgressAccumulator = { downloaded: number; contentLength?: number };

export type DownloadProgress = ProgressAccumulator & {
  /** 0–100 when content length is known. */
  percent?: number;
  phase: "started" | "progress" | "finished";
};

/** Pure progress state machine for download events (unit-testable). */
export function applyDownloadEvent(
  state: ProgressAccumulator,
  event: DownloadEvent,
): DownloadProgress {
  let { downloaded, contentLength } = state;
  let phase: DownloadProgress["phase"] = "finished";
  if (event.event === "Started") {
    phase = "started";
    downloaded = 0;
    contentLength = event.data.contentLength;
  } else if (event.event === "Progress") {
    phase = "progress";
    downloaded += event.data.chunkLength;
  }
  const percent =
    contentLength && contentLength > 0
      ? phase === "finished"
        ? 100
        : Math.min(100, Math.round((downloaded / contentLength) * 100))
      : undefined;
  return { downloaded, contentLength, phase, percent };
}

/**
 * Check GitHub Releases (`latest.json`) for a newer signed build.
 * Returns `unavailable` outside the Tauri runtime (browser / mocked e2e).
 */
export async function checkForUpdate(): Promise<CheckUpdateResult> {
  if (!isTauri()) return { status: "unavailable" };
  const update = await check();
  return update ? { status: "available", update } : { status: "up-to-date" };
}

/**
 * Download + install the update package, then relaunch.
 *
 * On Windows the process may exit during install before `relaunch` runs.
 * After a successful `downloadAndInstall`, relaunch failures are ignored so
 * callers do not surface a false "install failed" notice.
 */
export async function installUpdateAndRelaunch(
  update: Pick<Update, "downloadAndInstall">,
  onProgress?: (progress: DownloadProgress) => void,
): Promise<void> {
  let acc: ProgressAccumulator = { downloaded: 0 };

  await update.downloadAndInstall((event) => {
    const progress = applyDownloadEvent(acc, event);
    acc = progress;
    onProgress?.(progress);
  });

  try {
    await relaunch();
  } catch (err) {
    // Install already applied; process may be exiting (common on Windows NSIS).
    console.error(
      "relaunch after update failed (install may still have applied)",
      err,
    );
  }
}

/** Map a thrown updater failure to a stable code + message for notices. */
export function classifyUpdaterError(
  err: unknown,
  phase: "check" | "install",
): {
  code: "update_check_failed" | "update_install_failed";
  message: string;
} {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "unknown updater error";

  return {
    code: `update_${phase}_failed`,
    message,
  };
}

export type UpdateUiStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "error"
  | "restarting";

export function canCheckForUpdates(status: UpdateUiStatus): boolean {
  return (
    status !== "checking" && status !== "downloading" && status !== "restarting"
  );
}
