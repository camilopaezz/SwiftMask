import { convertFileSrc } from "@tauri-apps/api/core";
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useReducedMotion } from "../lib/useAnimatedPresence";

export type PreviewCanvasProps = {
  inputPath: string | null;
  outputPath: string | null;
  /** When true, show comparison slider (typically status === "done"). */
  canCompare?: boolean;
  isDragging?: boolean;
};

/**
 * Serve local files via Tauri asset protocol (no scoped plugin-fs read).
 * Works for any user path once assetProtocol.scope allows it.
 */
function useLocalFileUrl(path: string | null): string | null {
  return useMemo(() => (path ? convertFileSrc(path) : null), [path]);
}

/**
 * Natural width/height ratio once the image at `url` has loaded (null while
 * pending). Keyed by URL, so switching images never sizes the new image with
 * the previous image's ratio (a stretched frame for a moment).
 */
function useImageAspectRatio(url: string | null): number | null {
  const [loaded, setLoaded] = useState<{ url: string; ratio: number } | null>(
    null,
  );

  useEffect(() => {
    if (!url) return;

    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        setLoaded({ url, ratio: img.naturalWidth / img.naturalHeight });
      }
    };
    img.src = url;

    return () => {
      cancelled = true;
      img.onload = null;
      img.src = "";
    };
  }, [url]);

  return loaded && loaded.url === url ? loaded.ratio : null;
}

/**
 * How a newly shown preview appears:
 * - `fade`: a different image — fade it in.
 * - `wipe`: the same image just got its result — sweep the compare handle
 *   across so the cut-out is revealed.
 * - `none`: the same image lost its result (re-run) — swap in place.
 */
type PreviewEnter = "fade" | "wipe" | "none";

/** Keep in sync with .compare-slider.is-intro transitions in App.css. */
const COMPARE_INTRO_MS = 700;

type CompareSliderProps = {
  inputUrl: string;
  outputUrl: string;
  aspectRatio: number;
  enter: PreviewEnter;
};

function CompareSlider({
  inputUrl,
  outputUrl,
  aspectRatio,
  enter,
}: CompareSliderProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const containerRef = useRef<HTMLDivElement>(null);
  const afterImgRef = useRef<HTMLImageElement>(null);
  // Wipe: start fully on "before" (identical to the plain preview that was
  // just showing), then sweep to the middle once the result has loaded.
  const [intro, setIntro] = useState<"waiting" | "running" | "done">(() =>
    enter === "wipe" && !reducedMotion ? "waiting" : "done",
  );
  const startPosition = intro === "waiting" ? 100 : 50;
  const [position, setPosition] = useState(startPosition);
  const draggingRef = useRef(false);
  const positionRef = useRef(startPosition);

  const setPositionBoth = useCallback((pct: number) => {
    const next = Math.max(0, Math.min(100, pct));
    positionRef.current = next;
    setPosition(next);
  }, []);

  const updateFromClientX = useCallback(
    (clientX: number) => {
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      setPositionBoth(((clientX - rect.left) / rect.width) * 100);
    },
    [setPositionBoth],
  );

  const startIntro = useCallback(() => {
    setIntro((phase) => (phase === "waiting" ? "running" : phase));
  }, []);

  // Begin the sweep once the result image is decoded, so it never wipes in
  // an empty checkerboard. Covers images that were cached before onLoad.
  useEffect(() => {
    if (intro !== "waiting") return;
    const img = afterImgRef.current;
    if (img?.complete && img.naturalWidth > 0) startIntro();
  }, [intro, startIntro]);

  useEffect(() => {
    if (intro !== "running") return;
    // `is-intro` is on the slider now, so this move is eased.
    positionRef.current = 50;
    setPosition(50);
    // Drop the easing once the sweep has finished (plus a frame).
    const timer = window.setTimeout(
      () => setIntro("done"),
      COMPARE_INTRO_MS + 50,
    );
    return () => window.clearTimeout(timer);
  }, [intro]);

  // Any user input ends the intro so dragging is never eased. If the sweep
  // has not started yet, snap to the resting middle first, so arrow keys
  // step from there rather than from the fully-"before" edge.
  const cancelIntro = useCallback(() => {
    if (intro === "waiting") setPositionBoth(50);
    setIntro("done");
  }, [intro, setPositionBoth]);

  useEffect(() => {
    const endDrag = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      document.body.classList.remove("is-slider-dragging");
    };
    const onMove = (e: PointerEvent) => {
      if (!draggingRef.current) return;
      e.preventDefault();
      updateFromClientX(e.clientX);
    };
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", endDrag);
      window.removeEventListener("pointercancel", endDrag);
      document.body.classList.remove("is-slider-dragging");
    };
  }, [updateFromClientX]);

  const onPointerDown = (e: ReactPointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    cancelIntro();
    draggingRef.current = true;
    document.body.classList.add("is-slider-dragging");
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Some environments reject capture; window listeners still work.
    }
    updateFromClientX(e.clientX);
  };

  const beforeClip = `inset(0 ${100 - position}% 0 0)`;

  return (
    <div
      ref={containerRef}
      className={`compare-slider${enter === "fade" ? " preview-enter-fade" : ""}${
        intro === "running" ? " is-intro" : ""
      }`}
      style={{ ["--img-ar" as string]: String(aspectRatio) }}
      onPointerDown={onPointerDown}
      role="slider"
      aria-label={t("preview.compareAria")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(position)}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        cancelIntro();
        if (e.key === "ArrowLeft") setPositionBoth(positionRef.current - 2);
        if (e.key === "ArrowRight") setPositionBoth(positionRef.current + 2);
      }}
    >
      <img
        ref={afterImgRef}
        className="compare-img compare-img-after"
        src={outputUrl}
        onLoad={startIntro}
        onError={cancelIntro}
        alt=""
        draggable={false}
        decoding="async"
      />
      <img
        className="compare-img compare-img-before"
        src={inputUrl}
        alt=""
        draggable={false}
        decoding="async"
        style={{ clipPath: beforeClip }}
      />
      <div
        className="compare-handle"
        style={{ left: `${position}%` }}
        aria-hidden
      >
        <span className="compare-handle-knob" />
      </div>
      <div className="compare-labels" aria-hidden>
        <span>{t("preview.before")}</span>
        <span>{t("preview.after")}</span>
      </div>
    </div>
  );
}

export function PreviewCanvas({
  inputPath,
  outputPath,
  canCompare = false,
  isDragging = false,
}: PreviewCanvasProps) {
  const { t } = useTranslation();
  const inputUrl = useLocalFileUrl(inputPath);
  const outputUrl = useLocalFileUrl(canCompare ? outputPath : null);
  const showCompare = Boolean(
    canCompare && inputPath && outputPath && inputUrl && outputUrl,
  );

  const inputAr = useImageAspectRatio(inputUrl);
  const outputAr = useImageAspectRatio(showCompare ? outputUrl : null);
  const aspectRatio = (showCompare ? outputAr : null) ?? inputAr;

  // Decide how the preview should appear when what it shows changes
  // (state set during render: React re-renders before committing).
  const [shown, setShown] = useState<{
    inputUrl: string | null;
    compare: boolean;
    enter: PreviewEnter;
  }>({ inputUrl, compare: showCompare, enter: "fade" });
  if (shown.inputUrl !== inputUrl || shown.compare !== showCompare) {
    setShown({
      inputUrl,
      compare: showCompare,
      enter:
        shown.inputUrl !== inputUrl ? "fade" : showCompare ? "wipe" : "none",
    });
  }
  const enterClass = shown.enter === "fade" ? " preview-enter-fade" : "";

  if (!inputPath) {
    return (
      <div className={`preview-canvas${isDragging ? " is-dragging" : ""}`}>
        <div className="preview-empty">
          <p className="preview-empty-title">
            {isDragging ? t("preview.dropNow") : t("preview.dropToStart")}
          </p>
          <p className="preview-empty-formats">{t("preview.formats")}</p>
          <p className="preview-empty-hint">{t("preview.hint")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className={`preview-canvas${isDragging ? " is-dragging" : ""}`}>
      <div className="preview-stage">
        {showCompare && aspectRatio != null && inputUrl && outputUrl ? (
          <CompareSlider
            key={`compare:${inputUrl}:${outputUrl}`}
            inputUrl={inputUrl}
            outputUrl={outputUrl}
            aspectRatio={aspectRatio}
            enter={shown.enter}
          />
        ) : inputUrl && aspectRatio != null ? (
          <div
            key={`frame:${inputUrl}`}
            className={`preview-image-frame${enterClass}`}
            style={{ ["--img-ar" as string]: String(aspectRatio) }}
          >
            <img
              src={inputUrl}
              alt={t("preview.inputAlt")}
              draggable={false}
              decoding="async"
            />
          </div>
        ) : inputUrl ? (
          <div
            key={`fallback:${inputUrl}`}
            className={`preview-image-frame preview-image-frame-fallback${enterClass}`}
          >
            <img
              src={inputUrl}
              alt={t("preview.inputAlt")}
              draggable={false}
              decoding="async"
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
