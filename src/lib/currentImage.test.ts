import { listen } from "@tauri-apps/api/event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ImageItem, imageStore } from "../stores/imageStore";
import { settingsStore } from "../stores/settingsStore";
import { uiStore } from "../stores/uiStore";
import { deferred, seedProcessableSettings } from "../test/fixtures";
import {
  applyDone,
  applyError,
  applyFallback,
  applyProgress,
  cancelProcess,
  clearCurrent,
  initCurrentImageListeners,
  isProcessBusy,
  type StartProcessDeps,
  startProcess,
  syncOutputPath,
} from "./currentImage";
import { PREFERRED_DEFAULT_MODE } from "./models";

vi.mock("./desktopNotify", () => ({
  maybeDesktopNotifyQueueFinished: vi.fn().mockResolvedValue(undefined),
}));

import { maybeDesktopNotifyQueueFinished } from "./desktopNotify";

const desktopNotifyMock = vi.mocked(maybeDesktopNotifyQueueFinished);

const handlers: Record<string, (event: { payload: unknown }) => void> = {};

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    async (
      eventName: string,
      handler: (event: { payload: unknown }) => void,
    ) => {
      handlers[eventName] = handler;
      return () => {
        delete handlers[eventName];
      };
    },
  ),
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  ask: vi.fn(),
}));

function makeReadyItem(overrides: Partial<ImageItem> = {}): ImageItem {
  return {
    id: "img-1",
    inputPath: "/tmp/in.png",
    outputPath: `/tmp/in-nobg-${PREFERRED_DEFAULT_MODE}.png`,
    status: "ready",
    progress: 0,
    stage: null,
    error: null,
    ...overrides,
  };
}

function makeDeps(overrides: Partial<StartProcessDeps> = {}): StartProcessDeps {
  return {
    exists: vi.fn().mockResolvedValue(false),
    ask: vi.fn().mockResolvedValue(true),
    removeBackground: vi.fn().mockResolvedValue(undefined),
    getSettings: () => ({ mode: PREFERRED_DEFAULT_MODE, outputDir: null }),
    ...overrides,
  };
}

function setProcessing(id: string, progress = 0, stage: string | null = null) {
  imageStore
    .getState()
    .set(makeReadyItem({ id, status: "processing", progress, stage }));
}

function fallback(id: string, from_ep = "cuda") {
  return { id, reason: "oom", from_ep, to_ep: "cpu" };
}

function doneEvent(
  id: string,
  output_path = "/tmp/out.png",
  total_seconds = 0,
) {
  return { id, output_path, timings: { stages: [], total_seconds } };
}

function delayedOverwrite() {
  const { promise, resolve: resolveAsk } = deferred<boolean>();
  const ask = vi.fn(() => promise);
  const removeBackground = vi.fn().mockResolvedValue(undefined);
  const deps = makeDeps({
    exists: vi.fn().mockResolvedValue(true),
    ask,
    removeBackground,
  });

  return { deps, ask, removeBackground, resolveAsk };
}

describe("currentImage", () => {
  beforeEach(() => {
    imageStore.setState(imageStore.getInitialState());

    seedProcessableSettings();
    uiStore.getState().dismissNotice();
    desktopNotifyMock.mockClear();
    for (const key of Object.keys(handlers)) {
      delete handlers[key];
    }
  });

  describe("syncOutputPath", () => {
    it("updates outputPath when mode or outputDir change", () => {
      imageStore
        .getState()
        .set(makeReadyItem({ outputPath: "/tmp/in-nobg-u2netp.png" }));
      syncOutputPath({ mode: "rmbg-2.0", outputDir: "/exports" });
      expect(imageStore.getState().current?.outputPath).toBe(
        "/exports/in-nobg-rmbg-2.0.png",
      );
    });

    it("uses pasted pixel fallback unless a configured output directory exists", () => {
      imageStore.getState().set({
        ...makeReadyItem(),
        defaultOutputDir: "/Pictures/SwiftMask",
      });
      syncOutputPath({ mode: "rmbg-2.0", outputDir: null });
      expect(imageStore.getState().current?.outputPath).toBe(
        "/Pictures/SwiftMask/in-nobg-rmbg-2.0.png",
      );
      syncOutputPath({ mode: "rmbg-2.0", outputDir: "/exports" });
      expect(imageStore.getState().current?.outputPath).toBe(
        "/exports/in-nobg-rmbg-2.0.png",
      );
    });

    it("skips when processing", () => {
      imageStore.getState().set({
        ...makeReadyItem({ outputPath: "/tmp/old.png" }),
        status: "processing",
      });
      syncOutputPath({ mode: "rmbg-2.0", outputDir: "/exports" });
      expect(imageStore.getState().current?.outputPath).toBe("/tmp/old.png");
    });

    it("resets done → ready when derived output path changes", () => {
      imageStore.getState().set({
        ...makeReadyItem({ outputPath: "/tmp/in-nobg-u2netp.png" }),
        status: "done",
        progress: 100,
        stage: "done",
      });
      syncOutputPath({ mode: "rmbg-2.0", outputDir: "/exports" });
      const current = imageStore.getState().current;
      expect(current?.outputPath).toBe("/exports/in-nobg-rmbg-2.0.png");
      expect(current?.status).toBe("ready");
      expect(current?.progress).toBe(0);
      expect(current?.stage).toBeNull();
    });

    it("no-ops when no current image", () => {
      syncOutputPath({ mode: "u2netp", outputDir: null });
      expect(imageStore.getState().current).toBeNull();
    });
  });

  describe("startProcess", () => {
    it("returns no-image when empty", async () => {
      const deps = makeDeps();
      const result = await startProcess(deps);
      expect(result).toBe("no-image");
      expect(deps.removeBackground).not.toHaveBeenCalled();
    });

    it("returns already-processing when busy", async () => {
      imageStore.getState().set({ ...makeReadyItem(), status: "processing" });
      const deps = makeDeps();
      const result = await startProcess(deps);
      expect(result).toBe("already-processing");
      expect(deps.removeBackground).not.toHaveBeenCalled();
    });

    it.each(["ready", "done"] as const)(
      "keeps %s when overwrite is declined",
      async (status) => {
        imageStore.getState().set({ ...makeReadyItem(), status });
        const deps = makeDeps({
          exists: async () => true,
          ask: async () => false,
        });
        expect(await startProcess(deps)).toBe("skipped");
        expect(deps.removeBackground).not.toHaveBeenCalled();
        expect(imageStore.getState().current?.status).toBe(status);
      },
    );

    it("invokes removeBackground with correct job when overwrite ok", async () => {
      imageStore.getState().set(
        makeReadyItem({
          id: "job-9",
          inputPath: "/home/user/pic.jpg",
          outputPath: null,
        }),
      );
      const removeBackground = vi.fn().mockResolvedValue(undefined);
      const deps = makeDeps({
        removeBackground,
        getSettings: () => ({ mode: "rmbg-2.0", outputDir: "/exports" }),
      });
      const result = await startProcess(deps);
      expect(result).toBe("started");
      expect(removeBackground).toHaveBeenCalledTimes(1);
      const job = removeBackground.mock.calls[0]?.[0] as {
        id: string;
        inputPath: string;
        outputPath: string;
        modelId: string;
      };
      // Per-run UUID — distinct from the image item id.
      expect(job.id).not.toBe("job-9");
      expect(job.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(job.inputPath).toBe("/home/user/pic.jpg");
      expect(job.outputPath).toBe("/exports/pic-nobg-rmbg-2.0.png");
      expect(job.modelId).toBe("rmbg-2.0");
      expect(imageStore.getState().current?.status).toBe("processing");
      expect(imageStore.getState().current?.stage).toBe("starting");
      expect(imageStore.getState().current?.outputPath).toBe(
        "/exports/pic-nobg-rmbg-2.0.png",
      );
    });

    it("returns failed and patches command failed when invoke throws", async () => {
      imageStore.getState().set(makeReadyItem({ id: "fail-1" }));
      const deps = makeDeps({
        removeBackground: vi.fn().mockRejectedValue(new Error("boom")),
      });
      const result = await startProcess(deps);
      expect(result).toBe("failed");
      const current = imageStore.getState().current;
      expect(current?.status).toBe("error");
      expect(current?.error).toEqual({ code: "unknown", message: "boom" });
      expect(current?.stage).toBeNull();
    });

    it("aborts after overwrite if image was replaced during dialog", async () => {
      imageStore.getState().set(makeReadyItem({ id: "orig" }));
      const { deps, ask, removeBackground, resolveAsk } = delayedOverwrite();
      const pending = startProcess(deps);
      await vi.waitFor(() => expect(ask).toHaveBeenCalled());
      expect(isProcessBusy()).toBe(true);

      // Hostile race: store replaced while dialog open (bypassing startProcess gate).
      imageStore
        .getState()
        .set(makeReadyItem({ id: "replaced", inputPath: "/tmp/other.png" }));
      resolveAsk(true);

      const result = await pending;
      expect(result).toBe("skipped");
      expect(removeBackground).not.toHaveBeenCalled();
      expect(imageStore.getState().current?.id).toBe("replaced");
      expect(imageStore.getState().current?.status).toBe("ready");
      expect(isProcessBusy()).toBe(false);
    });

    it("skips a replaced clipboard image after creating its output folder", async () => {
      imageStore.getState().set(makeReadyItem({ defaultOutputDir: "/out" }));
      const replacement = makeReadyItem({ id: "new" });
      const deps = makeDeps({
        ensureDir: async () => imageStore.getState().set(replacement),
      });
      expect(await startProcess(deps)).toBe("skipped");
      expect(deps.removeBackground).not.toHaveBeenCalled();
      expect(imageStore.getState().current).toBe(replacement);
    });

    it("second startProcess during overwrite returns already-processing", async () => {
      imageStore.getState().set(makeReadyItem({ id: "solo" }));
      const { deps, ask, removeBackground, resolveAsk } = delayedOverwrite();
      const first = startProcess(deps);
      await vi.waitFor(() => expect(ask).toHaveBeenCalled());
      const second = await startProcess(makeDeps());
      expect(second).toBe("already-processing");

      resolveAsk(true);
      expect(await first).toBe("started");
      expect(removeBackground).toHaveBeenCalledTimes(1);
    });

    it("notifies subscribers when the command returns after a done event", async () => {
      imageStore.getState().set(makeReadyItem());
      const removeBackground = vi.fn(async (job: { id: string }) => {
        applyDone(doneEvent(job.id, "/tmp/out.png", 0.1));
        expect(isProcessBusy()).toBe(true);
        expect(imageStore.getState().current?.status).toBe("done");
      });
      const deps = makeDeps({ removeBackground });

      const idle = vi.fn();
      const unsub = imageStore.subscribe(() => {
        if (!isProcessBusy()) idle();
      });
      expect(await startProcess(deps)).toBe("started");
      unsub();

      expect(imageStore.getState().current?.status).toBe("done");
      expect(isProcessBusy()).toBe(false);
      expect(idle).toHaveBeenCalled();
    });
  });

  describe("cancelProcess / clearCurrent", () => {
    it("awaits cancelInference for the active run id", async () => {
      setProcessing("img-cancel-fire");
      imageStore.getState().patch({ jobId: "run-fire" });
      const cancelInference = vi.fn().mockResolvedValue(undefined);
      await cancelProcess({ cancelInference });
      expect(cancelInference).toHaveBeenCalledWith("run-fire");
    });

    it("optimistically sets cancelled while processing", async () => {
      setProcessing("img-cancel", 40, "inferring");
      const cancelInference = vi.fn().mockResolvedValue(undefined);
      await cancelProcess({ cancelInference });
      expect(cancelInference).toHaveBeenCalled();
      const current = imageStore.getState().current;
      expect(current?.status).toBe("cancelled");
      expect(current?.progress).toBe(0);
      expect(current?.stage).toBeNull();
      expect(current?.error).toBeNull();
    });

    it("keeps isProcessBusy until cancelInference resolves", async () => {
      setProcessing("img-cancel-busy");
      imageStore.getState().patch({ jobId: "run-busy" });
      const { promise, resolve: resolveCancel } = deferred();
      const cancelInference = vi.fn(() => promise);
      const pending = cancelProcess({ cancelInference });
      await vi.waitFor(() => expect(cancelInference).toHaveBeenCalled());
      expect(imageStore.getState().current?.status).toBe("cancelled");
      expect(isProcessBusy()).toBe(true);
      expect(await startProcess(makeDeps())).toBe("already-processing");

      resolveCancel();
      await pending;
      expect(isProcessBusy()).toBe(false);
    });

    it("keeps cancelGate when cancelInference fails both attempts", async () => {
      setProcessing("img-cancel-fail");
      imageStore.getState().patch({ jobId: "run-fail" });
      const cancelInference = vi
        .fn()
        .mockRejectedValue(new Error("ipc failed"));

      await cancelProcess({ cancelInference });
      expect(cancelInference).toHaveBeenCalledTimes(2);
      expect(cancelInference).toHaveBeenNthCalledWith(1, "run-fail");
      expect(cancelInference).toHaveBeenNthCalledWith(2, "run-fail");
      expect(imageStore.getState().current?.status).toBe("cancelled");
      expect(isProcessBusy()).toBe(true);
      expect(await startProcess(makeDeps())).toBe("already-processing");
    });

    it("retries cancel after a failed pair of IPC attempts", async () => {
      setProcessing("img-cancel-retry");
      imageStore.getState().patch({ jobId: "run-retry" });
      const cancelInference = vi
        .fn()
        .mockRejectedValueOnce(new Error("ipc failed"))
        .mockRejectedValueOnce(new Error("ipc failed"))
        .mockResolvedValueOnce(undefined);

      await cancelProcess({ cancelInference });
      expect(isProcessBusy()).toBe(true);
      await cancelProcess({ cancelInference });
      expect(cancelInference).toHaveBeenCalledTimes(3);
      expect(cancelInference).toHaveBeenNthCalledWith(1, "run-retry");
      expect(cancelInference).toHaveBeenNthCalledWith(2, "run-retry");
      expect(cancelInference).toHaveBeenNthCalledWith(3, "run-retry");
      expect(isProcessBusy()).toBe(false);
      expect(imageStore.getState().current?.status).toBe("cancelled");
    });

    it("does not patch when not processing", async () => {
      imageStore.getState().set({
        ...makeReadyItem({ id: "img-ready" }),
        status: "ready",
      });
      await cancelProcess({
        cancelInference: vi.fn().mockResolvedValue(undefined),
      });
      expect(imageStore.getState().current?.status).toBe("ready");
    });

    it("clears the current image when idle", () => {
      imageStore.getState().set(makeReadyItem());
      expect(clearCurrent()).toBe(true);
      expect(imageStore.getState().current).toBeNull();
    });

    it("refuses clear while processing", () => {
      imageStore.getState().set({ ...makeReadyItem(), status: "processing" });
      expect(clearCurrent()).toBe(false);
      expect(imageStore.getState().current?.status).toBe("processing");
    });

    it("refuses clear while cancel is freeing the backend slot", async () => {
      imageStore.getState().set({
        ...makeReadyItem(),
        status: "processing",
      });
      const { promise, resolve: resolveCancel } = deferred();
      const pending = cancelProcess({ cancelInference: () => promise });
      await vi.waitFor(() =>
        expect(imageStore.getState().current?.status).toBe("cancelled"),
      );
      expect(clearCurrent()).toBe(false);
      resolveCancel();
      await pending;
      expect(clearCurrent()).toBe(true);
    });
  });

  describe("applyProgress / applyDone / applyError", () => {
    it("patches progress for matching id only when processing", () => {
      setProcessing("img-1");
      applyProgress({ id: "img-1", stage: "inferring", pct: 55 });
      const current = imageStore.getState().current;
      expect(current?.status).toBe("processing");
      expect(current?.stage).toBe("inferring");
      expect(current?.progress).toBe(55);
    });

    it("does not resurrect ready via late progress", () => {
      imageStore.getState().set(makeReadyItem({ id: "img-1" }));
      applyProgress({ id: "img-1", stage: "inferring", pct: 55 });
      expect(imageStore.getState().current?.status).toBe("ready");
      expect(imageStore.getState().current?.progress).toBe(0);
    });

    it("ignores progress for different id", () => {
      setProcessing("img-1");
      applyProgress({ id: "other", stage: "inferring", pct: 55 });
      expect(imageStore.getState().current?.progress).toBe(0);
    });

    it("sets done status and output path", () => {
      setProcessing("img-2", 80, "encoding");
      applyDone({
        id: "img-2",
        output_path: "/tmp/out.png",
        timings: {
          stages: [
            { stage: "decoding", seconds: 0.01 },
            { stage: "inferring", seconds: 0.5 },
          ],
          total_seconds: 0.6,
        },
      });
      const current = imageStore.getState().current;
      expect(current?.status).toBe("done");
      expect(current?.outputPath).toBe("/tmp/out.png");
      expect(current?.progress).toBe(100);
      expect(current?.stage).toBeNull();
      // applyDone only updates image state; timings are set by the event listener.
      expect(settingsStore.getState().lastJobTimings).toBeNull();
      // Single-image terminal: same finish notice + desktop notify path as queue.
      expect(uiStore.getState().notice?.title).toMatch(/1 succeeded/);
      expect(desktopNotifyMock).toHaveBeenCalledWith(
        {
          title: expect.stringMatching(/1 succeeded/) as string,
          body: undefined,
        },
        { terminalCount: 1 },
      );
    });

    it("ignores duplicate terminal events and late fallback after success", () => {
      setProcessing("img");
      imageStore.getState().patch({ jobId: "run" });
      const done = doneEvent("run", "/out.png");
      expect(applyDone(done)).toBe(true);
      expect(applyDone({ ...done, output_path: "/stale.png" })).toBe(false);
      applyError({ id: "run", message: "late error" });
      applyFallback(fallback("run"));
      expect(imageStore.getState().current).toMatchObject({
        status: "done",
        outputPath: "/out.png",
      });
      expect(desktopNotifyMock).toHaveBeenCalledOnce();
      expect(uiStore.getState().notice?.title).toMatch(/1 succeeded/);
    });

    it("ignores done for different id", () => {
      setProcessing("img-2");
      applyDone(doneEvent("other"));
      expect(imageStore.getState().current?.status).toBe("processing");
    });

    it("sets error status and message", () => {
      setProcessing("img-3");
      applyError({ id: "img-3", code: "oom", message: "CUDA out of memory" });
      const current = imageStore.getState().current;
      expect(current?.status).toBe("error");
      expect(current?.error).toEqual({
        code: "oom",
        message: "CUDA out of memory",
      });
      expect(current?.stage).toBeNull();
      expect(uiStore.getState().notice?.title).toMatch(/0 succeeded, 1 failed/);
      expect(desktopNotifyMock).toHaveBeenCalledWith(
        {
          title: expect.stringMatching(/0 succeeded, 1 failed/) as string,
          body: undefined,
        },
        { terminalCount: 1 },
      );
    });

    it("ignores error for different id", () => {
      setProcessing("img-3");
      applyError({ id: "other", message: "out of memory" });
      expect(imageStore.getState().current?.status).toBe("processing");
    });

    it("sets cancelled when error message is cancelled", () => {
      setProcessing("img-4");
      applyError({ id: "img-4", code: "cancelled", message: "cancelled" });
      const current = imageStore.getState().current;
      expect(current?.status).toBe("cancelled");
      expect(current?.error).toBeNull();
      expect(current?.stage).toBeNull();
      expect(uiStore.getState().notice).toBeNull();
      expect(desktopNotifyMock).not.toHaveBeenCalled();
    });

    it("finish after fallback prefers fallback wording and desktop notify", () => {
      setProcessing("img-fb");
      imageStore.getState().patch({ jobId: "run-fb" });
      applyFallback(fallback("run-fb"));
      expect(uiStore.getState().notice?.code).toBe("inference_fallback");
      // Mid-run soft notice only — OS toast waits for terminal.
      expect(desktopNotifyMock).not.toHaveBeenCalled();

      applyDone(doneEvent("run-fb"));
      const notice = uiStore.getState().notice;
      expect(notice?.title).toMatch(/CPU/i);
      expect(notice?.body).toMatch(/1 succeeded, 0 failed/);
      expect(notice?.body).not.toMatch(/Queue:/);
      expect(desktopNotifyMock).toHaveBeenCalledWith(
        {
          title: notice!.title,
          body: notice!.body,
        },
        { terminalCount: 1 },
      );
    });

    it("ignores late done after optimistic cancel for that job id", async () => {
      setProcessing("img-late", 90, "encoding");
      imageStore.getState().patch({ jobId: "run-late" });
      await cancelProcess({
        cancelInference: vi.fn().mockResolvedValue(undefined),
      });
      expect(imageStore.getState().current?.status).toBe("cancelled");

      applyDone(doneEvent("run-late", "/tmp/should-not-apply.png", 1));
      const current = imageStore.getState().current;
      expect(current?.status).toBe("cancelled");
      expect(current?.outputPath).not.toBe("/tmp/should-not-apply.png");
      expect(current?.progress).toBe(0);
    });

    it("ignores late error after optimistic cancel for that job id", async () => {
      setProcessing("img-late-err");
      imageStore.getState().patch({ jobId: "run-late-err" });
      await cancelProcess({
        cancelInference: vi.fn().mockResolvedValue(undefined),
      });
      applyError({ id: "run-late-err", message: "cancelled" });
      applyError({ id: "run-late-err", message: "out of memory" });
      const current = imageStore.getState().current;
      expect(current?.status).toBe("cancelled");
      expect(current?.error).toBeNull();
    });

    it("does not let a cancelled run clobber a new run of the same image", async () => {
      const item = makeReadyItem({ id: "img-rerun" });
      imageStore.getState().set(item);

      const firstDone = deferred();
      const removeBackground = vi.fn<StartProcessDeps["removeBackground"]>(
        () => firstDone.promise,
      );
      const first = startProcess(makeDeps({ removeBackground }));
      await vi.waitFor(() => expect(removeBackground).toHaveBeenCalledOnce());
      expect(imageStore.getState().current?.status).toBe("processing");
      const firstRunId = removeBackground.mock.calls[0][0].id;
      expect(firstRunId).toBeTruthy();

      // Mirror backend: cancel resolves only after the first job finishes.
      const cancelPending = cancelProcess({
        cancelInference: () => firstDone.promise,
      });
      expect(imageStore.getState().current?.status).toBe("cancelled");
      expect(isProcessBusy()).toBe(true);
      firstDone.resolve();
      await first;
      await cancelPending;
      expect(isProcessBusy()).toBe(false);

      // Late events from the first run must not cancel the next one.
      const second = await startProcess(
        makeDeps({
          removeBackground: async (job) => {
            expect(job.id).not.toBe(firstRunId);
            applyDone(doneEvent(firstRunId, "/tmp/stale.png"));
            applyError({ id: firstRunId, message: "cancelled" });
          },
        }),
      );
      expect(second).toBe("started");
      expect(imageStore.getState().current?.status).toBe("processing");
    });
  });

  describe("initCurrentImageListeners", () => {
    it("releases earlier subscriptions when a later registration fails", async () => {
      const stop = vi.fn();
      vi.mocked(listen)
        .mockResolvedValueOnce(stop)
        .mockRejectedValueOnce(new Error("listen failed"));
      await expect(initCurrentImageListeners()).rejects.toThrow(
        "listen failed",
      );
      expect(stop).toHaveBeenCalledOnce();
    });

    it("sets lastJobTimings on inference:done", async () => {
      setProcessing("img-2", 80, "encoding");
      await initCurrentImageListeners();
      handlers["inference:done"]({
        payload: {
          id: "img-2",
          output_path: "/tmp/out.png",
          timings: {
            stages: [{ stage: "inferring", seconds: 0.4 }],
            total_seconds: 0.5,
          },
        },
      });
      const current = imageStore.getState().current;
      expect(current?.status).toBe("done");
      expect(current?.outputPath).toBe("/tmp/out.png");
      expect(settingsStore.getState().lastJobTimings).toEqual({
        stages: [{ stage: "inferring", seconds: 0.4 }],
        total_seconds: 0.5,
      });
    });

    it("wires inference:fallback to a sticky notice", async () => {
      setProcessing("img-fb", 50, "inferring");
      imageStore.getState().patch({ jobId: "run-fb" });
      await initCurrentImageListeners();
      handlers["inference:fallback"]({
        payload: fallback("run-fb"),
      });
      const notice = uiStore.getState().notice;
      expect(notice?.severity).toBe("warning");
      expect(notice?.title).toMatch(/CPU/i);
      expect(notice?.body).toMatch(/Settings/i);
      expect(imageStore.getState().current?.status).toBe("processing");
    });
  });

  describe("applyFallback", () => {
    it("ignores fallback for other run ids", () => {
      setProcessing("img-1");
      imageStore.getState().patch({ jobId: "run-a" });
      applyFallback(fallback("run-b", "directml"));
      expect(uiStore.getState().notice).toBeNull();
    });
  });
});
