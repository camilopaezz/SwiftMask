import { ask } from "@tauri-apps/plugin-dialog";
import i18n from "../i18n";
import {
  type ImageItem,
  type ImageState,
  imageStore,
} from "../stores/imageStore";
import { settingsStore } from "../stores/settingsStore";
import { type FallbackInfo, formatFallbackNotice } from "./errorCopy";
import { showFinishNotice } from "./finishNotice";
import { isProcessableMode } from "./models";
import { shouldProceedWithOverwrite } from "./overwrite";
import {
  type AppErrorPayload,
  ERROR_CODES,
  parseAppError,
} from "./parseAppError";
import { deriveOutputPath, resolveOutputDir } from "./path";
import { showAppNotice } from "./showAppErrorNotice";
import {
  type InferenceDonePayload,
  type InferenceFallbackPayload,
  type InferenceProgressPayload,
  invokeCancelInference,
  invokeEnsureDir,
  invokePathExists,
  invokeRemoveImageBackground,
  listenInference,
  type ProcessingJob,
} from "./tauri";

export type ProcessSettings = { mode: string; outputDir: string | null };

export type StartProcessDeps = {
  exists: (path: string) => Promise<boolean>;
  ask: (message: string) => Promise<boolean>;
  removeBackground: (job: ProcessingJob) => Promise<void>;
  getSettings: () => ProcessSettings;
  ensureDir?: (path: string) => Promise<void>;
};

export type CancelDeps = {
  cancelInference: (jobId: string) => Promise<void>;
};

export type StartProcessResult =
  | "started"
  | "skipped"
  | "no-image"
  | "already-processing"
  | "failed";

// A terminal event or optimistic cancel ends processing. A retry gets a new id.
function acceptsEvent(runId: string) {
  const { current } = imageStore.getState();
  return (
    current?.status === "processing" && runId === (current.jobId ?? current.id)
  );
}

export function isCancelPending({ current }: ImageState) {
  return current?.status === "cancelled" && current.jobId !== undefined;
}

export function isProcessBusy(state = imageStore.getState()) {
  return (
    state.starting ||
    state.current?.status === "processing" ||
    isCancelPending(state)
  );
}

function imageOutputPath(
  item: Pick<ImageItem, "inputPath" | "defaultOutputDir">,
  settings: ProcessSettings,
) {
  return deriveOutputPath(
    item.inputPath,
    resolveOutputDir(settings.outputDir, item.defaultOutputDir),
    settings.mode,
  );
}

const readyState = {
  status: "ready",
  progress: 0,
  stage: null,
  error: null,
} as const;

export function setCurrentImage(
  inputPath: string,
  settings: ProcessSettings,
  defaultOutputDir: string | null = null,
) {
  imageStore.getState().set({
    id: crypto.randomUUID(),
    inputPath,
    outputPath: imageOutputPath({ inputPath, defaultOutputDir }, settings),
    ...readyState,
    ...(defaultOutputDir ? { defaultOutputDir } : {}),
  });
}

export function syncOutputPath(settings: ProcessSettings): void {
  const current = imageStore.getState().current;
  if (!current || isProcessBusy()) return;
  const outputPath = imageOutputPath(current, settings);
  if (outputPath === current.outputPath) return;

  // If mode/output dir change after a successful run, the derived path is not
  // the last result file — drop "done" so compare / Show in folder do not lie.
  imageStore
    .getState()
    .patch(
      current.status === "done"
        ? { ...readyState, outputPath }
        : { outputPath },
    );
}

export async function startProcess(
  deps: StartProcessDeps = prodStartProcessDeps(),
): Promise<StartProcessResult> {
  const current = imageStore.getState().current;
  if (!current) return "no-image";
  if (isProcessBusy()) return "already-processing";

  // Strict: Turbo / undownloaded modes never start a job (UI also gates Process).
  const { mode, models } = settingsStore.getState();
  if (!isProcessableMode(mode, models)) return "skipped";

  imageStore.setState({ starting: true });

  try {
    const settings = deps.getSettings();
    const outputPath = imageOutputPath(current, settings);

    const proceed = await shouldProceedWithOverwrite(
      outputPath,
      deps.exists,
      deps.ask,
    );
    if (!proceed) return "skipped";

    // Re-validate after await: drop/clear/second start must not drive a stale job.
    const latest = imageStore.getState().current;
    if (!latest || latest.id !== current.id) return "skipped";
    if (latest.status === "processing") return "already-processing";

    const outputDir = resolveOutputDir(
      settings.outputDir,
      latest.defaultOutputDir,
    );
    const finalOutputPath = deriveOutputPath(
      latest.inputPath,
      outputDir,
      settings.mode,
    );
    if (latest.defaultOutputDir && outputDir) {
      await (deps.ensureDir ?? invokeEnsureDir)(outputDir);
    }

    // Per-run id so late events from a cancelled attempt cannot match a re-run.
    const runId = crypto.randomUUID();
    imageStore.getState().patch({
      jobId: runId,
      fallback: undefined,
      status: "processing",
      progress: 0,
      stage: "starting",
      error: null,
      outputPath: finalOutputPath,
    });

    try {
      await deps.removeBackground({
        id: runId,
        inputPath: latest.inputPath,
        outputPath: finalOutputPath,
        modelId: settings.mode,
      });
      return "started";
    } catch (err: unknown) {
      // e.g. backend "already processing" — do not leave status stuck on processing.
      if (acceptsEvent(runId)) finishWithError(parseAppError(err));
      return "failed";
    }
  } finally {
    imageStore.setState({ starting: false });
  }
}

/**
 * Optimistically marks the UI cancelled, then waits for backend cancel to free
 * the inference slot before allowing another Process.
 */
export async function cancelProcess(
  deps: CancelDeps = { cancelInference: invokeCancelInference },
): Promise<void> {
  const state = imageStore.getState();
  const { current, patch } = state;
  if (!current || (current.status !== "processing" && !isCancelPending(state)))
    return;

  const jobId = current.jobId ?? current.id;
  if (current.status === "processing") {
    patch({ ...readyState, status: "cancelled", jobId, fallback: undefined });
  }
  if (await requestCancel(deps, jobId)) {
    if (imageStore.getState().current?.jobId === jobId)
      patch({ jobId: undefined });
  } else {
    showAppNotice(
      {
        title: i18n.t("errors.cancelFailed.title"),
        body: i18n.t("errors.cancelFailed.body"),
      },
      "error",
      "cancel_failed",
    );
  }
}

/** Retry once with the original job id, even if the UI already says cancelled. */
export async function requestCancel(deps: CancelDeps, jobId: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await deps.cancelInference(jobId);
      return true;
    } catch {
      // A failed IPC does not confirm that the worker released its slot.
    }
  }
  return false;
}

/** Returns false if clear was rejected because a process is busy. */
export function clearCurrent(): boolean {
  if (isProcessBusy()) return false;
  imageStore.getState().clear();
  return true;
}

export function applyProgress(payload: InferenceProgressPayload): void {
  if (!acceptsEvent(payload.id)) return;
  imageStore.getState().patch({
    status: "processing",
    progress: payload.pct,
    stage: payload.stage,
  });
}

/** @returns true if the done event was applied to image state. */
export function applyDone(payload: InferenceDonePayload): boolean {
  if (!acceptsEvent(payload.id)) return false;
  const { current, patch } = imageStore.getState();
  patch({
    jobId: undefined,
    fallback: undefined,
    status: "done",
    progress: 100,
    stage: null,
    outputPath: payload.output_path,
  });
  showFinishNotice(1, 0, current?.fallback ?? null);
  return true;
}

export function applyError(payload: {
  id: string;
  code?: string;
  message: string;
}): void {
  if (!acceptsEvent(payload.id)) return;
  const parsed = parseAppError(payload);
  finishWithError(parsed, parsed.message === "cancelled");
}

function finishWithError(error: AppErrorPayload, cancelled = false) {
  const { current, patch } = imageStore.getState();
  const stopped = error.code === ERROR_CODES.cancelled || cancelled;
  patch({
    status: stopped ? "cancelled" : "error",
    stage: null,
    error: stopped ? null : error,
    jobId: undefined,
    fallback: undefined,
  });
  if (!stopped) showFinishNotice(0, 1, current?.fallback ?? null);
}

/**
 * Soft GPU→CPU fallback for the active run. Process continues; finish banner
 * prefers this wording over a plain success summary (same as queue path).
 * Mid-run: soft AppNotice only — OS toast waits for done/error terminal.
 */
export function applyFallback(payload: InferenceFallbackPayload): void {
  if (acceptsEvent(payload.id))
    imageStore.getState().patch({ fallback: showFallback(payload) });
}

export function showFallback(payload: InferenceFallbackPayload): FallbackInfo {
  const copy = formatFallbackNotice(
    payload.from_ep,
    payload.to_ep,
    payload.reason,
  );
  showAppNotice(copy, "warning", "inference_fallback");
  return payload;
}

export function initCurrentImageListeners() {
  return listenInference({
    progress: applyProgress,
    error: applyError,
    fallback: applyFallback,
    done(payload) {
      if (applyDone(payload))
        settingsStore.setState({ lastJobTimings: payload.timings });
    },
  });
}

export function prodStartProcessDeps(): StartProcessDeps {
  return {
    // Native command — not plugin-fs — so arbitrary user paths work on Windows.
    exists: invokePathExists,
    ask,
    removeBackground: invokeRemoveImageBackground,
    ensureDir: invokeEnsureDir,
    getSettings: settingsStore.getState,
  };
}
