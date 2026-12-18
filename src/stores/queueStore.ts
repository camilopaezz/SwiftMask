import { create } from "zustand";
import type { AppErrorPayload } from "../lib/parseAppError";
import type { ImageItem } from "./imageStore";

export { baseName as fileNameFromPath } from "../lib/path";

export type QueueItemStatus = "pending" | "processing" | "done" | "failed";

export type QueueItem = Omit<ImageItem, "status" | "outputPath"> & {
  outputPath: string;
  status: QueueItemStatus;
  /** Active inference job id while processing. */
  jobId: string | null;
  /**
   * FIFO order for pending processing and stable display within a status group.
   * Assigned on activate/append when missing (external factories may omit it).
   */
  seq?: number;
  /**
   * Enqueued by folder-watch settle. Watch auto-run only drains these until the
   * user hits Process (which drains all pending).
   */
  fromWatch?: boolean;
};

export type QueueSource =
  | { kind: "drop" }
  | { kind: "folder"; path: string; outputDir: string; watch: boolean };

export type QueueState = {
  active: boolean;
  items: QueueItem[];
  selectedId: string | null;
  /** User pinned a row for preview; null = auto-follow running/selected. */
  pinnedId: string | null;
  source: QueueSource | null;
  drawerOpen: boolean;
  drawerTouched: boolean;
  /** Serial run in progress. */
  running: boolean;
  /** User requested cancel of the current job only. */
  cancelRequested: boolean;
};

export type QueueActions = {
  activateWithItems: (items: QueueItem[], source: QueueSource) => void;
  appendItems: (items: QueueItem[]) => void;
  select: (id: string | null) => void;
  pin: (id: string | null) => void;
  remove: (id: string) => void;
  clearAll: () => void;
  clearByStatus: (status: QueueItemStatus) => void;
  toggleDrawer: () => void;
  setRunning: (running: boolean) => void;
  setCancelRequested: (cancel: boolean) => void;
  patchItem: (id: string, patch: Partial<QueueItem>) => void;
  markDone: (id: string, outputPath: string) => void;
  markFailed: (id: string, error: AppErrorPayload) => void;
  resetToPending: (id: string) => void;
  retryAllFailed: () => void;
  setWatch: (watch: boolean) => void;
};

const rank = { processing: 0, pending: 1, failed: 2, done: 3 };

function sortItems(items: QueueItem[]): QueueItem[] {
  return items.sort(
    (a, b) =>
      rank[a.status] - rank[b.status] ||
      (a.seq ?? 0) - (b.seq ?? 0) ||
      a.id.localeCompare(b.id),
  );
}

function assignSeqs(
  items: QueueItem[],
  existing: QueueItem[] = [],
): QueueItem[] {
  let last = existing.reduce((max, item) => Math.max(max, item.seq ?? 0), 0);
  return items.map((item) => {
    if (item.seq == null) return { ...item, seq: ++last };
    last = Math.max(last, item.seq);
    return item;
  });
}

export const pendingState = {
  status: "pending",
  progress: 0,
  stage: null,
  error: null,
  jobId: null,
} as const;

function updateItems(
  state: QueueState,
  matches: (item: QueueItem) => boolean,
  patch: Partial<QueueItem>,
) {
  const items = state.items.map((item) =>
    matches(item) ? { ...item, ...patch } : item,
  );
  return {
    items:
      patch.status || "seq" in patch || "id" in patch
        ? sortItems(items)
        : items,
  };
}

function makeEmpty(): QueueState {
  return {
    active: false,
    items: [],
    selectedId: null,
    pinnedId: null,
    source: null,
    drawerOpen: true,
    drawerTouched: false,
    running: false,
    cancelRequested: false,
  };
}

function afterRemoval(
  state: QueueState,
  items: QueueItem[],
  removedId?: string,
) {
  if (!items.length && (removedId !== undefined || !state.running))
    return makeEmpty();
  const removed = (id: string | null) =>
    removedId === undefined
      ? !items.some((i) => i.id === id)
      : id === removedId;
  return {
    items,
    active: true,
    selectedId: removed(state.selectedId)
      ? (items[0]?.id ?? null)
      : state.selectedId,
    pinnedId: removed(state.pinnedId) ? null : state.pinnedId,
  };
}

export const useQueueStore = create<QueueState & QueueActions>((set, get) => ({
  ...makeEmpty(),

  activateWithItems: (items, source) => {
    if (items.length === 0) return;
    const state = get();
    set({
      active: true,
      items: sortItems(assignSeqs(items)),
      selectedId: items[0].id,
      pinnedId: null,
      source,
      drawerOpen: state.drawerTouched ? state.drawerOpen : true,
      running: false,
      cancelRequested: false,
    });
  },

  appendItems: (items) => {
    if (items.length === 0) return;
    set((state) => {
      const withSeq = assignSeqs(items, state.items);
      const next = sortItems([...state.items, ...withSeq]);
      return {
        active: true,
        items: next,
        selectedId: state.selectedId ?? withSeq[0]?.id ?? null,
        source: state.source ?? { kind: "drop" },
        drawerOpen: state.drawerTouched ? state.drawerOpen : true,
      };
    });
  },

  select: (id) => set({ selectedId: id, pinnedId: id }),

  pin: (id) => set({ pinnedId: id }),

  remove: (id) =>
    set((state) => {
      const target = state.items.find((i) => i.id === id);
      if (target?.status === "processing") return state;
      const items = state.items.filter((i) => i.id !== id);
      return afterRemoval(state, items, id);
    }),

  clearAll: () => set(makeEmpty()),

  clearByStatus: (status) =>
    set((state) =>
      status === "processing"
        ? state
        : afterRemoval(
            state,
            state.items.filter((i) => i.status !== status),
          ),
    ),

  toggleDrawer: () =>
    set((state) => ({
      drawerOpen: !state.drawerOpen,
      drawerTouched: true,
    })),

  setRunning: (running) => set({ running, cancelRequested: false }),

  setCancelRequested: (cancel) => set({ cancelRequested: cancel }),

  patchItem: (id, patch) =>
    set((state) => updateItems(state, (item) => item.id === id, patch)),

  markDone: (id, outputPath) =>
    get().patchItem(id, {
      ...pendingState,
      status: "done",
      progress: 100,
      outputPath,
    }),

  markFailed: (id, error) =>
    set((state) => ({
      ...updateItems(state, (item) => item.id === id, {
        ...pendingState,
        status: "failed",
        error,
      }),
      drawerOpen: true,
      drawerTouched: true,
    })),

  resetToPending: (id) => get().patchItem(id, pendingState),

  retryAllFailed: () =>
    set((state) =>
      updateItems(state, (item) => item.status === "failed", pendingState),
    ),

  setWatch: (watch) =>
    set((state) => {
      if (state.source?.kind !== "folder" || state.source.watch === watch)
        return state;
      return {
        source: { ...state.source, watch },
      };
    }),
}));

export const queueStore = useQueueStore;

/** Preview target: pinned, else processing, else selected, else first. */
export function resolveQueuePreview({
  items,
  pinnedId,
  selectedId,
}: Pick<QueueState, "items" | "pinnedId" | "selectedId">) {
  return (
    (pinnedId ? items.find((i) => i.id === pinnedId) : undefined) ??
    items.find((i) => i.status === "processing") ??
    (selectedId ? items.find((i) => i.id === selectedId) : undefined) ??
    items[0] ??
    null
  );
}

export function summarizeQueue(items: QueueItem[]) {
  const counts = { pending: 0, done: 0, failed: 0 };
  let processing: QueueItem | undefined;
  for (const item of items) {
    if (item.status === "processing") processing ??= item;
    else counts[item.status]++;
  }
  return { ...counts, processing };
}
