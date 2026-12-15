import i18n from "../i18n";
import { queueStore } from "../stores/queueStore";
import { settingsStore } from "../stores/settingsStore";
import { isProcessBusy, setCurrentImage } from "./currentImage";
import { isImageFile } from "./imageExt";
import type { ProcessSettings } from "./path";
import { enqueueClipboardImages } from "./queue";
import { showAppErrorNotice, showAppNotice } from "./showAppErrorNotice";
import { type ClipboardImages, invokeImportClipboardImages } from "./tauri";

export type PasteDeps = {
  importImages: () => Promise<ClipboardImages>;
  getSettings: () => ProcessSettings;
};

const productionDeps: PasteDeps = {
  importImages: invokeImportClipboardImages,
  getSettings: settingsStore.getState,
};

function pasteBlocked() {
  if (queueStore.getState().active || !isProcessBusy()) return false;
  showAppNotice(
    { title: i18n.t("paste.busy.title"), body: i18n.t("paste.busy.body") },
    "info",
    "paste_busy",
  );
  return true;
}

let pasteInFlight = false;

/** Import clipboard image files or pixels into the current single/queue workflow. */
export async function pasteImages(
  deps: PasteDeps = productionDeps,
): Promise<void> {
  if (pasteInFlight || pasteBlocked()) return;
  pasteInFlight = true;
  try {
    const result = await deps.importImages();
    if (!result.paths?.length || pasteBlocked()) return;
    const paths = result.paths.filter(isImageFile);
    // Unsupported clipboard content is a deliberate no-op.
    if (!paths.length) return;
    const settings = deps.getSettings();
    const defaultOutputDir =
      result.kind === "pixels" ? result.default_output_dir : null;

    if (queueStore.getState().active || paths.length > 1) {
      enqueueClipboardImages(paths, settings, defaultOutputDir);
    } else {
      setCurrentImage(paths[0], settings, defaultOutputDir);
    }
  } catch (err) {
    console.error("paste images failed", err);
    showAppErrorNotice(err);
  } finally {
    pasteInFlight = false;
  }
}

export function resetPasteInFlightForTests(): void {
  pasteInFlight = false;
}
