import i18n from "../i18n";
import { type QueueItem, queueStore } from "../stores/queueStore";
import { settingsStore } from "../stores/settingsStore";
import {
  type CancelDeps,
  isProcessBusy,
  type ProcessSettings,
  prodStartProcessDeps,
  requestCancel,
  type StartProcessDeps,
  showFallback,
} from "./currentImage";
import type { FallbackInfo } from "./errorCopy";
import { showFinishNotice } from "./finishNotice";
import { isProcessableMode } from "./models";
import {
  type BatchOverwriteChooser,
  prodBatchOverwriteChooser,
  resolveBatchOverwrite,
} from "./overwrite";
import {
  type AppErrorPayload,
  ERROR_CODES,
  parseAppError,
} from "./parseAppError";
import { deriveOutputPath, resolveOutputDir } from "./path";
import { showAppNotice } from "./showAppErrorNotice";
import {
  invokeCancelInference,
  invokeEnsureDir,
  listenInference,
} from "./tauri";
import { armWatchAutoRun, pauseWatchAutoRun } from "./watchAutoRun";

export type QueueRunnerDeps = Omit<StartProcessDeps, "ask"> &
  CancelDeps & {
    chooseOverwrite: BatchOverwriteChooser;
    /**
     * When true, skip the batch overwrite dialog and always overwrite.
     * Used by folder-watch auto-run (spec §2.5).
     */
    forceOverwriteAll?: boolean;
    /**
     * Which pending rows this run may drain.
     * - `all` (default): manual Process — every pending item
     * - `watch-only`: folder-watch auto-run — only items enqueued via watch
     */
    pendingScope?: "all" | "watch-only";
    listen?: typeof listenInference;
  };

// Each run owns its latch, including during the overwrite dialog.
let activeRun: symbol | null = null;

export function isQueueRunActive(): boolean {
  return activeRun !== null || queueStore.getState().running;
}

/**
 * Poll until the queue run loop is idle.
 * Callers that mutate the queue after cancel must await this after cancelQueueProcess.
 */
export async function waitForQueueIdle(timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  while (isQueueRunActive()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitForQueueIdle: timed out");
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Clear run latches so callers can recover after a stuck cancel. */
export function forceQueueIdle(): void {
  activeRun = null;
  queueStore.getState().setRunning(false);
}

function itemOutputDir(
  item: QueueItem,
  settings: ProcessSettings,
): string | null {
  const source = queueStore.getState().source;
  return resolveOutputDir(
    settings.outputDir,
    item.defaultOutputDir,
    source?.kind === "folder" ? source.outputDir : null,
  );
}

function refreshOutputPaths(settings: ProcessSettings) {
  const original = queueStore.getState().items;
  const items = original.map((item) => {
    if (item.status !== "pending" && item.status !== "failed") return item;
    const outputPath = deriveOutputPath(
      item.inputPath,
      itemOutputDir(item, settings),
      settings.mode,
    );
    return outputPath === item.outputPath ? item : { ...item, outputPath };
  });
  if (items.some((item, i) => item !== original[i]))
    queueStore.setState({ items });
}

/**
 * Drain pending queue items serially. Safe to call while already running (no-op).
 */
export async function startQueueProcess(
  deps: QueueRunnerDeps = prodQueueRunnerDeps(),
): Promise<"started" | "busy" | "empty" | "cancelled" | "blocked"> {
  if (isQueueRunActive() || isProcessBusy()) return "busy";

  const settings = deps.getSettings();
  const { mode, models } = settingsStore.getState();
  // Strict: never drain the queue on Turbo or an undownloaded quality mode.
  if (!isProcessableMode(mode, models)) return "blocked";

  refreshOutputPaths(settings);
  const pendingScope = deps.pendingScope ?? "all";

  const runnable = (item: QueueItem) =>
    item.status === "pending" &&
    (pendingScope === "all" || item.fromWatch === true);
  const pending = queueStore.getState().items.filter(runnable);
  if (pending.length === 0) return "empty";

  const run = Symbol();
  activeRun = run;
  queueStore.getState().setRunning(true);
  const cancelled = () =>
    activeRun !== run || queueStore.getState().cancelRequested;
  let succeeded = 0;
  let failed = 0;
  let lastFallback: FallbackInfo | null = null;
  let notify = false;
  let unsubscribe: (() => void) | undefined;
  let job:
    | { id: string; itemId: string; output?: string; error?: AppErrorPayload }
    | undefined;
  try {
    const choice = deps.forceOverwriteAll
      ? "overwrite_all"
      : await resolveBatchOverwrite(
          pending.map((i) => i.outputPath),
          deps.exists,
          deps.chooseOverwrite,
        );
    if (choice === "cancel" || cancelled() || !queueStore.getState().active)
      return "cancelled";

    const stillPending = queueStore.getState().items.filter(runnable);
    if (!stillPending.length) return "empty";
    if (pendingScope === "all") armWatchAutoRun();

    // Pre-mark skip_existing targets so they never remain pending.
    if (choice === "skip_existing") {
      for (const item of stillPending) {
        const exists = await deps.exists(item.outputPath);
        if (cancelled()) return "cancelled";
        if (exists) {
          queueStore.getState().markDone(item.id, item.outputPath);
          succeeded += 1;
        }
      }
    }

    // Create a folder queue's output directory before its run starts.
    const ensuredDirs = new Set<string>();
    const { source, items } = queueStore.getState();
    const ensureDir = deps.ensureDir ?? invokeEnsureDir;
    if (
      source?.kind === "folder" &&
      items.some((item) => runnable(item) && !item.defaultOutputDir)
    ) {
      try {
        await ensureDir(source.outputDir);
        ensuredDirs.add(source.outputDir);
      } catch (err) {
        if (cancelled()) return "cancelled";
        showAppNotice(
          {
            title: i18n.t("errors.ensureDirFailed.title"),
            body: source.outputDir,
          },
          "error",
          "ensure_dir_failed",
        );
        console.error("ensure_dir failed", err);
        return "blocked";
      }
    }

    // Re-read each time to pick up mid-run appends.
    while (!cancelled()) {
      const next = queueStore.getState().items.find(runnable);
      if (!next) break;

      const liveSettings = deps.getSettings();
      const outputDir = itemOutputDir(next, liveSettings);
      // Pixel items may be appended after the run's initial directory check.
      if (next.defaultOutputDir && outputDir && !ensuredDirs.has(outputDir)) {
        try {
          await ensureDir(outputDir);
          ensuredDirs.add(outputDir);
        } catch (err) {
          if (cancelled()) break;
          console.error("ensure clipboard output directory failed", err);
          queueStore.getState().markFailed(next.id, {
            code: "ensure_dir_failed",
            message: String(err),
          });
          failed += 1;
          continue;
        }
      }
      const outputPath = deriveOutputPath(
        next.inputPath,
        outputDir,
        liveSettings.mode,
      );

      // Mid-run appends follow the same overwrite choice as the initial rows.
      const skip =
        choice === "skip_existing" && (await deps.exists(outputPath));
      if (cancelled()) break;
      if (skip) {
        queueStore.getState().markDone(next.id, outputPath);
        succeeded++;
        continue;
      }

      // Subscribe once for the run. Late events must match the current job.
      unsubscribe ??= await (deps.listen ?? listenInference)({
        progress({ id, pct, stage }) {
          if (job?.id === id && activeRun === run)
            queueStore
              .getState()
              .patchItem(job.itemId, { progress: pct, stage });
        },
        done({ id, output_path, timings }) {
          if (job?.id !== id || activeRun !== run) return;
          job.output = output_path;
          job.error = undefined;
          settingsStore.setState({ lastJobTimings: timings });
        },
        fallback(payload) {
          if (job?.id === payload.id && activeRun === run)
            lastFallback = showFallback(payload);
        },
        error(payload) {
          if (job?.id !== payload.id || activeRun !== run) return;
          job.error =
            payload.message === "cancelled"
              ? { code: ERROR_CODES.cancelled, message: payload.message }
              : parseAppError(payload);
        },
      });
      if (cancelled()) break;
      if (
        !queueStore
          .getState()
          .items.some((item) => item.id === next.id && runnable(item))
      )
        continue;
      const jobId = crypto.randomUUID();
      job = { id: jobId, itemId: next.id };
      queueStore.getState().patchItem(next.id, {
        status: "processing",
        progress: 0,
        stage: "starting",
        error: null,
        jobId,
        outputPath,
      });
      if (!queueStore.getState().pinnedId)
        queueStore.setState({ selectedId: next.id });
      try {
        await deps.removeBackground({
          id: jobId,
          inputPath: next.inputPath,
          outputPath,
          modelId: liveSettings.mode,
        });
      } catch (err) {
        job.error = parseAppError(err);
      }
      // Brief wait for late events if invoke returned first.
      if (!job.error && job.output === undefined)
        await new Promise((resolve) => setTimeout(resolve, 30));

      if (activeRun !== run) break;
      if (cancelled() || job.error?.code === ERROR_CODES.cancelled) {
        queueStore.getState().resetToPending(next.id);
        try {
          await deps.cancelInference(jobId);
        } catch {
          // slot may already be free
        }
        return "started";
      }

      if (job.error) {
        queueStore.getState().markFailed(next.id, job.error);
        failed++;
      } else {
        queueStore.getState().markDone(next.id, job.output ?? outputPath);
        succeeded++;
      }
      job = undefined;
    }
    notify = !cancelled();
    return "started";
  } finally {
    if (activeRun === run) {
      forceQueueIdle();
      if (notify) showFinishNotice(succeeded, failed, lastFallback);
    }
    unsubscribe?.();
  }
}

/**
 * Request cancel of the current queue run and best-effort cancel of the active job.
 * Callers that mutate the queue afterward must await waitForQueueIdle() so the loop exits first.
 */
export async function cancelQueueProcess(
  deps: Pick<QueueRunnerDeps, "cancelInference"> = {
    cancelInference: invokeCancelInference,
  },
): Promise<void> {
  const state = queueStore.getState();
  if (!isQueueRunActive()) return;
  // After cancel, watch keeps enqueueing but does not auto-start until Process.
  pauseWatchAutoRun();
  queueStore.getState().setCancelRequested(true);
  const current = state.items.find((i) => i.status === "processing");
  if (current?.jobId) await requestCancel(deps, current.jobId);
}

export function prodQueueRunnerDeps(): QueueRunnerDeps {
  return {
    ...prodStartProcessDeps(),
    chooseOverwrite: prodBatchOverwriteChooser,
    cancelInference: invokeCancelInference,
  };
}
