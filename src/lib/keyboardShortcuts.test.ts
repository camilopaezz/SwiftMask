import { describe, expect, it } from "vitest";
import {
  matchShortcutKey,
  resolveShortcutAction,
  shortcutContextEnabled,
} from "./keyboardShortcuts";

const enabledCtx = {
  enabled: true,
  isProcessing: false,
  hasImage: true,
  isBusy: false,
};

describe("keyboardShortcuts", () => {
  it.each([
    [{ key: "o", ctrlKey: true }, "open"],
    [{ key: "O", ctrlKey: true, shiftKey: true }, "openFolder"],
    [{ key: "Enter", ctrlKey: true }, "process"],
    [{ key: "Escape" }, "cancel"],
    [{ key: "v", ctrlKey: true }, "paste"],
    [{ key: "v", metaKey: true }, "paste"],
    [{ key: "Enter" }, null],
    [{ key: "o" }, null],
    [{ key: "p", ctrlKey: true }, null],
    [{ key: "v", ctrlKey: true, shiftKey: true }, null],
    [{ key: "v", ctrlKey: true, altKey: true }, null],
  ] as const)("maps %j to %s", (init, action) => {
    expect(matchShortcutKey(new KeyboardEvent("keydown", init))).toBe(action);
  });

  describe("resolveShortcutAction", () => {
    it("blocks all shortcuts when disabled", () => {
      const ctx = { ...enabledCtx, enabled: false };
      expect(resolveShortcutAction("open", ctx)).toBeNull();
      expect(resolveShortcutAction("process", ctx)).toBeNull();
      expect(resolveShortcutAction("cancel", ctx)).toBeNull();
    });

    it("gates open and process on busy state", () => {
      expect(
        resolveShortcutAction("open", { ...enabledCtx, isBusy: true }),
      ).toBeNull();
      expect(
        resolveShortcutAction("process", { ...enabledCtx, isBusy: true }),
      ).toBeNull();
    });

    it("requires an image for process", () => {
      expect(
        resolveShortcutAction("process", { ...enabledCtx, hasImage: false }),
      ).toBeNull();
    });

    it("allows cancel only while processing", () => {
      expect(resolveShortcutAction("cancel", enabledCtx)).toBeNull();
      expect(
        resolveShortcutAction("cancel", { ...enabledCtx, isProcessing: true }),
      ).toBe("cancel");
    });
  });

  it("only enables shortcuts once ready and outside blockers and modals", () => {
    const enabled = {
      ready: true,
      firstRun: false,
      settingsOpen: false,
      modalBlocksShortcuts: false,
    };
    expect(shortcutContextEnabled(enabled)).toBe(true);
    for (const [flag, value] of Object.entries(enabled)) {
      expect(shortcutContextEnabled({ ...enabled, [flag]: !value }), flag).toBe(
        false,
      );
    }
  });
});
