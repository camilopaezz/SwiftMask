import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import type { ModelMeta, ModelPrecisionSetting } from "./models";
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

const EVENT_PROGRESS = "inference:progress";
const EVENT_DONE = "inference:done";
const EVENT_ERROR = "inference:error";
const EVENT_FALLBACK = "inference:fallback";
const EVENT_MODEL_DOWNLOAD = "model:download";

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
  /** `"auto"` | `"full"` | `"compact"`; null/missing means auto. */
  model_precision?: string | null;
};

export type ModelDownloadPayload = {
  model_id: string;
  pct: number;
  /** `"download"` while streaming; `"verify"` while hashing. */
  stage: "download" | "verify" | string;
};

export function invokeListModels(): Promise<ModelMeta[]> {
  return tauriInvoke("list_models");
}

export function invokeDownloadModel(modelId: string): Promise<void> {
  return tauriInvoke("download_model", { modelId });
}

export function invokeCancelDownload(): Promise<void> {
  return tauriInvoke("cancel_download");
}

export function listenModelDownload(
  handler: (payload: ModelDownloadPayload) => void,
): Promise<() => void> {
  return tauriListen<ModelDownloadPayload>(EVENT_MODEL_DOWNLOAD, (event) =>
    handler(event.payload),
  );
}

export function invokeDetectGpu(): Promise<GpuInfo> {
  return tauriInvoke("detect_gpu");
}

export function invokeRunBenchmark(): Promise<BenchmarkResult> {
  return tauriInvoke("run_benchmark");
}

export function invokeSetEp(ep: string): Promise<void> {
  return tauriInvoke("set_ep", { ep });
}

/** Persist the model size setting; refresh `list_models` afterwards. */
export function invokeSetModelPrecision(
  precision: ModelPrecisionSetting,
): Promise<void> {
  return tauriInvoke("set_model_precision", { precision });
}

export function invokeGetConfig(): Promise<Config> {
  return tauriInvoke("get_config");
}

export function invokeGetRuntimeInfo(): Promise<RuntimeInfo> {
  return tauriInvoke("get_runtime_info");
}

export function invokeRemoveImageBackground(
  args: ProcessingJob,
): Promise<void> {
  return tauriInvoke("remove_image_background", { args });
}

export function invokePickOutputDir(): Promise<string | null> {
  return tauriInvoke("pick_output_dir");
}

export type ClipboardImages = {
  paths: string[];
  kind: "files" | "pixels";
  default_output_dir: string | null;
};

export function invokeImportClipboardImages(): Promise<ClipboardImages> {
  return tauriInvoke("import_clipboard_images");
}

/** Reset output directory to default (same folder as each input). */
export function invokeClearOutputDir(): Promise<void> {
  return tauriInvoke("clear_output_dir");
}

export function invokeCancelInference(jobId: string): Promise<void> {
  return tauriInvoke("cancel_inference", { jobId });
}

/** Native path existence check (no frontend fs scope). */
export function invokePathExists(path: string): Promise<boolean> {
  return tauriInvoke("path_exists", { path });
}

export function invokePathIsDir(path: string): Promise<boolean> {
  return tauriInvoke("path_is_dir", { path });
}

export function invokePickFolder(): Promise<string | null> {
  return tauriInvoke("pick_folder");
}

export function invokeListFolderImages(path: string): Promise<string[]> {
  return tauriInvoke("list_folder_images", { path });
}

export function invokeEnsureDir(path: string): Promise<void> {
  return tauriInvoke("ensure_dir", { path });
}

export function invokeWatchFolderStart(path: string): Promise<void> {
  return tauriInvoke("watch_folder_start", { path });
}

export function invokeWatchFolderStop(): Promise<void> {
  return tauriInvoke("watch_folder_stop");
}

const EVENT_FOLDER_READY = "folder:ready";

export type FolderReadyPayload = {
  path: string;
};

export function listenFolderReady(
  handler: (payload: FolderReadyPayload) => void,
): Promise<() => void> {
  return tauriListen<FolderReadyPayload>(EVENT_FOLDER_READY, (event) =>
    handler(event.payload),
  );
}

export function listenInferenceProgress(
  handler: (payload: InferenceProgressPayload) => void,
): Promise<() => void> {
  return tauriListen<InferenceProgressPayload>(EVENT_PROGRESS, (event) =>
    handler(event.payload),
  );
}

export function listenInferenceDone(
  handler: (payload: InferenceDonePayload) => void,
): Promise<() => void> {
  return tauriListen<InferenceDonePayload>(EVENT_DONE, (event) =>
    handler(event.payload),
  );
}

export function listenInferenceError(
  handler: (payload: InferenceErrorPayload) => void,
): Promise<() => void> {
  return tauriListen<InferenceErrorPayload>(EVENT_ERROR, (event) =>
    handler(event.payload),
  );
}

export function listenInferenceFallback(
  handler: (payload: InferenceFallbackPayload) => void,
): Promise<() => void> {
  return tauriListen<InferenceFallbackPayload>(EVENT_FALLBACK, (event) =>
    handler(event.payload),
  );
}
