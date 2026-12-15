import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { resolveBatchOverwrite, shouldProceedWithOverwrite } from "./overwrite";

describe("shouldProceedWithOverwrite", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it.each([
    { exists: false, confirm: false, proceed: true },
    { exists: true, confirm: true, proceed: true },
    { exists: true, confirm: false, proceed: false },
  ])(
    "exists=$exists, confirm=$confirm → proceed=$proceed",
    async ({ exists, confirm, proceed }) => {
      const path = "/tmp/out.png";
      const ask = vi.fn().mockResolvedValue(confirm);
      expect(
        await shouldProceedWithOverwrite(path, async () => exists, ask),
      ).toBe(proceed);
      if (exists)
        expect(ask).toHaveBeenCalledWith(
          i18n.t("overwrite.singleAsk", { path }),
        );
      else expect(ask).not.toHaveBeenCalled();
    },
  );
});

describe("resolveBatchOverwrite", () => {
  it("does not ask when nothing exists", async () => {
    const choose = vi.fn();
    expect(
      await resolveBatchOverwrite(
        ["/a.png", "/b.png"],
        async () => false,
        choose,
      ),
    ).toBe("overwrite_all");
    expect(choose).not.toHaveBeenCalled();
  });

  it.each(["skip_existing", "cancel", "overwrite_all"] as const)(
    "asks once and honors %s",
    async (choice) => {
      const choose = vi.fn().mockResolvedValue(choice);
      const result = await resolveBatchOverwrite(
        ["/a.png", "/b.png"],
        async (path) => path === "/a.png",
        choose,
      );
      expect(result).toBe(choice);
      expect(choose).toHaveBeenCalledExactlyOnceWith({ count: 1 });
    },
  );
});
