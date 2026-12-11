import { beforeEach, describe, expect, it } from "vitest";
import i18n from "../i18n";
import {
  formatError,
  formatFallbackNotice,
  formatUnavailableEp,
  sanitizeTechnicalMessage,
} from "./errorCopy";

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

describe("formatError", () => {
  it("maps known codes to titles", () => {
    expect(formatError("network", "request failed: timeout").title).toBe(
      "Network error",
    );
    expect(formatError("model_corrupt", "SHA-256 mismatch").body).toMatch(
      /download/i,
    );
    expect(formatError("oom", "CUDA out of memory").title).toBe(
      "Out of memory",
    );
  });

  it("falls back to sanitized technical message", () => {
    expect(formatError("custom_code", "model error: weird boom").title).toBe(
      "weird boom",
    );
  });

  it("keeps unknown title and attaches sanitized body", () => {
    const copy = formatError("unknown", "permission denied");
    expect(copy.title).toBe("Something went wrong");
    expect(copy.body).toBe("permission denied");
  });

  it("handles cancelled without treating as failure chrome", () => {
    expect(formatError("cancelled", "cancelled").title).toBe("Cancelled");
  });
});

describe("sanitizeTechnicalMessage", () => {
  it("strips known prefixes", () => {
    expect(sanitizeTechnicalMessage("inference error: boom")).toBe("boom");
    expect(sanitizeTechnicalMessage("  image io error: bad  ")).toBe("bad");
  });
});

describe("formatFallbackNotice", () => {
  it("mentions CPU finish and Settings EP", () => {
    const copy = formatFallbackNotice("directml", "cpu");
    expect(copy.title).toMatch(/CPU/i);
    expect(copy.body).toMatch(/Settings/i);
    expect(copy.body).toMatch(/DirectML/i);
  });

  it("explains out-of-memory fallbacks", () => {
    expect(formatFallbackNotice("cuda", "cpu", "oom").body).toMatch(
      /out of memory/i,
    );
  });

  it("says the GPU provider isn't working when it is unavailable", () => {
    const copy = formatFallbackNotice("cuda", "cpu", "unavailable");
    expect(copy.title).toMatch(/CPU/i);
    expect(copy.body).toMatch(/CUDA isn't working/);
    expect(copy.body).not.toMatch(/out of memory/i);
  });

  it("points to Model size when the GPU returned an invalid mask", () => {
    const copy = formatFallbackNotice("directml", "cpu", "invalid-output");
    expect(copy.body).toMatch(/invalid mask/i);
    expect(copy.body).toMatch(/Model size/);
    expect(copy.body).not.toMatch(/out of memory/i);
  });
});

describe("formatUnavailableEp", () => {
  it("turns the failure kind into advice", () => {
    expect(formatUnavailableEp("cuda", "cuda_missing")).toBe(
      "CUDA isn't working: CUDA 13 libraries not found. Install the CUDA 13 runtime, then re-run the benchmark.",
    );
    expect(formatUnavailableEp("cuda", "cudnn_missing")).toMatch(/cuDNN 9/);
    expect(formatUnavailableEp("cuda", "driver_too_old")).toMatch(/R580/);
    expect(formatUnavailableEp("cuda", "driver_missing")).toMatch(
      /driver isn't installed/,
    );
  });

  it("falls back to generic advice for unknown kinds", () => {
    expect(formatUnavailableEp("directml", "something_new")).toBe(
      "DirectML isn't working: it failed to start. Hover for details.",
    );
  });
});
