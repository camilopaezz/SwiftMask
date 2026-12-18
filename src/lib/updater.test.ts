import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyDownloadEvent,
  checkForUpdate,
  classifyUpdaterError,
  installUpdateAndRelaunch,
} from "./updater";

const checkMock = vi.fn();
const relaunchMock = vi.fn();
const isTauriMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => isTauriMock(),
}));

vi.mock("@tauri-apps/plugin-updater", () => ({
  check: (...args: unknown[]) => checkMock(...args),
}));

vi.mock("@tauri-apps/plugin-process", () => ({
  relaunch: (...args: unknown[]) => relaunchMock(...args),
}));

describe("applyDownloadEvent", () => {
  it("tracks started, progress, and finished", () => {
    const started = applyDownloadEvent(
      { downloaded: 0 },
      { event: "Started", data: { contentLength: 200 } },
    );
    expect(started.phase).toBe("started");
    expect(started.percent).toBe(0);

    const mid = applyDownloadEvent(started, {
      event: "Progress",
      data: { chunkLength: 50 },
    });
    expect(mid.downloaded).toBe(50);
    expect(mid.percent).toBe(25);

    const more = applyDownloadEvent(mid, {
      event: "Progress",
      data: { chunkLength: 150 },
    });
    expect(more.percent).toBe(100);

    const done = applyDownloadEvent(more, { event: "Finished" });
    expect(done.phase).toBe("finished");
    expect(done.percent).toBe(100);
  });

  it("omits percent when content length is unknown", () => {
    const started = applyDownloadEvent(
      { downloaded: 0 },
      { event: "Started", data: {} },
    );
    expect(started.percent).toBeUndefined();
    const mid = applyDownloadEvent(started, {
      event: "Progress",
      data: { chunkLength: 10 },
    });
    expect(mid.percent).toBeUndefined();
  });
});

describe("checkForUpdate", () => {
  beforeEach(() => {
    checkMock.mockReset();
    isTauriMock.mockReset();
  });

  it("returns unavailable outside Tauri", async () => {
    isTauriMock.mockReturnValue(false);
    await expect(checkForUpdate()).resolves.toEqual({ status: "unavailable" });
    expect(checkMock).not.toHaveBeenCalled();
  });

  it("returns up-to-date when check is null", async () => {
    isTauriMock.mockReturnValue(true);
    checkMock.mockResolvedValue(null);
    await expect(checkForUpdate()).resolves.toEqual({ status: "up-to-date" });
  });

  it("returns available with info", async () => {
    isTauriMock.mockReturnValue(true);
    const update = { version: "9.9.9" };
    checkMock.mockResolvedValue(update);
    const result = await checkForUpdate();
    expect(result.status).toBe("available");
    if (result.status === "available") {
      expect(result.update.version).toBe("9.9.9");
      expect(result.update).toBe(update);
    }
  });
});

describe("installUpdateAndRelaunch", () => {
  beforeEach(() => {
    relaunchMock.mockReset();
    relaunchMock.mockResolvedValue(undefined);
  });

  it("downloads then relaunches and reports progress", async () => {
    const downloadAndInstall = vi.fn(
      async (onEvent?: (event: unknown) => void) => {
        onEvent?.({ event: "Started", data: { contentLength: 100 } });
        onEvent?.({ event: "Progress", data: { chunkLength: 40 } });
        onEvent?.({ event: "Finished" });
      },
    );
    const update = { downloadAndInstall };
    const progress: number[] = [];
    await installUpdateAndRelaunch(update, (p) => {
      if (p.percent != null) progress.push(p.percent);
    });
    expect(downloadAndInstall).toHaveBeenCalledOnce();
    expect(relaunchMock).toHaveBeenCalledOnce();
    expect(progress).toEqual([0, 40, 100]);
  });

  it("does not throw when relaunch fails after a successful install", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    relaunchMock.mockRejectedValue(new Error("process exiting"));
    const downloadAndInstall = vi.fn().mockResolvedValue(undefined);
    const update = { downloadAndInstall };
    await expect(installUpdateAndRelaunch(update)).resolves.toBeUndefined();
    expect(downloadAndInstall).toHaveBeenCalledOnce();
    expect(relaunchMock).toHaveBeenCalledOnce();
    errSpy.mockRestore();
  });
});

describe("classifyUpdaterError", () => {
  it("uses the call-site phase for the code", () => {
    expect(classifyUpdaterError(new Error("network offline"), "check")).toEqual(
      {
        code: "update_check_failed",
        message: "network offline",
      },
    );
    expect(
      classifyUpdaterError("signature verification failed", "install"),
    ).toEqual({
      code: "update_install_failed",
      message: "signature verification failed",
    });
  });

  it("stringifies unknown throwables", () => {
    expect(classifyUpdaterError(42, "check").message).toBe(
      "unknown updater error",
    );
  });
});
