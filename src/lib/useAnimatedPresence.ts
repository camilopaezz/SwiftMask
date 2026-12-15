import { useEffect, useRef, useState, useSyncExternalStore } from "react";

const ANIMATION_DURATION_MS = 220;

const motionQuery = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");

function subscribeMotion(onChange: () => void) {
  motionQuery?.addEventListener("change", onChange);
  return () => motionQuery?.removeEventListener("change", onChange);
}

export function useReducedMotion() {
  return useSyncExternalStore(
    subscribeMotion,
    () => motionQuery?.matches ?? false,
    () => false,
  );
}

type AnimatedPresence = {
  /** Keep the element mounted while exit animations play. */
  rendered: boolean;
  /** Drives enter/exit CSS classes (`is-open`). */
  open: boolean;
};

/**
 * Mount immediately on show; delay unmount until exit transitions finish.
 * Sets `open` on the next frame so enter keyframes/transitions can run.
 * Something already visible on first render starts open, with no enter
 * animation.
 *
 * Exit always schedules an unmount timer when `visible` is false — do not gate
 * that timer on impure setState updater side effects (React may defer updaters,
 * which left the download modal stuck on "Verifying" after success).
 */
export function useAnimatedPresence(
  visible: boolean,
  duration = ANIMATION_DURATION_MS,
): AnimatedPresence {
  const motionDuration = useReducedMotion() ? 0 : duration;
  const [state, setState] = useState<AnimatedPresence>(() => ({
    rendered: visible,
    open: visible,
  }));

  useEffect(() => {
    if (visible) {
      // Already open (visible on first render): keep it, or it would collapse
      // for a frame and replay the enter animation.
      setState((prev) => (prev.open ? prev : { rendered: true, open: false }));
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          setState({ rendered: true, open: true });
        });
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }

    // Begin exit: drop `open` so CSS can fade out, then unmount after duration.
    setState((prev) =>
      prev.rendered || prev.open ? { rendered: true, open: false } : prev,
    );

    const timer = window.setTimeout(() => {
      setState({ rendered: false, open: false });
    }, motionDuration);
    return () => window.clearTimeout(timer);
  }, [visible, motionDuration]);

  return state;
}

type PresentValue<T> = AnimatedPresence & {
  /** The live value, or the last one while the exit animation plays. */
  value: T | null;
};

/**
 * `useAnimatedPresence` for content derived from a value: visible while the
 * value is set, and keeps returning the last value during the exit animation
 * so the content does not empty out before it has faded or collapsed.
 */
export function usePresentValue<T>(
  value: T | null | undefined | false,
  duration?: number,
): PresentValue<T> {
  const visible = value !== null && value !== undefined && value !== false;
  const presence = useAnimatedPresence(visible, duration);
  const lastRef = useRef<T | null>(null);
  if (visible) lastRef.current = value;
  return { ...presence, value: lastRef.current };
}
