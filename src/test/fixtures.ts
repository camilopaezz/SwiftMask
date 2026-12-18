import { MODEL_REGISTRY, PREFERRED_DEFAULT_MODE } from "../lib/models";
import type { QueueItem } from "../stores/queueStore";
import { settingsStore } from "../stores/settingsStore";

export function makeItem(
  overrides: Partial<QueueItem> & { id: string },
): QueueItem {
  return {
    inputPath: `/tmp/${overrides.id}.png`,
    outputPath: `/tmp/out/${overrides.id}.png`,
    status: "pending",
    progress: 0,
    stage: null,
    error: null,
    jobId: null,
    ...overrides,
  };
}

export function seedProcessableSettings() {
  settingsStore.setState({
    mode: PREFERRED_DEFAULT_MODE,
    lastJobTimings: null,
    models: MODEL_REGISTRY.map((m) => ({
      ...m,
      downloaded: m.bundled || m.id === PREFERRED_DEFAULT_MODE,
    })),
  });
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
