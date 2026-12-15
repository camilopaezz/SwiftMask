import { ask } from "@tauri-apps/plugin-dialog";
import i18n from "../i18n";
import { imageStore } from "../stores/imageStore";
import {
  pendingState,
  type QueueItem,
  type QueueSource,
  queueStore,
} from "../stores/queueStore";
import { settingsStore } from "../stores/settingsStore";
import {
  isProcessBusy,
  type ProcessSettings,
  setCurrentImage,
} from "./currentImage";
import { isImageFile } from "./imageExt";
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
  prodQueueRunnerDeps,
  startQueueProcess,
  waitForQueueIdle,
} from "./queueRunner";
import { showAppErrorNotice, showAppNotice } from "./showAppErrorNotice";
import {
  invokeListFolderImages,
  invokePathIsDir,
  invokePickFolder,
  invokeWatchFolderStart,
  invokeWatchFolderStop,
  listenFolderReady,
} from "./tauri";
import { disarmWatchAutoRun, getWatchAutoRunGate } from "./watchAutoRun";

export const QUEUE_ENQUEUE_CONFIRM_THRESHOLD = 200;

function existingPathSet(): Set<string> {
  return new Set(
    queueStore.getState().items.map((i) => normalizePathKey(i.inputPath)),
  );
}

type QueueDialogs = { askConfirm: (message: string) => Promise<boolean> };

function confirmBatch(count: number, deps: QueueDialogs) {
  return (
    count <= QUEUE_ENQUEUE_CONFIRM_THRESHOLD ||
    deps.askConfirm(i18n.t("queue.enqueueConfirm", { count }))
  );
}

type ImageOptions = { fromWatch?: boolean; defaultOutputDir?: string | null };

function makeItems(
  paths: string[],
  settings: ProcessSettings,
  source: QueueSource | null,
  opts?: ImageOptions,
): QueueItem[] {
  const outDir = resolveOutputDir(
    settings.outputDir,
    opts?.defaultOutputDir,
    source?.kind === "folder" ? source.outputDir : null,
  );
  return paths.map((inputPath) => ({
    id: crypto.randomUUID(),
    inputPath,
    outputPath: deriveOutputPath(inputPath, outDir, settings.mode),
    ...pendingState,
    ...(opts?.fromWatch ? { fromWatch: true } : {}),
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
  return addImages(images, settings, { defaultOutputDir });
}

function addImages(
  paths: string[],
  settings: ProcessSettings,
  options: ImageOptions,
) {
  const queue = queueStore.getState();
  const items = makeItems(
    paths,
    settings,
    queue.active ? queue.source : null,
    options,
  );
  if (queue.active) {
    queue.appendItems(items);
    return "appended";
  }
  imageStore.getState().clear();
  queue.activateWithItems(items, { kind: "drop" });
  return "enqueued";
}

function showInfo(title: string, body?: string): void {
  showAppNotice({ title, body }, "info", "queue");
}

export type EnqueueDropResult =
  | "enqueued"
  | "appended"
  | "rejected"
  | "busy"
  | "cancelled";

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
  await stopFolderWatch();
  queueStore.getState().clearAll();
}

export function queueHasWork(includePending = false) {
  return (
    isQueueRunActive() ||
    queueStore
      .getState()
      .items.some(
        ({ status }) =>
          status === "processing" || (includePending && status === "pending"),
      )
  );
}

async function confirmExit(
  action: "leave" | "replace",
  askConfirm: QueueDialogs["askConfirm"],
): Promise<boolean> {
  const q = queueStore.getState();
  if (!q.active || q.items.length === 0) return true;
  const key = queueHasWork() ? "Live" : "Idle";
  const ok = await askConfirm(i18n.t(`queue.${action}${key}`));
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
  deps: QueueDialogs & {
    listImages?: (path: string) => Promise<string[]>;
  } = {
    askConfirm: ask,
  },
): Promise<"enqueued" | "empty" | "cancelled" | "busy" | "failed"> {
  if (isProcessBusy() && !isQueueRunActive()) return "busy";

  const listImages = deps.listImages ?? invokeListFolderImages;

  if (!(await confirmExit("replace", deps.askConfirm))) {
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

  if (!(await confirmBatch(images.length, deps))) return "cancelled";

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
  deps: QueueDialogs & {
    pathIsDir?: (path: string) => Promise<boolean>;
    /** Mark new rows as watch arrivals (auto-run scope). */
    fromWatch?: boolean;
  } = { askConfirm: ask },
): Promise<EnqueueDropResult> {
  if (isProcessBusy() && !isQueueRunActive()) return "busy";

  const pathIsDir = deps.pathIsDir ?? invokePathIsDir;

  // Classify directories vs files (Tauri may drop a folder path alone).
  const dirFlags = await Promise.all(paths.map((p) => pathIsDir(p)));
  if (dirFlags.some(Boolean) && paths.length > 1) {
    showInfo(
      i18n.t("queue.dropEither.title"),
      i18n.t("queue.dropEither.bodyMixed"),
    );
    return "rejected";
  }

  if (dirFlags[0]) {
    const result = await openFolderAsQueue(paths[0], settings, {
      askConfirm: deps.askConfirm,
    });
    return result === "empty" || result === "failed" ? "rejected" : result;
  }

  const imagePaths = paths.filter(isImageFile);
  if (imagePaths.length === 0) {
    showInfo(
      i18n.t("queue.noImagesDropped.title"),
      paths.length !== imagePaths.length
        ? i18n.t("queue.noImagesDropped.body")
        : undefined,
    );
    return "rejected";
  }

  if (paths.length !== imagePaths.length) {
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

  if (!(await confirmBatch(fresh.length, deps))) return "cancelled";

  return addImages(fresh, settings, { fromWatch: deps.fromWatch });
}

export async function loadSingleImage(
  path: string,
  settings: ProcessSettings,
  deps: QueueDialogs = { askConfirm: ask },
): Promise<boolean> {
  // Classic single-image process busy gate only (queue run may still confirm leave).
  if (isProcessBusy() && !isQueueRunActive()) return false;
  if (!isImageFile(path)) return false;

  if (
    queueStore.getState().active &&
    !(await confirmExit("leave", deps.askConfirm))
  )
    return false;
  setCurrentImage(path, settings);
  return true;
}

export async function clearQueue(): Promise<void> {
  if (queueHasWork() && !(await ask(i18n.t("queue.stopAndClear")))) return;
  await endQueueSession();
}

export function folderDisplayName(path: string): string {
  return baseName(path.replace(/[\\/]+$/, ""));
}

let unsubReady: (() => void) | null = null;

export async function setFolderWatch(enabled: boolean): Promise<void> {
  const source = queueStore.getState().source;
  if (source?.kind !== "folder") return;

  if (!enabled) {
    await stopFolderWatch();
    return;
  }

  // Enabling watch does not arm auto-run — first Process still required.
  try {
    await invokeWatchFolderStart(source.path);
  } catch (err) {
    console.error("watch_folder_start failed", err);
    showAppErrorNotice(err, { code: "watch_start_failed" });
    return;
  }
  if (!unsubReady) {
    try {
      unsubReady = await listenFolderReady((payload) => {
        void onFolderReady(payload.path);
      });
    } catch (err) {
      console.error("listen folder:ready failed", err);
      await stopFolderWatch();
      showAppErrorNotice(err, { code: "watch_listen_failed" });
      return;
    }
  }
  queueStore.getState().setWatch(true);
}

async function stopFolderWatch(): Promise<void> {
  try {
    await invokeWatchFolderStop();
  } catch {
    // ignore
  }
  unsubReady?.();
  unsubReady = null;
  const source = queueStore.getState().source;
  if (source?.kind === "folder" && source.watch) {
    queueStore.getState().setWatch(false);
  }
  // Closing/clearing the watch session resets the Process gate.
  disarmWatchAutoRun();
}

async function onFolderReady(path: string): Promise<void> {
  const source = queueStore.getState().source;
  if (source?.kind !== "folder" || !source.watch) return;

  const result = await enqueueFromDrop([path], settingsStore.getState(), {
    askConfirm: async () => true,
    fromWatch: true,
  });
  if (result !== "enqueued" && result !== "appended") return;

  // Spec §2.5: watch auto-run always overwrites (no dialog).
  // Auto-process only when armed (after first manual Process), and only
  // watch arrivals (not leftover open-folder pending).
  if (getWatchAutoRunGate() !== "armed") return;
  if (isQueueRunActive()) return;

  await startQueueProcess({
    ...prodQueueRunnerDeps(),
    forceOverwriteAll: true,
    pendingScope: "watch-only",
  });
}
