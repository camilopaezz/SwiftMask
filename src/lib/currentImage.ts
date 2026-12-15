import { ask } from "@tauri-apps/plugin-dialog";
import i18n from "../i18n";
import { type ImageState, imageStore } from "../stores/imageStore";
import { settingsStore } from "../stores/settingsStore";
import { type FallbackInfo, formatFallbackNotice } from "./errorCopy";
import { showFinishNotice } from "./finishNotice";
import { isProcessableMode } from "./models";
import { shouldProceedWithOverwrite } from "./overwrite";
import {
  type AppErrorPayload,
  parseAppError,
  parseInferenceError,
} from "./parseAppError";
import { imageOutput, type ProcessSettings } from "./path";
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
    outputPath: imageOutput({ inputPath, defaultOutputDir }, settings)
      .outputPath,
    ...readyState,
    ...(defaultOutputDir ? { defaultOutputDir } : {}),
  });
}

export function syncOutputPath(settings: ProcessSettings): void {
  const { current, patch } = imageStore.getState();
  if (!current || isProcessBusy()) return;
  const { outputPath } = imageOutput(current, settings);
  if (outputPath === current.outputPath) return;
  // A previous result no longer belongs to the new output path.
  patch(
    current.status === "done" ? { ...readyState, outputPath } : { outputPath },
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
    const { outputDir, outputPath } = imageOutput(current, settings);

    const proceed = await shouldProceedWithOverwrite(
      outputPath,
      deps.exists,
      deps.ask,
    );
    if (!proceed || imageStore.getState().current !== current) return "skipped";

    if (current.defaultOutputDir && outputDir) {
      await (deps.ensureDir ?? invokeEnsureDir)(outputDir);
      if (imageStore.getState().current !== current) return "skipped";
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
      outputPath,
    });

    try {
      await deps.removeBackground({
        id: runId,
        inputPath: current.inputPath,
        outputPath,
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
  finishWithError(parseInferenceError(payload));
}

function finishWithError(error: AppErrorPayload) {
  const { current, patch } = imageStore.getState();
  const stopped = error.code === "cancelled";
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
  showAppNotice(formatFallbackNotice(payload), "warning", "inference_fallback");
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
