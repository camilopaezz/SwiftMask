import { beforeEach, describe, expect, it, vi } from "vitest";
import { type QueueItem, queueStore } from "../stores/queueStore";
import { settingsStore } from "../stores/settingsStore";
import { uiStore } from "../stores/uiStore";
import { deferred, makeItem, seedProcessableSettings } from "../test/fixtures";
import { PREFERRED_DEFAULT_MODE } from "./models";
import { enqueueClipboardImages } from "./queue";
import type { InferenceHandlers } from "./tauri";

vi.mock("./desktopNotify", () => ({
  maybeDesktopNotifyQueueFinished: vi.fn().mockResolvedValue(undefined),
}));

import { maybeDesktopNotifyQueueFinished } from "./desktopNotify";
import {
  forceQueueIdle,
  isQueueRunActive,
  type QueueRunnerDeps,
  startQueueProcess,
} from "./queueRunner";

const desktopNotifyMock = vi.mocked(maybeDesktopNotifyQueueFinished);

function seedPending(paths: string[]) {
  queueStore.getState().activateWithItems(
    paths.map((inputPath) =>
      makeItem({
        id: crypto.randomUUID(),
        inputPath,
        outputPath: `${inputPath}-out.png`,
      }),
    ),
    { kind: "drop" },
  );
}

function seedFolder(path: string, items: QueueItem[], watch = false) {
  queueStore.getState().activateWithItems(items, {
    kind: "folder",
    path,
    outputDir: `${path}-nobg`,
    watch,
  });
}

function seedPhoto(status: "done" | "pending") {
  seedFolder("/photos", [
    makeItem({
      id: "folder-image",
      inputPath: "/photos/original.jpg",
      outputPath: "/photos-nobg/original.png",
      status,
      progress: status === "done" ? 100 : 0,
    }),
  ]);
}

const noopListen = async () => () => {};

function baseDeps(overrides: Partial<QueueRunnerDeps> = {}): QueueRunnerDeps {
  return {
    exists: async () => false,
    chooseOverwrite: async () => "overwrite_all",
    removeBackground: async () => {},
    cancelInference: async () => {},
    getSettings: () => ({ mode: PREFERRED_DEFAULT_MODE, outputDir: null }),
    ensureDir: async () => {},
    listen: noopListen,
    ...overrides,
  };
}

async function runWithEvents(
  emit: (events: InferenceHandlers, id: string) => void,
) {
  let events!: InferenceHandlers;
  const stop = vi.fn();
  const listen = vi.fn(async (handlers: InferenceHandlers) => {
    events = handlers;
    return stop;
  });
  await startQueueProcess(
    baseDeps({
      listen,
      removeBackground: async ({ id }) => emit(events, id),
    }),
  );
  expect(listen).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
}

describe("startQueueProcess", () => {
  beforeEach(() => {
    forceQueueIdle();
    queueStore.getState().clearAll();
    uiStore.getState().dismissNotice();
    seedProcessableSettings();

    desktopNotifyMock.mockClear();
  });

  it("processes pending items serially and marks done", async () => {
    seedPending(["/tmp/a.png", "/tmp/b.png"]);
    const order: string[] = [];
    const deps = baseDeps({
      removeBackground: async (job) => {
        order.push(job.inputPath);
      },
    });

    const result = await startQueueProcess(deps);
    expect(result).toBe("started");
    expect(order).toEqual(["/tmp/a.png", "/tmp/b.png"]);
    const statuses = queueStore.getState().items.map((i) => i.status);
    expect(statuses.every((s) => s === "done")).toBe(true);
    expect(queueStore.getState().running).toBe(false);
    expect(uiStore.getState().notice?.title).toMatch(/2 succeeded/);
    expect(desktopNotifyMock).toHaveBeenCalledWith(
      {
        title: expect.stringMatching(/2 succeeded/) as string,
        body: undefined,
      },
      { terminalCount: 2 },
    );
  });

  it("uses clipboard fallback output dir for queue items and ensures it", async () => {
    queueStore.getState().activateWithItems(
      [
        makeItem({
          id: "clipboard",
          inputPath: "/tmp/pasted.png",
          outputPath: "/tmp/pasted-nobg.png",
          defaultOutputDir: "/Pictures/SwiftMask",
        }),
      ],
      { kind: "drop" },
    );
    const ensured: string[] = [];
    let outputPath = "";
    await startQueueProcess(
      baseDeps({
        ensureDir: async (path) => {
          ensured.push(path);
        },
        removeBackground: async (job) => {
          outputPath = job.outputPath;
        },
      }),
    );
    expect(ensured).toEqual(["/Pictures/SwiftMask"]);
    expect(outputPath).toBe(
      `/Pictures/SwiftMask/pasted-nobg-${PREFERRED_DEFAULT_MODE}.png`,
    );
  });

  it("routes pixels appended to a running folder queue to Pictures", async () => {
    seedPhoto("pending");
    const ensured: string[] = [];
    const outputs: string[] = [];
    await startQueueProcess(
      baseDeps({
        ensureDir: async (path) => {
          ensured.push(path);
        },
        removeBackground: async (job) => {
          outputs.push(job.outputPath);
          if (job.inputPath === "/photos/original.jpg") {
            enqueueClipboardImages(
              ["/cache/pasted-image.png"],
              { mode: PREFERRED_DEFAULT_MODE, outputDir: null },
              "/Pictures/SwiftMask",
            );
          }
        },
      }),
    );

    expect(ensured).toEqual(["/photos-nobg", "/Pictures/SwiftMask"]);
    expect(outputs).toEqual([
      `/photos-nobg/original-nobg-${PREFERRED_DEFAULT_MODE}.png`,
      `/Pictures/SwiftMask/pasted-image-nobg-${PREFERRED_DEFAULT_MODE}.png`,
    ]);
  });

  it("uses configured output for pixels inside a folder queue", async () => {
    seedPhoto("done");
    enqueueClipboardImages(
      ["/cache/pasted-image.png"],
      { mode: PREFERRED_DEFAULT_MODE, outputDir: "/exports" },
      "/Pictures/SwiftMask",
    );
    let outputPath = "";
    await startQueueProcess(
      baseDeps({
        getSettings: () => ({
          mode: PREFERRED_DEFAULT_MODE,
          outputDir: "/exports",
        }),
        removeBackground: async (job) => {
          outputPath = job.outputPath;
        },
      }),
    );
    expect(outputPath).toBe(
      `/exports/pasted-image-nobg-${PREFERRED_DEFAULT_MODE}.png`,
    );
  });

  it("records timings from the last done event", async () => {
    seedPending(["/tmp/a.png"]);
    const timings = {
      stages: [{ stage: "inferring", seconds: 0.4 }],
      total_seconds: 0.5,
    };
    await runWithEvents(({ done }, id) =>
      done({ id, output_path: "/actual.png", timings }),
    );
    expect(queueStore.getState().items[0].outputPath).toBe("/actual.png");
    expect(settingsStore.getState().lastJobTimings).toEqual(timings);
  });

  it("subscribes once per batch and ignores delayed events from earlier jobs", async () => {
    seedPending(["/tmp/first.png", "/tmp/second.png"]);
    let first: string | undefined;
    await runWithEvents(({ error }, id) => {
      if (!first) first = id;
      else error({ id: first, code: "unknown", message: "late error" });
    });
    expect(queueStore.getState().items.map((item) => item.status)).toEqual([
      "done",
      "done",
    ]);
  });

  it("handles errors delivered just after the command returns", async () => {
    seedPending(["/tmp/a.png"]);
    await runWithEvents(({ error }, id) => {
      setTimeout(
        () => error({ id, code: "output_failed", message: "write failed" }),
        0,
      );
    });
    expect(queueStore.getState().items[0].status).toBe("failed");
  });

  it("continues after a failure", async () => {
    seedPending(["/tmp/bad.png", "/tmp/good.png"]);
    const deps = baseDeps({
      removeBackground: async (job) => {
        if (job.inputPath.includes("bad")) {
          throw { code: "decode", message: "nope" };
        }
      },
    });

    await startQueueProcess(deps);
    const byPath = Object.fromEntries(
      queueStore.getState().items.map((i) => [i.inputPath, i.status]),
    );
    expect(byPath["/tmp/bad.png"]).toBe("failed");
    expect(byPath["/tmp/good.png"]).toBe("done");
  });

  it("returns empty when no pending", async () => {
    seedPending(["/tmp/a.png"]);
    const id = queueStore.getState().items[0]!.id;
    queueStore.getState().markDone(id, "/tmp/a-out.png");
    const result = await startQueueProcess(baseDeps());
    expect(result).toBe("empty");
  });

  it("skip_existing marks existing-output items done and processes the rest", async () => {
    seedPending(["/tmp/exists.png", "/tmp/new.png"]);
    const processed: string[] = [];
    const chooseOverwrite = vi.fn().mockResolvedValue("skip_existing");
    const deps = baseDeps({
      exists: async (path) => path.includes("exists"),
      chooseOverwrite,
      removeBackground: async (job) => {
        processed.push(job.inputPath);
      },
    });

    const result = await startQueueProcess(deps);
    expect(result).toBe("started");
    expect(chooseOverwrite).toHaveBeenCalledTimes(1);
    expect(processed).toEqual(["/tmp/new.png"]);

    const byPath = Object.fromEntries(
      queueStore.getState().items.map((i) => [i.inputPath, i]),
    );
    expect(byPath["/tmp/exists.png"]!.status).toBe("done");
    expect(byPath["/tmp/exists.png"]!.progress).toBe(100);
    expect(byPath["/tmp/new.png"]!.status).toBe("done");
    expect(queueStore.getState().running).toBe(false);
  });

  it("returns busy while start latch held during slow overwrite dialog", async () => {
    seedPending(["/tmp/a.png"]);
    const { promise: choosePromise, resolve: release } =
      deferred<"overwrite_all">();
    const deps = baseDeps({
      exists: async () => true,
      chooseOverwrite: async () => choosePromise,
    });

    const first = startQueueProcess(deps);
    await vi.waitFor(() => {
      expect(isQueueRunActive()).toBe(true);
    });

    const second = await startQueueProcess(baseDeps());
    expect(second).toBe("busy");

    release("overwrite_all");
    await first;
    expect(queueStore.getState().running).toBe(false);
  });

  it("releases the queue when rechecking skipped files fails", async () => {
    seedPending(["/tmp/a.png"]);
    const exists = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error("stat failed"));
    await expect(
      startQueueProcess(
        baseDeps({ exists, chooseOverwrite: async () => "skip_existing" }),
      ),
    ).rejects.toThrow("stat failed");
    expect(isQueueRunActive()).toBe(false);
    expect(await startQueueProcess(baseDeps())).toBe("started");
  });

  it("an old overwrite prompt cannot release a newer run", async () => {
    seedPending(["/tmp/a.png"]);
    const { promise: hold, resolve: release } = deferred();
    const old = startQueueProcess(
      baseDeps({
        exists: async () => true,
        chooseOverwrite: async () => {
          await hold;
          return "overwrite_all";
        },
      }),
    );
    forceQueueIdle();
    const next = startQueueProcess(
      baseDeps({ removeBackground: async () => hold }),
    );
    release();
    expect(await old).toBe("cancelled");
    expect(isQueueRunActive()).toBe(true);
    expect(await next).toBe("started");
    expect(queueStore.getState().items[0].status).toBe("done");
  });

  it("creates folder output dir when process starts, not earlier", async () => {
    seedFolder(
      "/folder",
      [
        makeItem({
          id: "a",
          inputPath: "/folder/a.png",
          outputPath: "/folder-nobg/a-out.png",
        }),
      ],
      false,
    );

    const ensureDir = vi.fn().mockResolvedValue(undefined);
    await startQueueProcess(baseDeps({ ensureDir }));
    expect(ensureDir).toHaveBeenCalledTimes(1);
    expect(ensureDir).toHaveBeenCalledWith("/folder-nobg");
  });

  it("watch-only scope processes only fromWatch pending items", async () => {
    seedFolder(
      "/folder",
      [
        makeItem({
          id: "seed",
          inputPath: "/folder/existing.png",
          outputPath: "/folder-nobg/existing-out.png",
        }),
        makeItem({
          id: "watch",
          inputPath: "/folder/new.png",
          outputPath: "/folder-nobg/new-out.png",
          fromWatch: true,
        }),
      ],
      true,
    );

    const processed: string[] = [];
    const result = await startQueueProcess(
      baseDeps({
        forceOverwriteAll: true,
        pendingScope: "watch-only",
        removeBackground: async (job) => {
          processed.push(job.inputPath);
        },
      }),
    );

    expect(result).toBe("started");
    expect(processed).toEqual(["/folder/new.png"]);
    const byId = Object.fromEntries(
      queueStore.getState().items.map((i) => [i.id, i.status]),
    );
    expect(byId.seed).toBe("pending");
    expect(byId.watch).toBe("done");
  });

  it("cancel mid-run skips finish notice and desktop notify", async () => {
    seedPending(["/tmp/a.png", "/tmp/b.png"]);
    const cancelInference = vi.fn().mockResolvedValue(undefined);
    const deps = baseDeps({
      removeBackground: async () => {
        queueStore.getState().setCancelRequested(true);
        throw { code: "cancelled", message: "cancelled" };
      },
      cancelInference,
    });

    await startQueueProcess(deps);
    expect(uiStore.getState().notice).toBeNull();
    expect(desktopNotifyMock).not.toHaveBeenCalled();
  });

  it("GPU fallback soft-notices mid-run and finish prefers fallback copy", async () => {
    seedPending(["/tmp/a.png"]);
    await runWithEvents(({ fallback }, id) => {
      expect(id).toBeTruthy();
      fallback({ id, reason: "oom", from_ep: "cuda", to_ep: "cpu" });
      expect(uiStore.getState().notice?.code).toBe("inference_fallback");
      expect(desktopNotifyMock).not.toHaveBeenCalled();
    });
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
});
