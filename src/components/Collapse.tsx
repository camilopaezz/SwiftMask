import type { ReactNode } from "react";

export type CollapseProps = {
  open: boolean;
  children?: ReactNode;
  className?: string;
  /**
   * Hide the content from assistive tech and input. Defaults to `!open`.
   * Live regions (`role="alert"`) pass their own liveness instead, so they
   * are not hidden during the frames before the enter animation starts.
   */
  hidden?: boolean;
};

/**
 * Animates height and opacity between 0 and the content's natural size with
 * grid rows (0fr ↔ 1fr), so both directions animate without measuring.
 * Pair with `usePresentValue` to keep content mounted while it closes.
 *
 * In a flex/grid parent with `gap`, set `--collapse-gap` on the parent to the
 * same value: the collapsed track then takes no gap either.
 */
export function Collapse({
  open,
  children,
  className,
  hidden = !open,
}: CollapseProps) {
  return (
    <div
      className={`collapse${open ? " is-open" : ""}${className ? ` ${className}` : ""}`}
      aria-hidden={hidden ? true : undefined}
      inert={hidden ? true : undefined}
    >
      <div className="collapse-clip">
        <div className="collapse-content">{children}</div>
      </div>
    </div>
  );
}
