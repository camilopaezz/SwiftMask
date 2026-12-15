import { expect, test } from "@playwright/test";
import {
  boot,
  bootAndLoadFixture,
  DEFAULT_CONFIG,
  E2E_FIXTURE_PATH,
  expectCommand,
  injectDrop,
  installMock,
  jobMatching,
} from "./helpers";

test.describe("SwiftMask", () => {
  test.beforeEach(async ({ page }) => {
    await installMock(page);
  });

  test("undownloaded High blocks Process; after download output uses birefnet", async ({
    page,
  }) => {
    await boot(page);
    await injectDrop(page, [E2E_FIXTURE_PATH]);

    const processBtn = page.getByRole("button", { name: /process/i });
    await expect(processBtn).toBeEnabled();

    await page.evaluate(() => {
      const state = window.__SWIFTMASK_MOCK__;
      if (!state) throw new Error("mock missing");
      state.downloadDelayMs = 800;
    });

    await page.locator('[data-mode="birefnet-general-lite"]').click();

    await expect(
      page.getByRole("heading", { name: "Downloading High" }),
    ).toBeVisible();
    await expect(processBtn).toBeDisabled();

    await expect(processBtn).toBeEnabled({ timeout: 10_000 });
    await processBtn.click();

    await expectCommand(
      page,
      "remove_image_background",
      jobMatching({
        modelId: "birefnet-general-lite",
        outputPath: expect.stringContaining("-nobg-birefnet-general-lite"),
      }),
    );
  });

  test("a delayed download completion cannot select a cancelled model", async ({
    page,
  }) => {
    await page.clock.install();
    await boot(page);
    await page.evaluate(() => {
      window.__SWIFTMASK_MOCK__!.downloadDelayMs = 60_000;
    });
    const selected = page.locator(".mode-seg input:checked");
    const initial = await selected.inputValue();
    await page.locator('[data-mode="birefnet-general-lite"]').click();
    await expectCommand(page, "download_model");
    await page.locator(".download-modal-card button").click();
    await expect(page.locator(".download-modal-card")).toHaveCount(0);
    await page.clock.fastForward(60_000);
    await expect(selected).toHaveValue(initial);
  });

  test("compare slider mounts after done and ArrowRight moves value", async ({
    page,
  }) => {
    await bootAndLoadFixture(page);
    await page.getByRole("button", { name: /process/i }).click();

    await expect(page.locator(".queue-status.done")).toBeVisible({
      timeout: 10_000,
    });

    const previewImg = page.locator(".app-preview img").first();
    await expect(previewImg).toBeVisible();
    await expect
      .poll(async () => {
        return previewImg.evaluate(
          (el) => (el as HTMLImageElement).naturalWidth,
        );
      })
      .toBeGreaterThan(0);

    const slider = page.getByRole("slider", {
      name: "Before and after comparison",
    });
    await expect(slider).toBeVisible();

    const before = Number(await slider.getAttribute("aria-valuenow"));
    await slider.press("ArrowRight");
    await expect
      .poll(async () => Number(await slider.getAttribute("aria-valuenow")))
      .toBeGreaterThan(before);
  });

  test("Settings explains a GPU provider that failed its check", async ({
    page,
  }) => {
    await installMock(page, {
      config: {
        ...DEFAULT_CONFIG,
        config: { ...DEFAULT_CONFIG.config, execution_provider: "cuda" },
        gpuInfo: {
          ...DEFAULT_CONFIG.gpuInfo,
          available_eps: ["cpu"],
          unavailable_eps: [
            {
              ep: "cuda",
              kind: "cuda_missing",
              detail: "libcublasLt.so.13: cannot open shared object file",
            },
          ],
        },
      },
    });
    await boot(page);

    // Saved provider is CUDA, but it failed its check: the title bar says CPU.
    const chip = page.locator(".ep-chip");
    await expect(chip).toHaveText("CPU");
    await expect(chip).toHaveAttribute("title", /CUDA isn't working/);

    await page.getByRole("button", { name: "Settings" }).click();

    const line = page.getByText(/CUDA isn't working: CUDA 13 libraries/);
    await expect(line).toBeVisible();
    await expect(line).toHaveAttribute("title", /libcublasLt\.so\.13/);
    await expect(page.getByRole("button", { name: "CUDA" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "CPU" })).toBeVisible();
  });

  test("Settings: theme, EP, output dir, benchmark", async ({ page }) => {
    await boot(page);

    const settingsBtn = page.getByRole("button", { name: "Settings" });
    await settingsBtn.click();

    const shell = page.getByRole("dialog");
    await expect(shell).toBeVisible();

    await page.getByRole("button", { name: "Dark" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect
      .poll(async () =>
        page.evaluate(() => localStorage.getItem("swiftmask:theme")),
      )
      .toBe("dark");

    const cudaChip = page.getByRole("button", { name: "CUDA" });
    await expect(cudaChip).toBeVisible();
    await cudaChip.click();
    await expectCommand(page, "set_ep", { ep: "cuda" });
    await expect(cudaChip).toHaveAttribute("aria-pressed", "true");

    await page.evaluate(() => {
      const state = window.__SWIFTMASK_MOCK__;
      if (!state) throw new Error("mock missing");
      state.pickOutputDirResult = "/swiftmask/e2e/out2";
    });
    await page
      .getByRole("button", {
        name: /change output directory|choose output directory/i,
      })
      .click();
    await expect(page.locator(".settings-path-value")).toContainText(
      "/swiftmask/e2e/out2",
    );

    await page.getByRole("button", { name: "Reset" }).click();
    await expectCommand(page, "clear_output_dir");
    await expect(page.locator(".settings-path-value")).toContainText(
      "Same as input",
    );

    await page.getByRole("button", { name: "Benchmark" }).click();
    await expectCommand(page, "run_benchmark");

    await page.keyboard.press("Escape");
    await expect(shell).toHaveCount(0);
    await expect(settingsBtn).toBeFocused();
  });
});
