import { getCurrentWindow } from "@tauri-apps/api/window";
import { type Ref, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import copyIcon from "../assets/icons/titlebar/copy.svg?raw";
import minusIcon from "../assets/icons/titlebar/minus.svg?raw";
// Vendored Lucide SVGs (ISC) — see src/assets/icons/titlebar/README.md
import settingsIcon from "../assets/icons/titlebar/settings.svg?raw";
import squareIcon from "../assets/icons/titlebar/square.svg?raw";
import xIcon from "../assets/icons/titlebar/x.svg?raw";
import { epLabel } from "../lib/epLabel";
import { formatUnavailableEp } from "../lib/errorCopy";
import type { UnavailableEp } from "../lib/tauri";
import {
  onWindowDragDoubleClick,
  onWindowDragMouseDown,
  withWindow,
} from "../lib/windowControls";
import { InlineSvg } from "./InlineSvg";

export type TitleBarProps = {
  ep: string | null;
  /** Set when the chosen GPU provider failed its check, so jobs run on CPU. */
  unavailable?: UnavailableEp | null;
  onOpenSettings: () => void;
  settingsButtonRef?: Ref<HTMLButtonElement>;
};

export function TitleBar({
  ep,
  unavailable,
  onOpenSettings,
  settingsButtonRef,
}: TitleBarProps) {
  const { t } = useTranslation();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const win = getCurrentWindow();
    const refresh = () =>
      win
        .isMaximized()
        .then(setMaximized)
        .catch(() => {});
    void refresh();
    const listener = win.onResized(refresh).catch(() => undefined);
    return () => {
      void listener.then((unlisten) => unlisten?.());
    };
  }, []);

  const label = epLabel(unavailable ? "cpu" : ep);

  return (
    <header
      className="titlebar"
      onMouseDown={onWindowDragMouseDown}
      onDoubleClick={(e) => onWindowDragDoubleClick(e, setMaximized)}
    >
      <div className="titlebar-left" data-tauri-drag-region>
        <span
          key={unavailable ? "fallback" : label}
          className={unavailable ? "ep-chip ep-chip-fallback" : "ep-chip"}
          title={
            unavailable
              ? formatUnavailableEp(unavailable.ep, unavailable.kind)
              : (ep ?? undefined)
          }
          data-tauri-drag-region
        >
          {label}
        </span>
      </div>

      <div className="titlebar-drag" data-tauri-drag-region aria-hidden />

      <div className="titlebar-right">
        <WindowButton
          ref={settingsButtonRef}
          label={t("titleBar.settings")}
          icon={settingsIcon}
          onClick={onOpenSettings}
          className="btn-icon"
        />
        <WindowButton
          label={t("titleBar.minimize")}
          onClick={() => void withWindow((win) => win.minimize())}
          icon={minusIcon}
        />
        <WindowButton
          label={maximized ? t("titleBar.restore") : t("titleBar.maximize")}
          onClick={() =>
            void withWindow(async (win) => {
              await win.toggleMaximize();
              setMaximized(await win.isMaximized());
            })
          }
          icon={maximized ? copyIcon : squareIcon}
        />
        <WindowButton
          label={t("titleBar.close")}
          className="btn-icon titlebar-winbtn titlebar-close"
          onClick={() => void withWindow((win) => win.close())}
          icon={xIcon}
        />
      </div>
    </header>
  );
}

function WindowButton({
  label,
  onClick,
  icon,
  ref,
  className = "btn-icon titlebar-winbtn",
}: {
  label: string;
  onClick: () => void;
  icon: string;
  ref?: Ref<HTMLButtonElement>;
  className?: string;
}) {
  return (
    <button
      type="button"
      ref={ref}
      className={className}
      aria-label={label}
      title={label}
      onClick={onClick}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <InlineSvg svg={icon} className="titlebar-icon-wrap" aria-hidden />
    </button>
  );
}
