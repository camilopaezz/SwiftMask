import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import alertIcon from "../assets/icons/queue/alert.svg?raw";
import checkIcon from "../assets/icons/queue/check.svg?raw";
import externalLinkIcon from "../assets/icons/queue/external-link.svg?raw";
import rotateCcwIcon from "../assets/icons/queue/rotate-ccw.svg?raw";
import xIcon from "../assets/icons/queue/x.svg?raw";
import { clearQueue } from "../lib/queue";
import { revealPath } from "../lib/revealPath";
import { useAnimatedPresence } from "../lib/useAnimatedPresence";
import {
  fileNameFromPath,
  type QueueItem,
  resolveQueuePreview,
  summarizeQueue,
  useQueueStore,
} from "../stores/queueStore";
import { InlineSvg } from "./InlineSvg";

const ROW_ACTIONS = {
  retry: {
    icon: rotateCcwIcon,
    title: "queueDrawer.retry",
    aria: "queueDrawer.retryAria",
  },
  reveal: {
    icon: externalLinkIcon,
    title: "queueDrawer.showInFolder",
    aria: "queueDrawer.showInFolderAria",
  },
  remove: {
    icon: xIcon,
    title: "queueDrawer.removeFromQueue",
    aria: "queueDrawer.removeAria",
  },
} as const;

function StatusMark({ item }: { item: QueueItem }) {
  if (item.status === "done") {
    return (
      <InlineSvg svg={checkIcon} className="queue-status-icon" aria-hidden />
    );
  }
  if (item.status === "failed") {
    return (
      <InlineSvg svg={alertIcon} className="queue-status-icon" aria-hidden />
    );
  }
  if (item.status === "processing") {
    return <span className="queue-status-dot" aria-hidden />;
  }
  // pending / queued — leave the slot empty for alignment
  return null;
}

function rowTitle(item: QueueItem): string {
  if (item.status === "failed" && item.error?.message) {
    return `${item.inputPath} — ${item.error.message}`;
  }
  return item.inputPath;
}

export function QueueDrawer() {
  const { t } = useTranslation();
  const queue = useQueueStore();
  const { items, selectedId, drawerOpen, running, source, clearByStatus } =
    queue;
  const preview = resolveQueuePreview(queue);

  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  // Matches .queue-menu's exit transition (--duration-fast).
  const menuPresence = useAnimatedPresence(menuOpen, 150);

  useEffect(() => {
    if (!menuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const total = items.length;
  const { done, failed, processing } = summarizeQueue(items);
  const summaryName = preview
    ? fileNameFromPath(preview.inputPath)
    : t("queueDrawer.noSelection");

  const pill =
    failed > 0
      ? t("queueDrawer.pillFailed", { done, total, failed })
      : running
        ? t("queueDrawer.pillRunning", { done, total })
        : t("queueDrawer.pillPending", { done, total });

  function menuItem(label: string, action: () => void, disabled = false) {
    return (
      <button
        type="button"
        role="menuitem"
        disabled={disabled}
        onClick={() => {
          setMenuOpen(false);
          action();
        }}
      >
        {label}
      </button>
    );
  }

  function rowAction(action: keyof typeof ROW_ACTIONS, item: QueueItem) {
    const { icon, title, aria } = ROW_ACTIONS[action];
    const name = fileNameFromPath(
      action === "reveal" ? item.outputPath : item.inputPath,
    );
    return (
      <button
        type="button"
        className={`queue-row-${action} btn-ghost`}
        title={t(title)}
        aria-label={t(aria, { name })}
        disabled={action === "retry" && running}
        tabIndex={drawerOpen ? 0 : -1}
        onClick={() => {
          if (action === "reveal") void revealPath(item.outputPath);
          else if (action === "retry") queue.resetToPending(item.id);
          else queue.remove(item.id);
        }}
      >
        <InlineSvg svg={icon} className="queue-row-icon" aria-hidden />
      </button>
    );
  }

  const overflowMenu = (
    <div className="queue-overflow" ref={menuRef}>
      <button
        type="button"
        className="btn-icon queue-overflow-btn"
        aria-label={t("queueDrawer.actionsAria")}
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        onClick={(e) => {
          e.stopPropagation();
          setMenuOpen((v) => !v);
        }}
      >
        <span aria-hidden>⋯</span>
      </button>
      {menuPresence.rendered && (
        <div
          className={`queue-menu${menuPresence.open ? " is-open" : ""}`}
          role="menu"
          inert={!menuOpen}
        >
          {menuItem(t("queueDrawer.clearCompleted"), () =>
            clearByStatus("done"),
          )}
          {menuItem(t("queueDrawer.clearFailed"), () =>
            clearByStatus("failed"),
          )}
          {menuItem(
            t("queueDrawer.clearPending"),
            () => clearByStatus("pending"),
            running,
          )}
          {failed > 0 &&
            menuItem(
              t("queueDrawer.retryFailed"),
              queue.retryAllFailed,
              running,
            )}
          {menuItem(t("queueDrawer.clearAll"), clearQueue)}
          {source?.kind === "folder" &&
            menuItem(t("queueDrawer.openOutputs"), () =>
              revealPath(source.outputDir),
            )}
        </div>
      )}
    </div>
  );

  return (
    <div className={`queue-drawer${drawerOpen ? " is-open" : ""}`}>
      <div className="queue-drawer-bar">
        <button
          type="button"
          className="queue-drawer-toggle"
          aria-expanded={drawerOpen}
          title={
            drawerOpen ? t("queueDrawer.collapse") : t("queueDrawer.expand")
          }
          onClick={queue.toggleDrawer}
        >
          <span className="queue-drawer-chev" aria-hidden>
            ▾
          </span>
          <span className="queue-drawer-summary">
            <span className="queue-drawer-title-row">
              <span className="queue-drawer-title">
                {t("queueDrawer.queue")}
              </span>
              <span
                className={`queue-drawer-pill${failed > 0 ? " is-error" : ""}${running ? " is-live" : ""}`}
              >
                {pill}
              </span>
            </span>
            <span className="queue-drawer-sub">
              {processing
                ? t("queueDrawer.processingSub", {
                    name: fileNameFromPath(processing.inputPath),
                    progress: processing.progress,
                  })
                : summaryName}
            </span>
          </span>
        </button>
        {overflowMenu}
      </div>

      {/* Always mounted so open/close can animate (grid 0fr → 1fr). */}
      <div
        className="queue-drawer-panel"
        aria-hidden={!drawerOpen}
        inert={!drawerOpen}
      >
        <div className="queue-drawer-body">
          <div className="queue-list-header">
            <span className="queue-list-count">
              {failed > 0
                ? t("queueDrawer.imagesCountWithFailed", {
                    count: total,
                    failed,
                  })
                : t("queueDrawer.imagesCount", { count: total })}
            </span>
          </div>
          <ul className="queue-list" aria-label={t("queueDrawer.itemsAria")}>
            {items.map((item) => {
              const selectedRow = item.id === selectedId;
              const name = fileNameFromPath(item.inputPath);
              return (
                <li key={item.id}>
                  <div
                    className={`queue-row${selectedRow ? " is-selected" : ""}${item.status === "failed" ? " is-failed" : ""}`}
                  >
                    <button
                      type="button"
                      className="queue-row-main"
                      onClick={() => queue.select(item.id)}
                      title={rowTitle(item)}
                      tabIndex={drawerOpen ? 0 : -1}
                    >
                      <span
                        className={`queue-status ${item.status}`}
                        aria-hidden
                      >
                        <StatusMark item={item} />
                      </span>
                      <span className="queue-name">{name}</span>
                    </button>
                    {item.status === "failed" && rowAction("retry", item)}
                    {item.status === "done" &&
                      item.outputPath &&
                      rowAction("reveal", item)}
                    {item.status !== "processing" && rowAction("remove", item)}
                  </div>
                  {item.status === "processing" && (
                    <div className="queue-progress" aria-hidden>
                      <i style={{ width: `${item.progress}%` }} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}
