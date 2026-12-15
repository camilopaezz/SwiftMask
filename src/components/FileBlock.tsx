import { useTranslation } from "react-i18next";
import { useUiLocked } from "../lib/busy";
import { clearCurrent } from "../lib/currentImage";

import { openImageFile } from "../lib/openImage";
import {
  folderDisplayName,
  pickAndOpenFolder,
  setFolderWatch,
} from "../lib/queue";
import { useImageStore } from "../stores/imageStore";
import { fileNameFromPath, useQueueStore } from "../stores/queueStore";
import { useSettingsStore } from "../stores/settingsStore";

export function FileBlock() {
  const { t } = useTranslation();
  const current = useImageStore((state) => state.current);
  const queueActive = useQueueStore((state) => state.active);
  const queueItems = useQueueStore((state) => state.items);
  const source = useQueueStore((state) => state.source);
  const mode = useSettingsStore((state) => state.mode);
  const outputDir = useSettingsStore((state) => state.outputDir);
  const busy = useUiLocked();

  const empty = !queueActive && !current;
  const folder = queueActive && source?.kind === "folder" ? source : null;
  const watchOn = folder?.watch ?? false;
  const watchDisabled = busy && !watchOn;

  let title = t("fileBlock.noImage");
  let subtitle = t("fileBlock.selectOrOpen");
  let titleAttr: string | undefined;
  if (folder) {
    title = folderDisplayName(folder.path);
    titleAttr = `${folder.path} → ${folder.outputDir}`;
    subtitle = t(watchOn ? "fileBlock.watching" : "fileBlock.folderSession");
  } else if (queueActive) {
    title = t("fileBlock.imagesInQueue", { count: queueItems.length });
    titleAttr = title;
    subtitle = t("fileBlock.dropMore");
  } else if (current) {
    title = fileNameFromPath(current.inputPath);
    titleAttr = current.inputPath;
    subtitle = t("fileBlock.singleImage");
  }

  return (
    <div className="file-block">
      <div className="file-block-source" title={titleAttr}>
        <div className="file-block-source-text">
          <strong className={empty ? "is-muted" : undefined}>{title}</strong>
          <span>{subtitle}</span>
        </div>
        {folder && (
          <label
            className={`watch-toggle${watchOn ? " is-on" : ""}${watchDisabled ? " is-disabled" : ""}`}
          >
            <input
              type="checkbox"
              role="switch"
              aria-checked={watchOn}
              checked={watchOn}
              disabled={watchDisabled}
              onChange={(e) => {
                void setFolderWatch(e.target.checked);
              }}
            />
            <span className="watch-toggle-track" aria-hidden>
              <span className="watch-toggle-thumb" />
            </span>
            <span className="watch-toggle-label">{t("fileBlock.watch")}</span>
          </label>
        )}
        {!queueActive && current && (
          <button
            type="button"
            className="file-block-remove btn-ghost"
            title={t("fileBlock.removeImage")}
            aria-label={t("fileBlock.removeImage")}
            onClick={clearCurrent}
            disabled={busy}
          >
            {t("common.remove")}
          </button>
        )}
      </div>

      <div className="file-block-actions">
        <button
          type="button"
          className={empty ? "btn-primary" : undefined}
          title={t("fileBlock.selectImageTitle")}
          onClick={() => void openImageFile({ mode, outputDir })}
          disabled={busy}
        >
          {t("fileBlock.selectImage")}
        </button>
        <button
          type="button"
          title={t("fileBlock.openFolderTitle")}
          onClick={() => void pickAndOpenFolder({ mode, outputDir })}
          disabled={busy}
        >
          {t("fileBlock.openFolder")}
        </button>
      </div>
    </div>
  );
}
