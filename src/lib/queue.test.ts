import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { imageStore } from "../stores/imageStore";
import { queueStore } from "../stores/queueStore";
import { uiStore } from "../stores/uiStore";
import {
  clearQueue,
  enqueueFromDrop,
  loadSingleImage,
  openFolderAsQueue,
  QUEUE_ENQUEUE_CONFIRM_THRESHOLD,
} from "./queue";
import * as queueRunner from "./queueRunner";

function dropFiles(paths: string[]) {
  return enqueueFromDrop(
    paths,
    { mode: "u2netp", outputDir: null },
    { askConfirm: vi.fn(), pathIsDir: async () => false },
  );
}

describe("queue domain", () => {
  beforeEach(() => {
    queueRunner.forceQueueIdle();
    imageStore.setState(imageStore.getInitialState());
    queueStore.getState().clearAll();
    uiStore.getState().dismissNotice();
  });

  describe("enqueueFromDrop", () => {
    const settings = { mode: "u2netp", outputDir: null as string | null };

    it("rejects non-image only drops with notice", async () => {
      const result = await dropFiles(["/tmp/notes.txt", "/tmp/readme.md"]);
      expect(result).toBe("rejected");
      expect(queueStore.getState().active).toBe(false);
    });

    it("rejects mixed image + non-image", async () => {
      const result = await dropFiles(["/tmp/a.jpg", "/tmp/notes.txt"]);
      expect(result).toBe("rejected");
      expect(queueStore.getState().items).toHaveLength(0);
    });

    it("activates queue for multi-image drop even when N=1", async () => {
      const result = await dropFiles(["/tmp/one.png"]);
      expect(result).toBe("enqueued");
      const q = queueStore.getState();
      expect(q.active).toBe(true);
      expect(q.items).toHaveLength(1);
      expect(q.items[0]?.status).toBe("pending");
      expect(q.selectedId).toBe(q.items[0]?.id);
      expect(q.drawerOpen).toBe(true);
      expect(imageStore.getState().current).toBeNull();
    });

    it("appends and dedups on second drop", async () => {
      await dropFiles(["/tmp/a.jpg", "/tmp/b.jpg"]);
      const result = await dropFiles(["/tmp/b.jpg", "/tmp/c.jpg"]);
      expect(result).toBe("appended");
      const paths = queueStore.getState().items.map((i) => i.inputPath);
      expect(paths).toEqual(["/tmp/a.jpg", "/tmp/b.jpg", "/tmp/c.jpg"]);
    });

    it("dedups Windows-like paths that only differ by separator/case", async () => {
      await dropFiles(["C:\\Pics\\A.JPG"]);
      const result = await dropFiles(["C:/Pics/a.jpg"]);
      expect(result).toBe("rejected");
      expect(queueStore.getState().items).toHaveLength(1);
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

    afterEach(() => vi.restoreAllMocks());

    it.each([true, false])(
      "confirms leaving the queue (running=%s) before loading one image",
      async (running) => {
        await dropFiles(["/tmp/a.jpg"]);
        queueStore.getState().setRunning(running);
        const cancel = vi
          .spyOn(queueRunner, "cancelQueueProcess")
          .mockResolvedValue();
        const idle = vi
          .spyOn(queueRunner, "waitForQueueIdle")
          .mockResolvedValue();
        const askConfirm = vi.fn().mockResolvedValue(true);
        const ok = await loadSingleImage("/tmp/solo.png", settings, {
          askConfirm,
        });
        expect(ok).toBe(true);
        expect(askConfirm).toHaveBeenCalledOnce();
        expect(cancel).toHaveBeenCalledTimes(running ? 1 : 0);
        expect(idle).toHaveBeenCalledTimes(running ? 1 : 0);
        expect(queueStore.getState().active).toBe(false);
        expect(imageStore.getState().current).toMatchObject({
          inputPath: "/tmp/solo.png",
          status: "ready",
        });
      },
    );

    it("aborts when user declines leaving queue", async () => {
      await dropFiles(["/tmp/a.jpg"]);
      const ok = await loadSingleImage("/tmp/solo.png", settings, {
        askConfirm: vi.fn().mockResolvedValue(false),
      });
      expect(ok).toBe(false);
      expect(queueStore.getState().items).toHaveLength(1);
      expect(imageStore.getState().current).toBeNull();
    });
  });

  describe("remove and clear", () => {
    it("remove last item deactivates queue", async () => {
      await dropFiles(["/tmp/a.jpg"]);
      const id = queueStore.getState().items[0]?.id;
      expect(id).toBeTruthy();
      queueStore.getState().remove(id!);
      expect(queueStore.getState().active).toBe(false);
    });

    it("clearQueue resets state", async () => {
      await dropFiles(["/tmp/a.jpg", "/tmp/b.jpg"]);
      await clearQueue();
      expect(queueStore.getState().items).toHaveLength(0);
      expect(queueStore.getState().active).toBe(false);
    });

    it("openFolder replace after confirm clears prior queue", async () => {
      await dropFiles(["/tmp/old.jpg"]);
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
      await dropFiles(["/tmp/a.jpg", "/tmp/b.jpg"]);
      const a = queueStore
        .getState()
        .items.find((i) => i.inputPath.endsWith("a.jpg"));
      expect(a).toBeTruthy();
      queueStore.getState().markDone(a!.id, "/tmp/a-nobg.png");
      const statuses = queueStore.getState().items.map((i) => i.status);
      expect(statuses[statuses.length - 1]).toBe("done");
    });

    it("retryAllFailed resets failed to pending", async () => {
      await dropFiles(["/tmp/a.jpg"]);
      const id = queueStore.getState().items[0]!.id;
      queueStore.getState().markFailed(id, { code: "x", message: "boom" });
      queueStore.getState().retryAllFailed();
      expect(queueStore.getState().items[0]?.status).toBe("pending");
    });
  });
});
