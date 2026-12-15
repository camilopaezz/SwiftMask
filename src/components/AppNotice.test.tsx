import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { uiStore } from "../stores/uiStore";
import { AppNotice } from "./AppNotice";

// React 19: act() is a no-op unless the test env opts in.
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function mount(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<AppNotice />);
  });
  return { container, root };
}

describe("AppNotice auto-dismiss", () => {
  let mounted: { container: HTMLDivElement; root: Root } | null = null;

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.useFakeTimers();
    uiStore.getState().dismissNotice();
  });

  afterEach(() => {
    if (mounted) {
      act(() => {
        mounted!.root.unmount();
      });
      mounted.container.remove();
      mounted = null;
    }
    vi.useRealTimers();
    uiStore.getState().dismissNotice();
  });

  function notice() {
    return mounted?.container.querySelector<HTMLElement>(
      '[data-testid="app-notice"]',
    );
  }

  function advance(ms: number) {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  }

  function expectDismissalAfter(ms: number) {
    advance(ms - 1);
    expect(notice()).toBeTruthy();
    advance(1);
    expect(notice()).toBeNull();
  }

  // React synthesizes mouse enter/leave from bubbling over/out events.
  function hover(el: HTMLElement, type: "mouseover" | "mouseout") {
    act(() => {
      el.dispatchEvent(
        new MouseEvent(type, { bubbles: true, relatedTarget: document.body }),
      );
    });
  }

  it.each([
    {
      severity: "info",
      ms: 5000,
      title: "Finished: 1 succeeded, 0 failed",
      code: "queue_finished",
    },
    { severity: "warning", ms: 8000, title: "Finished: 1 succeeded, 1 failed" },
  ] as const)("auto-dismisses $severity after $ms ms", ({ ms, ...message }) => {
    uiStore.getState().showNotice(message);
    mounted = mount();
    expect(notice()).toBeTruthy();
    expectDismissalAfter(ms);
  });

  it("keeps errors until dismissed", () => {
    uiStore.getState().showNotice({
      severity: "error",
      title: "Something broke",
    });
    mounted = mount();

    advance(60_000);
    expect(notice()).toBeTruthy();

    const btn = mounted.container.querySelector(
      `button[aria-label="${i18n.t("notice.dismiss")}"]`,
    ) as HTMLButtonElement;
    act(() => {
      btn.click();
    });
    expect(notice()).toBeNull();
  });

  it("pauses auto-dismiss while hovered", () => {
    uiStore.getState().showNotice({
      severity: "info",
      title: "hi",
    });
    mounted = mount();
    const el = notice()!;

    advance(3000);
    hover(el, "mouseover");

    advance(10_000);
    expect(notice()).toBeTruthy();

    hover(el, "mouseout");
    expectDismissalAfter(2000);
  });

  function replaceNotice(title: string, severity: "info" | "error" = "info") {
    act(() => {
      uiStore.getState().showNotice({ id: title, severity, title });
    });
    expect(mounted?.container.textContent).toContain(title);
  }

  it("resets timer when a new notice replaces the old one", () => {
    mounted = mount();
    replaceNotice("first");
    advance(4000);
    replaceNotice("second");
    advance(4000);
    expect(notice()).toBeTruthy();
    expectDismissalAfter(1000);
  });

  it("keeps pause when a notice is replaced while hovered", () => {
    mounted = mount();
    replaceNotice("first");
    const el = notice()!;
    hover(el, "mouseover");
    replaceNotice("second");
    advance(10_000);
    expect(notice()).toBeTruthy();
    hover(el, "mouseout");
    expectDismissalAfter(5000);
  });

  it("resumes auto-dismiss after leaving a sticky replacement", () => {
    mounted = mount();
    replaceNotice("first");
    hover(notice()!, "mouseover");
    replaceNotice("sticky", "error");
    hover(notice()!, "mouseout");
    replaceNotice("third");
    expectDismissalAfter(5000);
  });
});
