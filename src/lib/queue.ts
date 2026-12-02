import { ask } from "@tauri-apps/plugin-dialog";
import i18n from "../i18n";
import { type ImageItem, imageStore } from "../stores/imageStore";
import {
  type QueueItem,
  type QueueSource,
  type QueueState,
  queueStore,
  resolveQueuePreviewId,
} from "../stores/queueStore";
import { settingsStore } from "../stores/settingsStore";
import { uiStore } from "../stores/uiStore";
import { isProcessBusy, type ProcessSettings } from "./currentImage";
import { isImageFile } from "./imageExt";
import { isProcessableMode } from "./models";
import {
  baseName,
  deriveFolderOutputDir,
  deriveOutputPath,
  normalizePathKey,
  resolveOutputDir,
} from "./path";
import {
  cancelQueueProcess,
  forceQueueIdle,
  isQueueRunActive,
  type QueueRunnerDeps,
  startQueueProcess,
  waitForQueueIdle,
} from "./queueRunner";
import {
  invokeListFolderImages,
  invokePathIsDir,
  invokePickFolder,
} from "./tauri";

export const QUEUE_ENQUEUE_CONFIRM_THRESHOLD = 200;

export { isImageFile } from "./imageExt";

function existingPathSet(): Set<string> {
  return new Set(
    queueStore.getState().items.map((i) => normalizePathKey(i.inputPath)),
  );
}

/** Effective output dir: folder sibling for folder source, else settings.outputDir. */
function queueOutputDir(
  settings: ProcessSettings,
  source: QueueSource | null = queueStore.getState().source,
  fallbackOutputDir: string | null = null,
): string | null {
  return resolveOutputDir(
    settings.outputDir,
    fallbackOutputDir,
    source?.kind === "folder" ? source.outputDir : null,
  );
}

function makeItems(
  paths: string[],
  settings: ProcessSettings,
  source: QueueSource | null,
  opts?: { fromWatch?: boolean; defaultOutputDir?: string | null },
): QueueItem[] {
  const outDir = queueOutputDir(
    settings,
    source,
    opts?.defaultOutputDir ?? null,
  );
  const fromWatch = opts?.fromWatch === true;
  return paths.map((inputPath) => ({
    id: crypto.randomUUID(),
    inputPath,
    outputPath: deriveOutputPath(inputPath, outDir, settings.mode),
    status: "pending" as const,
    progress: 0,
    stage: null,
    error: null,
    jobId: null,
    ...(fromWatch ? { fromWatch: true } : {}),
    ...(opts?.defaultOutputDir
      ? { defaultOutputDir: opts.defaultOutputDir }
      : {}),
  }));
}

/** Add clipboard image paths without starting processing. */
export function enqueueClipboardImages(
  paths: string[],
  settings: ProcessSettings,
  defaultOutputDir: string | null,
): "enqueued" | "appended" | "rejected" {
  const known = existingPathSet();
  const images = paths.filter((path) => {
    if (!isImageFile(path)) return false;
    const key = normalizePathKey(path);
    if (known.has(key)) return false;
    known.add(key);
    return true;
  });
  if (!images.length) return "rejected";
  const wasActive = queueStore.getState().active;
  const source = wasActive
    ? queueStore.getState().source
    : ({ kind: "drop" } as QueueSource);
  const items = makeItems(images, settings, source, { defaultOutputDir });
  if (!wasActive) imageStore.getState().clear();
  if (wasActive) {
    queueStore.getState().appendItems(items);
    return "appended";
  }
  queueStore.getState().activateWithItems(items, { kind: "drop" });
  return "enqueued";
}

function showInfo(title: string, body?: string): void {
  uiStore.getState().showNotice({
    severity: "info",
    title,
    body,
    code: "queue",
  });
}

export type EnqueueDropResult =
  /** One image with no queue: opened on its own (or already open). */
  "single" | "enqueued" | "appended" | "rejected" | "busy" | "cancelled";

/**
 * Cancel active run (if any), stop folder watch, clear queue → classic idle.
 * Shared by clear all, replace folder, leave queue for single-image.
 */
async function endQueueSession(): Promise<void> {
  if (isQueueRunActive()) {
    await cancelQueueProcess();
    try {
      await waitForQueueIdle(10_000);
    } catch {
      // Timeout / orphaned running flag: force idle so leave/clear can proceed.
      forceQueueIdle();
    }
  }
  const { stopFolderWatch } = await import("./folderWatch");
  await stopFolderWatch();
  queueStore.getState().clearAll();
}

async function confirmReplaceIfNeeded(
  askConfirm: (message: string) => Promise<boolean>,
): Promise<boolean> {
  const q = queueStore.getState();
  if (!q.active || q.items.length === 0) return true;
  const live =
    q.running ||
    isQueueRunActive() ||
    q.items.some((i) => i.status === "processing");
  const ok = await askConfirm(
    live ? i18n.t("queue.replaceLive") : i18n.t("queue.replaceIdle"),
  );
  if (!ok) return false;
  await endQueueSession();
  return true;
}

/**
 * Open a folder as batch source: top-level images → queue, outputs to `{folder}-nobg/`.
 */
export async function openFolderAsQueue(
  folderPath: string,
  settings: ProcessSettings,
  deps: {
    askConfirm: (message: string) => Promise<boolean>;
    listImages?: (path: string) => Promise<string[]>;
  } = {
    askConfirm: (msg) => ask(msg),
  },
): Promise<"enqueued" | "empty" | "cancelled" | "busy" | "failed"> {
  if (isProcessBusy() && !isQueueRunActive()) return "busy";

  const listImages = deps.listImages ?? invokeListFolderImages;

  if (!(await confirmReplaceIfNeeded(deps.askConfirm))) {
    return "cancelled";
  }

  let images: string[];
  try {
    images = await listImages(folderPath);
  } catch (err) {
    console.error("list_folder_images failed", err);
    showInfo(i18n.t("queue.couldNotReadFolder"), String(err));
    return "failed";
  }

  if (images.length === 0) {
    showInfo(
      i18n.t("queue.noImagesInFolder.title"),
      i18n.t("queue.noImagesInFolder.body"),
    );
    return "empty";
  }

  if (images.length > QUEUE_ENQUEUE_CONFIRM_THRESHOLD) {
    const ok = await deps.askConfirm(
      i18n.t("queue.enqueueConfirm", { count: images.length }),
    );
    if (!ok) return "cancelled";
  }

  // Path only — create `{folder}-nobg/` when Process actually starts (queueRunner).
  const outputDir = deriveFolderOutputDir(folderPath);

  imageStore.getState().clear();
  const source: QueueSource = {
    kind: "folder",
    path: folderPath,
    outputDir,
    watch: false,
  };
  const items = makeItems(images, settings, source);
  queueStore.getState().activateWithItems(items, source);
  return "enqueued";
}

export async function pickAndOpenFolder(
  settings: ProcessSettings,
): Promise<boolean> {
  try {
    const path = await invokePickFolder();
    if (!path) return false;
    const result = await openFolderAsQueue(path, settings);
    return result === "enqueued";
  } catch (err) {
    console.error("pick folder failed", err);
    showInfo(i18n.t("queue.couldNotOpenFolder"), String(err));
    return false;
  }
}

export async function enqueueFromDrop(
  paths: string[],
  settings: ProcessSettings,
  deps: {
    askConfirm: (message: string) => Promise<boolean>;
    pathIsDir?: (path: string) => Promise<boolean>;
    /** Mark new rows as watch arrivals (auto-run scope). */
    fromWatch?: boolean;
  } = { askConfirm: (msg) => ask(msg) },
): Promise<EnqueueDropResult> {
  if (isProcessBusy() && !isQueueRunActive()) return "busy";

  const pathIsDir = deps.pathIsDir ?? invokePathIsDir;

  // Classify directories vs files (Tauri may drop a folder path alone).
  const dirFlags = await Promise.all(paths.map((p) => pathIsDir(p)));
  const dirs = paths.filter((_, i) => dirFlags[i]);
  const files = paths.filter((_, i) => !dirFlags[i]);
  const imagePaths = files.filter(isImageFile);
  const nonImageFiles = files.filter((p) => !isImageFile(p));

  if (
    dirs.length > 0 &&
    (imagePaths.length > 0 || nonImageFiles.length > 0 || dirs.length > 1)
  ) {
    showInfo(
      i18n.t("queue.dropEither.title"),
      i18n.t("queue.dropEither.bodyMixed"),
    );
    return "rejected";
  }

  const singleDir = dirs.length === 1 ? dirs[0] : undefined;
  if (singleDir !== undefined) {
    const result = await openFolderAsQueue(singleDir, settings, {
      askConfirm: deps.askConfirm,
    });
    if (result === "enqueued") return "enqueued";
    if (result === "cancelled") return "cancelled";
    if (result === "busy") return "busy";
    return "rejected";
  }

  if (imagePaths.length === 0) {
    showInfo(
      i18n.t("queue.noImagesDropped.title"),
      nonImageFiles.length > 0
        ? i18n.t("queue.noImagesDropped.body")
        : undefined,
    );
    return "rejected";
  }

  if (nonImageFiles.length > 0) {
    showInfo(
      i18n.t("queue.dropEither.title"),
      i18n.t("queue.dropEither.bodyMixedFiles"),
    );
    return "rejected";
  }

  const known = existingPathSet();
  const fresh = imagePaths.filter((p) => !known.has(normalizePathKey(p)));
  if (fresh.length === 0) {
    showInfo(
      i18n.t("queue.alreadyInQueue.title"),
      i18n.t("queue.alreadyInQueue.body"),
    );
    return "rejected";
  }

  if (fresh.length > QUEUE_ENQUEUE_CONFIRM_THRESHOLD) {
    const ok = await deps.askConfirm(
      i18n.t("queue.enqueueConfirm", { count: fresh.length }),
    );
    if (!ok) return "cancelled";
  }

  const wasActive = queueStore.getState().active;
  const source = wasActive
    ? queueStore.getState().source
    : ({ kind: "drop" } as QueueSource);

  if (wasActive) {
    // Dropping images onto a folder session: append with folder output rules.
    const items = makeItems(fresh, settings, source, {
      fromWatch: deps.fromWatch === true,
    });
    queueStore.getState().appendItems(items);
    return "appended";
  }

  // No queue yet: one image opens on its own; a queue starts only once there
  // is a second image (several in one drop, or one more beside the open image).
  const current = imageStore.getState().current;
  const additions = current
    ? fresh.filter(
        (p) => normalizePathKey(p) !== normalizePathKey(current.inputPath),
      )
    : fresh;

  if (!current && additions.length === 1 && deps.fromWatch !== true) {
    const [path] = additions as [string];
    imageStore.getState().set({
      id: crypto.randomUUID(),
      inputPath: path,
      outputPath: deriveOutputPath(path, settings.outputDir, settings.mode),
      status: "ready",
      progress: 0,
      stage: null,
      error: null,
    });
    return "single";
  }

  // Dropping the open image again leaves it as it is.
  if (additions.length === 0) return "single";

  const items = makeItems(additions, settings, source, {
    fromWatch: deps.fromWatch === true,
  });
  const leading = current ? [queueItemFromImage(current, settings)] : [];

  imageStore.getState().clear();
  queueStore.getState().activateWithItems([...leading, ...items], {
    kind: "drop",
  });
  return "enqueued";
}

/**
 * The open single image as the first queue row, keeping its result: a finished
 * image stays done (same output), a failed one stays failed, anything else
 * waits for Process.
 */
function queueItemFromImage(
  image: ImageItem,
  settings: ProcessSettings,
): QueueItem {
  const status =
    image.status === "done" && image.outputPath
      ? "done"
      : image.status === "error"
        ? "failed"
        : "pending";
  const outputPath =
    status === "done" && image.outputPath
      ? image.outputPath
      : deriveOutputPath(
          image.inputPath,
          resolveOutputDir(settings.outputDir, image.defaultOutputDir ?? null),
          settings.mode,
        );
  return {
    id: image.id,
    inputPath: image.inputPath,
    outputPath,
    status,
    progress: status === "done" ? 100 : 0,
    stage: null,
    error: status === "failed" ? image.error : null,
    jobId: null,
    ...(image.defaultOutputDir
      ? { defaultOutputDir: image.defaultOutputDir }
      : {}),
  };
}

/**
 * The finished or failed row the queue's Process button runs again: the row in
 * the preview, once nothing is pending or running. Lets the user re-process an
 * image after switching modes without re-adding it.
 */
export function queueRerunTarget(
  state: Pick<QueueState, "items" | "pinnedId" | "selectedId" | "running">,
): QueueItem | null {
  if (state.running) return null;
  if (
    state.items.some((i) => i.status === "pending" || i.status === "processing")
  ) {
    return null;
  }
  const id = resolveQueuePreviewId(state);
  const item = state.items.find((i) => i.id === id);
  return item && (item.status === "done" || item.status === "failed")
    ? item
    : null;
}

/**
 * Queue Process: drain pending rows, or, when none are pending, re-run the
 * previewed finished/failed row with the current mode. A re-run that does not
 * start (overwrite dialog cancelled, mode not ready, busy) puts the row back
 * exactly as it was.
 */
export async function processQueue(
  deps?: QueueRunnerDeps,
): ReturnType<typeof startQueueProcess> {
  const target = queueRerunTarget(queueStore.getState());
  if (!target) return startQueueProcess(deps);

  const { mode, models } = settingsStore.getState();
  if (!isProcessableMode(mode, models)) return "blocked";

  const before = target;
  queueStore.getState().resetToPending(target.id);
  let result: Awaited<ReturnType<typeof startQueueProcess>>;
  try {
    result = await startQueueProcess(deps);
  } catch (err) {
    restoreUnstartedRerun(before);
    throw err;
  }
  if (result !== "started") restoreUnstartedRerun(before);
  return result;
}

function restoreUnstartedRerun(before: QueueItem): void {
  const now = queueStore.getState().items.find((i) => i.id === before.id);
  if (now?.status !== "pending") return;
  queueStore.getState().patchItem(before.id, {
    status: before.status,
    progress: before.progress,
    stage: before.stage,
    error: before.error,
    jobId: before.jobId,
    outputPath: before.outputPath,
  });
}

export async function loadSingleImage(
  path: string,
  settings: ProcessSettings,
  deps: {
    askConfirm: (message: string) => Promise<boolean>;
  } = { askConfirm: (msg) => ask(msg) },
): Promise<boolean> {
  // Classic single-image process busy gate only (queue run may still confirm leave).
  if (isProcessBusy() && !isQueueRunActive()) return false;
  if (!isImageFile(path)) return false;

  const q = queueStore.getState();
  if (q.active && q.items.length > 0) {
    const live =
      q.running ||
      isQueueRunActive() ||
      q.items.some((i) => i.status === "processing");
    const ok = await deps.askConfirm(
      live ? i18n.t("queue.leaveLive") : i18n.t("queue.leaveIdle"),
    );
    if (!ok) return false;
    await endQueueSession();
  }

  const item = {
    id: crypto.randomUUID(),
    inputPath: path,
    outputPath: deriveOutputPath(path, settings.outputDir, settings.mode),
    status: "ready" as const,
    progress: 0,
    stage: null,
    error: null,
  };
  imageStore.getState().set(item);
  return true;
}

export function removeQueueItem(id: string): void {
  queueStore.getState().remove(id);
}

export async function clearQueue(): Promise<void> {
  const q = queueStore.getState();
  if (
    q.running ||
    isQueueRunActive() ||
    q.items.some((i) => i.status === "processing")
  ) {
    const ok = await ask(i18n.t("queue.stopAndClear"));
    if (!ok) return;
  }
  await endQueueSession();
}

export function selectQueueItem(id: string): void {
  queueStore.getState().select(id);
}

export function folderDisplayName(path: string): string {
  return baseName(path.replace(/[\\/]+$/, ""));
}
