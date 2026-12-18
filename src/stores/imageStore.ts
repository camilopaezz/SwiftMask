import { create } from "zustand";
import type { FallbackInfo } from "../lib/errorCopy";
import type { AppErrorPayload } from "../lib/parseAppError";

export type ImageStatus =
  | "ready"
  | "processing"
  | "done"
  | "error"
  | "cancelled";

export type ImageItem = {
  id: string;
  inputPath: string;
  outputPath: string | null;
  status: ImageStatus;
  progress: number;
  stage: string | null;
  error: AppErrorPayload | null;
  /** Native fallback output directory attached to pasted clipboard pixels. */
  defaultOutputDir?: string | null;
};

type CurrentImage = ImageItem & {
  /** Unique per attempt. Keep it on optimistic cancel until the native slot is free. */
  jobId?: string;
  fallback?: FallbackInfo;
};

export type ImageState = {
  current: CurrentImage | null;
  /** From overwrite confirmation through return of the native command. */
  starting: boolean;

  set: (item: CurrentImage) => void;
  patch: (patch: Partial<CurrentImage>) => void;
  clear: () => void;
};

export const useImageStore = create<ImageState>((set) => ({
  current: null,
  starting: false,
  set: (item) => set({ current: item }),
  patch: (patch) =>
    set((state) =>
      state.current ? { current: { ...state.current, ...patch } } : state,
    ),
  clear: () => set({ current: null }),
}));

export const imageStore = useImageStore;
