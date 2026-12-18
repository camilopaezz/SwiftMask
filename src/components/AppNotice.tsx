import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { usePresentValue } from "../lib/useAnimatedPresence";
import { type NoticeSeverity, useUiStore } from "../stores/uiStore";
import { Collapse } from "./Collapse";

const AUTO_DISMISS_MS: Record<NoticeSeverity, number | null> = {
  info: 5000,
  warning: 8000,
  error: null,
};

/**
 * Single-slot banner under the title bar. Newest notice replaces; dismiss via X.
 * Info/warning auto-dismiss (paused while hovered); errors stick until dismissed.
 */
export function AppNotice() {
  const { t } = useTranslation();
  const notice = useUiStore((s) => s.notice);
  const dismissNotice = useUiStore((s) => s.dismissNotice);
  const presence = usePresentValue(notice);
  const [hovered, setHovered] = useState(false);
  const remaining = useRef<number | null>(null);

  // Replacement gets a full countdown but keeps the banner’s hover state.
  useEffect(() => {
    remaining.current = notice && AUTO_DISMISS_MS[notice.severity];
    if (!notice) setHovered(false);
  }, [notice]);

  useEffect(() => {
    if (!notice || hovered || remaining.current === null) return;
    const deadline = Date.now() + remaining.current;
    const timer = setTimeout(dismissNotice, remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(0, deadline - Date.now());
    };
  }, [notice, hovered, dismissNotice]);

  const shown = presence.value;
  if (!presence.rendered || !shown) return null;

  // Only the live notice is announced and testable; the closing copy is not.
  const live = notice !== null;
  const role = shown.severity === "error" ? "alert" : "status";

  return (
    <Collapse
      open={presence.open && live}
      hidden={!live}
      className="app-notice-collapse"
    >
      <div
        className={`app-notice is-${shown.severity}`}
        role={live ? role : undefined}
        data-testid={live ? "app-notice" : undefined}
        data-severity={live ? shown.severity : undefined}
        onMouseEnter={() => setHovered(live)}
        onMouseLeave={() => setHovered(false)}
      >
        {/* Keyed so a replacing notice fades its text in. */}
        <div className="app-notice-body" key={shown.id}>
          <div className="app-notice-title">{shown.title}</div>
          {shown.body ? (
            <div className="app-notice-text">{shown.body}</div>
          ) : null}
        </div>
        <button
          type="button"
          className="app-notice-dismiss"
          aria-label={t("notice.dismiss")}
          onClick={dismissNotice}
        >
          ✕
        </button>
      </div>
    </Collapse>
  );
}
