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

type AnimatedPresence = { rendered: boolean; open: boolean };

/** Mount before entering, stay mounted during exit. Initial content starts open. */
export function useAnimatedPresence(
  visible: boolean,
  duration = ANIMATION_DURATION_MS,
): AnimatedPresence {
  const delay = useReducedMotion() ? 0 : duration;
  const [phase, setPhase] = useState<"hidden" | "mounted" | "open">(
    visible ? "open" : "hidden",
  );

  useEffect(() => {
    if (visible) {
      setPhase((previous) => (previous === "open" ? previous : "mounted"));
      // Paint the initial style before applying the transition target.
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => setPhase("open"));
      });
      return () => cancelAnimationFrame(frame);
    }

    setPhase((previous) => (previous === "hidden" ? previous : "mounted"));
    // Schedule outside the state updater, which React can defer or replay.
    const timer = window.setTimeout(() => setPhase("hidden"), delay);
    return () => window.clearTimeout(timer);
  }, [visible, delay]);

  return { rendered: phase !== "hidden", open: phase === "open" };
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
