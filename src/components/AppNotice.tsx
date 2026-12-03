import { useEffect, useRef } from "react";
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
  const hoveredRef = useRef(false);
  const remainingRef = useRef(0);
  const deadlineRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Keeps the last notice on screen while the banner collapses away.
  const presence = usePresentValue(notice);

  useEffect(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (!notice) {
      hoveredRef.current = false;
      return;
    }

    const duration = AUTO_DISMISS_MS[notice.severity];
    if (duration === null) return;

    // Full countdown for the new notice. If the pointer is still over the
    // banner (DOM node reused on replace → no mouseenter), keep paused.
    remainingRef.current = duration;
    deadlineRef.current = Date.now() + duration;

    if (hoveredRef.current) {
      return;
    }

    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      dismissNotice();
    }, remainingRef.current);

    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [notice, dismissNotice]);

  const shown = presence.value;
  if (!presence.rendered || !shown) return null;

  // Only the live notice is announced and testable; the closing copy is not.
  const live = notice !== null;
  const role = shown.severity === "error" ? "alert" : "status";
  const canAutoDismiss = live && AUTO_DISMISS_MS[shown.severity] !== null;

  const onMouseEnter = () => {
    if (!canAutoDismiss) return;
    hoveredRef.current = true;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
      remainingRef.current = Math.max(0, deadlineRef.current - Date.now());
    }
  };

  const onMouseLeave = () => {
    if (!canAutoDismiss) return;
    hoveredRef.current = false;
    if (remainingRef.current <= 0) {
      dismissNotice();
      return;
    }
    deadlineRef.current = Date.now() + remainingRef.current;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      dismissNotice();
    }, remainingRef.current);
  };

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
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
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
          onClick={() => dismissNotice()}
        >
          ✕
        </button>
      </div>
    </Collapse>
  );
}
