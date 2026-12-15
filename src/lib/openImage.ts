import { open } from "@tauri-apps/plugin-dialog";
import { settingsStore } from "../stores/settingsStore";
import { isProcessBusy } from "./currentImage";
import { IMAGE_PICKER_EXTENSIONS } from "./imageExt";
import { loadSingleImage } from "./queue";
import { showAppErrorNotice } from "./showAppErrorNotice";

export async function openImageFile() {
  if (isProcessBusy()) return false;
  const settings = settingsStore.getState();
  try {
    const selected = await open({
      multiple: false,
      filters: [{ name: "Images", extensions: IMAGE_PICKER_EXTENSIONS }],
    });
    const path = Array.isArray(selected) ? selected[0] : selected;
    return path && !isProcessBusy() ? loadSingleImage(path, settings) : false;
  } catch (err) {
    console.error("open image dialog failed", err);
    showAppErrorNotice(err);
    return false;
  }
}
