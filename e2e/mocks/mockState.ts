import { MODEL_REGISTRY, type ModelMeta } from "../../src/lib/models";

export type MockConfig = {
  config: {
    execution_provider: string | null;
    output_dir: string | null;
    model_precision?: string | null;
  };
  gpuInfo: {
    vendor: string;
    vram_bytes: number | null;
    available_eps: string[];
    unavailable_eps: { ep: string; kind: string; detail: string }[];
    optimization: string;
  };
  benchmarkResult: {
    ep_latencies: { ep: string; seconds: number }[];
    winner_ep: string;
  };
  models: ModelMeta[];
};

/** How `remove_image_background` behaves in mocked E2E. */
export type InferenceMockMode = "success" | "error" | "fallback";

export type MockState = {
  config: MockConfig;
  listeners: Record<string, Array<(event: { payload: unknown }) => void>>;
  calls: { cmd: string; args: unknown }[];
  fixtureBytes: Uint8Array;
  /** Default success. Set before Process for error/fallback paths. */
  inferenceMode?: InferenceMockMode;
  /**
   * When true, the next `download_model` rejects with a structured network error
   * and the flag is cleared.
   */
  failNextDownload?: boolean;
  /** Milliseconds until a successful `download_model` completes. Default 100. */
  downloadDelayMs?: number;
  dialogOpenResult?: string | null;
  dialogAskResult?: boolean;
  dialogMessageResult?: string;
  pickFolderResult?: string | null;
  pickOutputDirResult?: string | null;
  folderImages?: Record<string, string[]>;
  existingPaths?: string[];
  folderPaths?: string[];
};

/** Mock list_models payload: generated static registry + runtime downloaded flags. */
function defaultModels(): ModelMeta[] {
  return MODEL_REGISTRY.map((m) => ({
    ...m,
    // Prefer Balanced ready so Process works without Turbo in the UI.
    downloaded: m.bundled || m.id === "isnet-general-use",
  }));
}

function createDefaultConfig(): MockConfig {
  return {
    config: {
      execution_provider: "cpu",
      output_dir: null,
    },
    gpuInfo: {
      vendor: "NVIDIA",
      vram_bytes: 4_000_000_000,
      available_eps: ["cuda", "cpu"],
      unavailable_eps: [],
      optimization: "Level1 (<4 GiB)",
    },
    benchmarkResult: {
      ep_latencies: [
        { ep: "cpu", seconds: 0.5 },
        { ep: "cuda", seconds: 0.1 },
      ],
      winner_ep: "cpu",
    },
    models: defaultModels(),
  };
}

export function getMockState(): MockState {
  if (typeof window === "undefined") {
    throw new Error("SwiftMask mocks only run in a browser");
  }

  const w = window as unknown as { __SWIFTMASK_MOCK__?: MockState };
  if (!w.__SWIFTMASK_MOCK__) {
    w.__SWIFTMASK_MOCK__ = {
      config: createDefaultConfig(),
      listeners: {},
      calls: [],
      fixtureBytes: new Uint8Array(),
      dialogOpenResult: null,
      dialogAskResult: true,
      dialogMessageResult: "Ok",
      pickFolderResult: null,
      pickOutputDirResult: null,
      folderImages: {},
      existingPaths: [],
      folderPaths: [],
    };
  }
  return w.__SWIFTMASK_MOCK__;
}
