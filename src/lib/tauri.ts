import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import type { ModelMeta } from "./models";
export type ProcessingJob = {
  id: string;
  inputPath: string;
  outputPath: string;
  modelId: string;
};

export type InferenceProgressPayload = {
  id: string;
  stage: string;
  pct: number;
};

export type StageTiming = {
  stage: string;
  seconds: number;
};

export type JobTimings = {
  stages: StageTiming[];
  total_seconds: number;
};

export type InferenceDonePayload = {
  id: string;
  output_path: string;
  timings: JobTimings;
};

export type RuntimeInfo = {
  app_version: string;
  ort_version: string;
};

export type InferenceErrorPayload = {
  id: string;
  code: string;
  message: string;
};

export type InferenceFallbackPayload = {
  id: string;
  reason: string;
  from_ep: string;
  to_ep: string;
};

function listenPayload<T>(event: string, handler: (payload: T) => void) {
  return tauriListen<T>(event, ({ payload }) => handler(payload));
}

/** A GPU provider the hardware suggests but that failed its startup check. */
export type UnavailableEp = {
  ep: string;
  /** `cuda_missing` | `cudnn_missing` | `driver_missing` | `driver_too_old` | `provider_missing` | `other` */
  kind: string;
  /** ONNX Runtime's error text. */
  detail: string;
};

export type GpuInfo = {
  vendor: string;
  vram_bytes: number | null;
  /** Providers that passed their check, GPU first, always ending with CPU. */
  available_eps: string[];
  unavailable_eps: UnavailableEp[];
  optimization: string;
};

export type EpLatency = {
  ep: string;
  seconds: number;
};

export type BenchmarkResult = {
  ep_latencies: EpLatency[];
  winner_ep: string;
  /** Re-checked GPU info; the benchmark re-runs the provider checks. */
  gpu: GpuInfo;
};

export type Config = {
  execution_provider: string | null;
  output_dir: string | null;
};

export type ModelDownloadPayload = {
  model_id: string;
  pct: number;
  /** `"download"` while streaming; `"verify"` while hashing. */
  stage: string;
};

export const invokeListModels = () => tauriInvoke<ModelMeta[]>("list_models");

export const invokeDownloadModel = (modelId: string) =>
  tauriInvoke<void>("download_model", { modelId });

export const invokeCancelDownload = () => tauriInvoke<void>("cancel_download");

export const invokeDetectGpu = () => tauriInvoke<GpuInfo>("detect_gpu");

export const invokeRunBenchmark = () =>
  tauriInvoke<BenchmarkResult>("run_benchmark");

export const invokeSetEp = (ep: string) => tauriInvoke<void>("set_ep", { ep });

export const invokeGetConfig = () => tauriInvoke<Config>("get_config");

export const invokeGetRuntimeInfo = () =>
  tauriInvoke<RuntimeInfo>("get_runtime_info");

export const invokeRemoveImageBackground = (args: ProcessingJob) =>
  tauriInvoke<void>("remove_image_background", { args });

export const invokePickOutputDir = () =>
  tauriInvoke<string | null>("pick_output_dir");

export type ClipboardImages = {
  paths: string[];
  kind: "files" | "pixels";
  default_output_dir: string | null;
};

export const invokeImportClipboardImages = () =>
  tauriInvoke<ClipboardImages>("import_clipboard_images");

/** Reset output directory to default (same folder as each input). */
export const invokeClearOutputDir = () => tauriInvoke<void>("clear_output_dir");

export const invokeCancelInference = (jobId: string) =>
  tauriInvoke<void>("cancel_inference", { jobId });

/** Native path existence check (no frontend fs scope). */
export const invokePathExists = (path: string) =>
  tauriInvoke<boolean>("path_exists", { path });

export const invokePathIsDir = (path: string) =>
  tauriInvoke<boolean>("path_is_dir", { path });

export const invokePickFolder = () => tauriInvoke<string | null>("pick_folder");

export const invokeListFolderImages = (path: string) =>
  tauriInvoke<string[]>("list_folder_images", { path });

export const invokeEnsureDir = (path: string) =>
  tauriInvoke<void>("ensure_dir", { path });

export const invokeWatchFolderStart = (path: string) =>
  tauriInvoke<void>("watch_folder_start", { path });

export const invokeWatchFolderStop = () =>
  tauriInvoke<void>("watch_folder_stop");

export type FolderReadyPayload = { path: string };

export const listenFolderReady = (
  handler: (payload: FolderReadyPayload) => void,
) => listenPayload("folder:ready", handler);
export const listenModelDownload = (
  handler: (payload: ModelDownloadPayload) => void,
) => listenPayload("model:download", handler);

export type InferenceHandlers = {
  progress: (event: InferenceProgressPayload) => void;
  done: (event: InferenceDonePayload) => void;
  error: (event: InferenceErrorPayload) => void;
  fallback: (event: InferenceFallbackPayload) => void;
};

/** The caller can start work once all four subscriptions are installed. */
export async function listenInference(handlers: InferenceHandlers) {
  const unsubs: Array<() => void> = [];
  const stop = () => {
    for (const unsubscribe of unsubs.splice(0)) unsubscribe();
  };
  try {
    unsubs.push(await listenPayload("inference:progress", handlers.progress));
    unsubs.push(await listenPayload("inference:done", handlers.done));
    unsubs.push(await listenPayload("inference:error", handlers.error));
    unsubs.push(await listenPayload("inference:fallback", handlers.fallback));
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}
