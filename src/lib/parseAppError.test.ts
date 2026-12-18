import { describe, expect, it } from "vitest";
import { parseAppError, parseInferenceError } from "./parseAppError";

describe("parseAppError", () => {
  it("accepts structured objects", () => {
    expect(
      parseAppError({ code: "network", message: "request failed" }),
    ).toEqual({ code: "network", message: "request failed" });
  });

  it("accepts nested error objects", () => {
    expect(
      parseAppError({
        error: { code: "disk_full", message: "ENOSPC" },
      }),
    ).toEqual({ code: "disk_full", message: "ENOSPC" });
  });

  it("parses JSON Error messages", () => {
    expect(
      parseAppError(
        new Error(JSON.stringify({ code: "oom", message: "CUDA OOM" })),
      ),
    ).toEqual({ code: "oom", message: "CUDA OOM" });
  });

  it("classifies legacy cancelled strings", () => {
    expect(parseAppError("cancelled")).toEqual({
      code: "cancelled",
      message: "cancelled",
    });
    expect(parseAppError(new Error("cancelled"))).toEqual({
      code: "cancelled",
      message: "cancelled",
    });
  });

  it("classifies legacy busy / corrupt / oom strings", () => {
    expect(parseAppError("already processing").code).toBe("busy");
    expect(parseAppError("download already in progress").code).toBe(
      "download_busy",
    );
    expect(parseAppError("SHA-256 mismatch for x").code).toBe("model_corrupt");
    expect(parseAppError("CUDA out of memory").code).toBe("oom");
  });

  it("falls back to unknown", () => {
    expect(parseAppError(null)).toEqual({
      code: "unknown",
      message: "unknown error",
    });
    expect(parseAppError("weird boom")).toEqual({
      code: "unknown",
      message: "weird boom",
    });
  });
});

describe("parseInferenceError", () => {
  it("recognizes both the native code and legacy cancellation message", () => {
    expect(
      parseInferenceError({ code: "cancelled", message: "stopped" }).code,
    ).toBe("cancelled");
    expect(
      parseInferenceError({ code: "unknown", message: "cancelled" }).code,
    ).toBe("cancelled");
    expect(parseInferenceError({ code: "network", message: "x" }).code).toBe(
      "network",
    );
  });
});
