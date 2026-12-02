import { beforeEach, describe, expect, it, vi } from "vitest";
import { imageStore } from "../stores/imageStore";
import { type QueueItem, queueStore } from "../stores/queueStore";
import { settingsStore } from "../stores/settingsStore";
import { uiStore } from "../stores/uiStore";
import { resetProcessGateForTests } from "./currentImage";
import { MODEL_REGISTRY, PREFERRED_DEFAULT_MODE } from "./models";
import {
  clearQueue,
  enqueueFromDrop,
  isImageFile,
  loadSingleImage,
  openFolderAsQueue,
  processQueue,
  QUEUE_ENQUEUE_CONFIRM_THRESHOLD,
  removeQueueItem,
} from "./queue";
import { resolveBatchOverwrite } from "./queueOverwrite";
import * as queueRunner from "./queueRunner";

describe("queue domain", () => {
  beforeEach(() => {
    resetProcessGateForTests();
    queueRunner.resetQueueRunnerForTests();
    imageStore.setState({ current: null });
    queueStore.getState().clearAll();
    uiStore.getState().dismissNotice();
  });

  describe("isImageFile", () => {
    it("accepts known extensions", () => {
      expect(isImageFile("/a/b.PNG")).toBe(true);
      expect(isImageFile("x.webp")).toBe(true);
    });
    it("rejects other files", () => {
      expect(isImageFile("/a/b.txt")).toBe(false);
      expect(isImageFile("/folder")).toBe(false);
    });
  });

  describe("enqueueFromDrop", () => {
    const settings = { mode: "u2netp", outputDir: null as string | null };

    it("rejects non-image only drops with notice", async () => {
      const result = await enqueueFromDrop(
        ["/tmp/notes.txt", "/tmp/readme.md"],
        settings,
        {
          askConfirm: vi.fn(),
          pathIsDir: async () => false,
        },
      );
      expect(result).toBe("rejected");
      expect(queueStore.getState().active).toBe(false);
    });

    it("rejects mixed image + non-image", async () => {
      const result = await enqueueFromDrop(
        ["/tmp/a.jpg", "/tmp/notes.txt"],
        settings,
        { askConfirm: vi.fn(), pathIsDir: async () => false },
      );
      expect(result).toBe("rejected");
      expect(queueStore.getState().items).toHaveLength(0);
    });

    it("opens a single dropped image on its own, without a queue", async () => {
      const result = await enqueueFromDrop(["/tmp/one.png"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      expect(result).toBe("single");
      expect(queueStore.getState().active).toBe(false);
      const current = imageStore.getState().current;
      expect(current?.inputPath).toBe("/tmp/one.png");
      expect(current?.status).toBe("ready");
      expect(current?.outputPath).toBe("/tmp/one-nobg-u2netp.png");
    });

    it("starts a queue with both images when a second image is dropped", async () => {
      await enqueueFromDrop(["/tmp/one.png"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      const firstId = imageStore.getState().current?.id;
      const result = await enqueueFromDrop(["/tmp/two.png"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      expect(result).toBe("enqueued");
      const q = queueStore.getState();
      expect(q.active).toBe(true);
      expect(q.source).toEqual({ kind: "drop" });
      expect(q.items.map((i) => i.inputPath)).toEqual([
        "/tmp/one.png",
        "/tmp/two.png",
      ]);
      expect(q.items.every((i) => i.status === "pending")).toBe(true);
      // The image that was on screen stays in the preview.
      expect(q.selectedId).toBe(firstId);
      expect(imageStore.getState().current).toBeNull();
    });

    it("keeps the open image's finished result when it joins the queue", async () => {
      imageStore.getState().set({
        id: "solo",
        inputPath: "/tmp/one.png",
        outputPath: "/out/one-nobg-u2netp.png",
        status: "done",
        progress: 100,
        stage: null,
        error: null,
        defaultOutputDir: "/clip",
      });
      await enqueueFromDrop(["/tmp/two.png"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      const first = queueStore.getState().items.find((i) => i.id === "solo");
      expect(first?.status).toBe("done");
      expect(first?.outputPath).toBe("/out/one-nobg-u2netp.png");
      expect(first?.defaultOutputDir).toBe("/clip");
    });

    it("carries a failed open image into the queue as failed", async () => {
      imageStore.getState().set({
        id: "solo",
        inputPath: "/tmp/one.png",
        outputPath: "/tmp/one-nobg-u2netp.png",
        status: "error",
        progress: 0,
        stage: null,
        error: { code: "oom", message: "out of memory" },
      });
      await enqueueFromDrop(["/tmp/two.png"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      const first = queueStore.getState().items.find((i) => i.id === "solo");
      expect(first?.status).toBe("failed");
      expect(first?.error).toEqual({ code: "oom", message: "out of memory" });
    });

    it("re-dropping the open image keeps it single", async () => {
      await enqueueFromDrop(["C:\\Pics\\A.JPG"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      const result = await enqueueFromDrop(["C:/Pics/a.jpg"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      expect(result).toBe("single");
      expect(queueStore.getState().active).toBe(false);
      expect(imageStore.getState().current?.inputPath).toBe("C:\\Pics\\A.JPG");
    });

    it("re-dropping the open image with a new one queues just the two", async () => {
      await enqueueFromDrop(["/tmp/one.png"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      await enqueueFromDrop(["/tmp/one.png", "/tmp/two.png"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      expect(queueStore.getState().items.map((i) => i.inputPath)).toEqual([
        "/tmp/one.png",
        "/tmp/two.png",
      ]);
    });

    it("leaves a single image alone if it starts processing during the drop", async () => {
      await enqueueFromDrop(["/tmp/one.png"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      const result = await enqueueFromDrop(["/tmp/two.png"], settings, {
        askConfirm: vi.fn(),
        // Process is pressed while the drop is still checking its paths.
        pathIsDir: async () => {
          imageStore.getState().patch({ status: "processing" });
          return false;
        },
      });
      expect(result).toBe("busy");
      expect(queueStore.getState().active).toBe(false);
      expect(imageStore.getState().current?.inputPath).toBe("/tmp/one.png");
      expect(imageStore.getState().current?.status).toBe("processing");
    });

    it("folder-watch arrivals never open as a single image", async () => {
      const result = await enqueueFromDrop(["/tmp/one.png"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
        fromWatch: true,
      });
      expect(result).toBe("enqueued");
      expect(queueStore.getState().items).toHaveLength(1);
    });

    it("appends and dedups on second drop", async () => {
      await enqueueFromDrop(["/tmp/a.jpg", "/tmp/b.jpg"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      const result = await enqueueFromDrop(
        ["/tmp/b.jpg", "/tmp/c.jpg"],
        settings,
        { askConfirm: vi.fn(), pathIsDir: async () => false },
      );
      expect(result).toBe("appended");
      const paths = queueStore.getState().items.map((i) => i.inputPath);
      expect(paths).toEqual(["/tmp/a.jpg", "/tmp/b.jpg", "/tmp/c.jpg"]);
    });

    it("dedups Windows-like paths that only differ by separator/case", async () => {
      await enqueueFromDrop(["C:\\Pics\\A.JPG", "C:\\Pics\\B.JPG"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      const result = await enqueueFromDrop(["C:/Pics/a.jpg"], settings, {
        askConfirm: vi.fn(),
        pathIsDir: async () => false,
      });
      expect(result).toBe("rejected");
      expect(queueStore.getState().items).toHaveLength(2);
    });

    it("confirms when new paths exceed threshold", async () => {
      const askConfirm = vi.fn().mockResolvedValue(false);
      const many = Array.from(
        { length: QUEUE_ENQUEUE_CONFIRM_THRESHOLD + 1 },
        (_, i) => `/tmp/img-${i}.png`,
      );
      const result = await enqueueFromDrop(many, settings, {
        askConfirm,
        pathIsDir: async () => false,
      });
      expect(askConfirm).toHaveBeenCalled();
      expect(result).toBe("cancelled");
      expect(queueStore.getState().active).toBe(false);
    });
  });

  describe("openFolderAsQueue", () => {
    it("enqueues listed images into sibling output dir", async () => {
      const result = await openFolderAsQueue(
        "/tmp/product-shots",
        { mode: "u2netp", outputDir: null },
        {
          askConfirm: vi.fn(),
          listImages: async () => [
            "/tmp/product-shots/a.jpg",
            "/tmp/product-shots/b.png",
          ],
        },
      );
      expect(result).toBe("enqueued");
      const q = queueStore.getState();
      expect(q.source?.kind).toBe("folder");
      if (q.source?.kind === "folder") {
        expect(q.source.outputDir).toBe("/tmp/product-shots-nobg");
      }
      expect(q.items).toHaveLength(2);
      expect(q.items[0]?.outputPath).toContain("/tmp/product-shots-nobg/");
    });

    it("returns empty when folder has no images", async () => {
      const result = await openFolderAsQueue(
        "/tmp/empty",
        { mode: "u2netp", outputDir: null },
        {
          askConfirm: vi.fn(),
          listImages: async () => [],
        },
      );
      expect(result).toBe("empty");
      expect(queueStore.getState().active).toBe(false);
    });
  });

  describe("loadSingleImage", () => {
    const settings = { mode: "u2netp", outputDir: "/out" as string | null };

    it("sets classic current and clears queue after confirm", async () => {
      await enqueueFromDrop(
        ["/tmp/a.jpg", "/tmp/b.jpg"],
        { mode: "u2netp", outputDir: null },
        {
          askConfirm: vi.fn(),
          pathIsDir: async () => false,
        },
      );
      const askConfirm = vi.fn().mockResolvedValue(true);
      const ok = await loadSingleImage("/tmp/solo.png", settings, {
        askConfirm,
      });
      expect(ok).toBe(true);
      expect(askConfirm).toHaveBeenCalled();
      expect(queueStore.getState().active).toBe(false);
      expect(imageStore.getState().current?.inputPath).toBe("/tmp/solo.png");
      expect(imageStore.getState().current?.status).toBe("ready");
    });

    it("allows confirm while queue run is active (no hard busy block)", async () => {
      await enqueueFromDrop(
        ["/tmp/a.jpg", "/tmp/b.jpg"],
        { mode: "u2netp", outputDir: null },
        {
          askConfirm: vi.fn(),
          pathIsDir: async () => false,
        },
      );
      const activeSpy = vi
        .spyOn(queueRunner, "isQueueRunActive")
        .mockReturnValue(true);
      const cancelSpy = vi
        .spyOn(queueRunner, "cancelQueueProcess")
        .mockResolvedValue();
      const idleSpy = vi
        .spyOn(queueRunner, "waitForQueueIdle")
        .mockResolvedValue();
      try {
        const askConfirm = vi.fn().mockResolvedValue(true);
        const ok = await loadSingleImage("/tmp/solo.png", settings, {
          askConfirm,
        });
        expect(ok).toBe(true);
        expect(askConfirm).toHaveBeenCalled();
        expect(cancelSpy).toHaveBeenCalled();
        expect(idleSpy).toHaveBeenCalled();
        expect(queueStore.getState().active).toBe(false);
        expect(imageStore.getState().current?.inputPath).toBe("/tmp/solo.png");
      } finally {
        activeSpy.mockRestore();
        cancelSpy.mockRestore();
        idleSpy.mockRestore();
      }
    });

    it("aborts when user declines leaving queue", async () => {
      await enqueueFromDrop(
        ["/tmp/a.jpg", "/tmp/b.jpg"],
        { mode: "u2netp", outputDir: null },
        {
          askConfirm: vi.fn(),
          pathIsDir: async () => false,
        },
      );
      const ok = await loadSingleImage("/tmp/solo.png", settings, {
        askConfirm: vi.fn().mockResolvedValue(false),
      });
      expect(ok).toBe(false);
      expect(queueStore.getState().items).toHaveLength(2);
      expect(imageStore.getState().current).toBeNull();
    });
  });

  describe("remove and clear", () => {
    it("remove last item deactivates queue", async () => {
      await enqueueFromDrop(
        ["/tmp/a.jpg", "/tmp/b.jpg"],
        { mode: "u2netp", outputDir: null },
        {
          askConfirm: vi.fn(),
          pathIsDir: async () => false,
        },
      );
      const ids = queueStore.getState().items.map((i) => i.id);
      expect(ids).toHaveLength(2);
      removeQueueItem(ids[0]!);
      expect(queueStore.getState().active).toBe(true);
      removeQueueItem(ids[1]!);
      expect(queueStore.getState().active).toBe(false);
    });

    it("clearQueue resets state", async () => {
      await enqueueFromDrop(
        ["/tmp/a.jpg", "/tmp/b.jpg"],
        { mode: "u2netp", outputDir: null },
        { askConfirm: vi.fn(), pathIsDir: async () => false },
      );
      await clearQueue();
      expect(queueStore.getState().items).toHaveLength(0);
      expect(queueStore.getState().active).toBe(false);
    });

    it("openFolder replace after confirm clears prior queue", async () => {
      await enqueueFromDrop(
        ["/tmp/old.jpg", "/tmp/older.jpg"],
        { mode: "u2netp", outputDir: null },
        { askConfirm: vi.fn(), pathIsDir: async () => false },
      );
      const askConfirm = vi.fn().mockResolvedValue(true);
      const result = await openFolderAsQueue(
        "/tmp/product-shots",
        { mode: "u2netp", outputDir: null },
        {
          askConfirm,
          listImages: async () => ["/tmp/product-shots/a.jpg"],
        },
      );
      expect(result).toBe("enqueued");
      expect(askConfirm).toHaveBeenCalled();
      const paths = queueStore.getState().items.map((i) => i.inputPath);
      expect(paths).toEqual(["/tmp/product-shots/a.jpg"]);
    });
  });

  describe("status helpers", () => {
    it("marks done items to the bottom of the sort", async () => {
      await enqueueFromDrop(
        ["/tmp/a.jpg", "/tmp/b.jpg"],
        { mode: "u2netp", outputDir: null },
        { askConfirm: vi.fn(), pathIsDir: async () => false },
      );
      const a = queueStore
        .getState()
        .items.find((i) => i.inputPath.endsWith("a.jpg"));
      expect(a).toBeTruthy();
      queueStore.getState().markDone(a!.id, "/tmp/a-nobg.png");
      const statuses = queueStore.getState().items.map((i) => i.status);
      expect(statuses[statuses.length - 1]).toBe("done");
    });

    it("retryAllFailed resets failed to pending", async () => {
      await enqueueFromDrop(
        ["/tmp/a.jpg", "/tmp/b.jpg"],
        { mode: "u2netp", outputDir: null },
        { askConfirm: vi.fn(), pathIsDir: async () => false },
      );
      const id = queueStore.getState().items[0]!.id;
      queueStore.getState().markFailed(id, { code: "x", message: "boom" });
      queueStore.getState().retryAllFailed();
      expect(queueStore.getState().items[0]?.status).toBe("pending");
    });
  });
});

describe("resolveBatchOverwrite", () => {
  it("returns overwrite_all when nothing exists", async () => {
    const choose = vi.fn();
    const choice = await resolveBatchOverwrite(
      ["/a.png", "/b.png"],
      async () => false,
      choose,
    );
    expect(choice).toBe("overwrite_all");
    expect(choose).not.toHaveBeenCalled();
  });

  it("forwards one-shot chooser result", async () => {
    const choose = vi.fn().mockResolvedValue("skip_existing");
    const choice = await resolveBatchOverwrite(
      ["/a.png"],
      async () => true,
      choose,
    );
    expect(choice).toBe("skip_existing");
    expect(choose).toHaveBeenCalledWith({ count: 1 });
  });

  it("maps cancel from chooser", async () => {
    const choice = await resolveBatchOverwrite(
      ["/a.png"],
      async () => true,
      async () => "cancel",
    );
    expect(choice).toBe("cancel");
  });
});

describe("processQueue", () => {
  const mode = PREFERRED_DEFAULT_MODE;

  function row(
    id: string,
    status: QueueItem["status"],
    outputPath = `/tmp/${id}-nobg-old.png`,
  ): QueueItem {
    return {
      id,
      inputPath: `/tmp/${id}.png`,
      outputPath,
      status,
      progress: status === "done" ? 100 : 0,
      stage: null,
      error: null,
      jobId: null,
    };
  }

  function deps(overrides: Partial<queueRunner.QueueRunnerDeps> = {}) {
    const noopListen = async () => () => {};
    return {
      exists: async () => false,
      chooseOverwrite: async () => "overwrite_all" as const,
      removeBackground: vi.fn(async () => {}),
      cancelInference: async () => {},
      getSettings: () => ({ mode, outputDir: null }),
      ensureDir: async () => {},
      listenProgress: noopListen,
      listenDone: noopListen,
      listenError: noopListen,
      listenFallback: noopListen,
      ...overrides,
    };
  }

  beforeEach(() => {
    resetProcessGateForTests();
    queueRunner.resetQueueRunnerForTests();
    imageStore.setState({ current: null });
    queueStore.getState().clearAll();
    uiStore.getState().dismissNotice();
    settingsStore.setState({
      mode,
      models: MODEL_REGISTRY.map((m) => ({
        ...m,
        downloaded: m.bundled || m.id === mode,
      })),
    });
  });

  it("re-runs the previewed finished row with the current mode", async () => {
    queueStore
      .getState()
      .activateWithItems([row("a", "done"), row("b", "done")], {
        kind: "drop",
      });
    queueStore.getState().select("a");
    const d = deps();

    expect(await processQueue(d)).toBe("started");

    expect(d.removeBackground).toHaveBeenCalledTimes(1);
    expect(d.removeBackground).toHaveBeenCalledWith(
      expect.objectContaining({ inputPath: "/tmp/a.png", modelId: mode }),
    );
    const items = queueStore.getState().items;
    expect(items.find((i) => i.id === "a")?.outputPath).toBe(
      `/tmp/a-nobg-${mode}.png`,
    );
    expect(items.find((i) => i.id === "b")?.outputPath).toBe(
      "/tmp/b-nobg-old.png",
    );
  });

  it("re-runs a failed row in the preview", async () => {
    queueStore.getState().activateWithItems([row("a", "failed")], {
      kind: "drop",
    });
    const d = deps();
    expect(await processQueue(d)).toBe("started");
    expect(d.removeBackground).toHaveBeenCalledTimes(1);
    expect(queueStore.getState().items[0]?.status).toBe("done");
  });

  it("puts the row back as it was when the re-run does not start", async () => {
    queueStore.getState().activateWithItems([row("a", "done")], {
      kind: "drop",
    });
    const d = deps({
      exists: async () => true,
      chooseOverwrite: async () => "cancel",
    });
    expect(await processQueue(d)).toBe("cancelled");
    expect(d.removeBackground).not.toHaveBeenCalled();
    expect(queueStore.getState().items[0]).toMatchObject({
      status: "done",
      progress: 100,
      outputPath: "/tmp/a-nobg-old.png",
    });
  });

  it("drains pending rows instead of re-running the previewed one", async () => {
    queueStore
      .getState()
      .activateWithItems([row("a", "done"), row("b", "pending")], {
        kind: "drop",
      });
    queueStore.getState().select("a");
    const d = deps();
    await processQueue(d);
    expect(d.removeBackground).toHaveBeenCalledTimes(1);
    expect(d.removeBackground).toHaveBeenCalledWith(
      expect.objectContaining({ inputPath: "/tmp/b.png" }),
    );
    expect(
      queueStore.getState().items.find((i) => i.id === "a")?.outputPath,
    ).toBe("/tmp/a-nobg-old.png");
  });

  it("does nothing when the mode is not ready", async () => {
    queueStore.getState().activateWithItems([row("a", "done")], {
      kind: "drop",
    });
    settingsStore.setState({ models: [] });
    const d = deps();
    expect(await processQueue(d)).toBe("blocked");
    expect(queueStore.getState().items[0]?.status).toBe("done");
  });
});
