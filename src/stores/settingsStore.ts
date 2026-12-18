import { create } from "zustand";
import { formatModelsUnavailableNotice } from "../lib/errorCopy";
import {
  type ModelMeta,
  type ModelMode,
  PREFERRED_DEFAULT_MODE,
  resolveMode,
} from "../lib/models";
import { showAppNotice } from "../lib/showAppErrorNotice";
import {
  type GpuInfo,
  invokeGetConfig,
  invokeGetRuntimeInfo,
  invokeListModels,
  invokeRunBenchmark,
  type JobTimings,
  type RuntimeInfo,
} from "../lib/tauri";
import type { Theme } from "../lib/theme";

export type SettingsState = {
  mode: ModelMode;
  /** Runtime catalog from `list_models` (empty until App bootstrap). */
  models: ModelMeta[];
  outputDir: string | null;
  ep: string | null;
  theme: Theme;
  gpuInfo: GpuInfo | null;
  runtimeInfo: RuntimeInfo | null;
  lastJobTimings: JobTimings | null;
};

export const useSettingsStore = create<SettingsState>(() => ({
  mode: PREFERRED_DEFAULT_MODE,
  models: [],
  outputDir: null,
  ep: null,
  theme: "system",
  gpuInfo: null,
  runtimeInfo: null,
  lastJobTimings: null,
}));

export const settingsStore = useSettingsStore;

/** Select the newly downloaded model immediately, even if refreshing the catalog is slow. */
export function selectDownloadedModel(mode: ModelMode) {
  settingsStore.setState(({ models }) => ({
    mode,
    models: models.map((m) => (m.id === mode ? { ...m, downloaded: true } : m)),
  }));
}

export async function refreshModels(
  source: "startup" | "download",
  isCurrent: () => boolean,
) {
  const startup = source === "startup";
  try {
    const models = await invokeListModels();
    if (!isCurrent()) return;
    const current = startup
      ? PREFERRED_DEFAULT_MODE
      : settingsStore.getState().mode;
    settingsStore.setState({ models, mode: resolveMode(current, models) });
  } catch (err) {
    console.error("failed to list models", err);
    if (!isCurrent()) return;
    // A failed refresh should keep the last usable catalog.
    if (startup)
      settingsStore.setState({ mode: PREFERRED_DEFAULT_MODE, models: [] });
    showAppNotice(
      formatModelsUnavailableNotice(),
      "warning",
      startup ? "first_run_models" : "list_models_refresh",
    );
  }
}

export async function runBenchmark(isCurrent = () => true) {
  const { gpu } = await invokeRunBenchmark();
  if (!isCurrent()) return;
  settingsStore.setState({ gpuInfo: gpu });
  const config = await invokeGetConfig();
  if (isCurrent()) settingsStore.setState({ ep: config.execution_provider });
}

export async function refreshRuntimeInfo() {
  try {
    settingsStore.setState({ runtimeInfo: await invokeGetRuntimeInfo() });
  } catch (err) {
    console.error("get_runtime_info failed", err);
  }
}
