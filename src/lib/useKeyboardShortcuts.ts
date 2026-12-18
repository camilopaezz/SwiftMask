import { useEffect } from "react";
import { imageStore } from "../stores/imageStore";
import { queueStore } from "../stores/queueStore";
import { settingsStore } from "../stores/settingsStore";
import { isUiLocked } from "./busy";
import { cancelProcess, startProcess } from "./currentImage";
import {
  isEditableTarget,
  matchShortcutKey,
  resolveShortcutAction,
  type ShortcutFlags,
  shortcutContextEnabled,
} from "./keyboardShortcuts";
import { openImageFile } from "./openImage";
import { pasteImages } from "./pasteImages";
import { clearQueue, openFolderAsQueue, pickAndOpenFolder } from "./queue";
import {
  cancelQueueProcess,
  isQueueRunActive,
  startQueueProcess,
} from "./queueRunner";

function moveSelection(direction: "ArrowUp" | "ArrowDown" | "cycle") {
  const { items, selectedId, select } = queueStore.getState();
  if (!items.length) return;
  const index = Math.max(
    0,
    items.findIndex((item) => item.id === selectedId),
  );
  const next = direction === "ArrowUp" ? index - 1 : index + 1;
  select((items[next] ?? items[direction === "cycle" ? 0 : index]).id);
}

// Development fixtures use Ctrl+Alt even before the app is ready.
function fixtureShortcut(event: KeyboardEvent) {
  if (!event.ctrlKey || !event.altKey) return;
  switch (event.key.toLowerCase()) {
    case "q":
      window.__swiftmaskInjectDrop?.(
        ["a", "b", "c"].map(
          (id) => `/tmp/swiftmask-cp1-fixtures/photo-${id}.png`,
        ),
      );
      break;
    case "f":
      void openFolderAsQueue(
        "/tmp/swiftmask-cp4-folder",
        settingsStore.getState(),
      );
      break;
    case "c":
      void clearQueue();
      break;
    case "j":
      moveSelection("cycle");
      break;
    default:
      return;
  }
  event.preventDefault();
}

export function useKeyboardShortcuts(options: ShortcutFlags) {
  const enabled = shortcutContextEnabled(options);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (import.meta.env.DEV) fixtureShortcut(event);
      if (!enabled || event.repeat) return;

      const queue = queueStore.getState();
      const { active, items, selectedId } = queue;

      if (active) {
        if (event.key === "Delete" || event.key === "Backspace") {
          const item = items.find((i) => i.id === selectedId);
          if (item && item.status !== "processing") {
            event.preventDefault();
            queue.remove(item.id);
            return;
          }
        }
        if (
          queue.drawerOpen &&
          (event.key === "ArrowDown" || event.key === "ArrowUp")
        ) {
          event.preventDefault();
          moveSelection(event.key);
          return;
        }
      }

      const key = matchShortcutKey(event);
      if (!key) return;

      if (key === "paste" && isEditableTarget(event.target)) return;

      const { current } = imageStore.getState();
      const running = isQueueRunActive();
      const action = resolveShortcutAction(key, {
        enabled,
        isProcessing: current?.status === "processing" || running,
        hasImage: !!current || (active && items.length > 0),
        isBusy: isUiLocked(),
      });
      if (!action) return;

      event.preventDefault();
      const commands = {
        open: openImageFile,
        openFolder: pickAndOpenFolder,
        paste: pasteImages,
        process: active ? startQueueProcess : startProcess,
        cancel: active && running ? cancelQueueProcess : cancelProcess,
      };
      void commands[action]();
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}
