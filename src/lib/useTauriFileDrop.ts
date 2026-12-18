import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";

export function useTauriFileDrop(onDrop: (paths: string[]) => void) {
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    let closed = false;
    const unsubs: (() => void)[] = [];
    function dispose() {
      closed = true;
      for (const unsubscribe of unsubs.splice(0)) unsubscribe();
    }

    function subscribe<T>(event: string, handler: (payload: T) => void) {
      void listen<T>(event, ({ payload }) => {
        if (!closed) handler(payload);
      })
        .then((unsubscribe) => {
          if (closed) unsubscribe();
          else unsubs.push(unsubscribe);
        })
        .catch((err) => {
          console.error("file drop listeners failed", err);
          dispose();
        });
    }

    subscribe("tauri://drag-over", () => setIsDragging(true));
    subscribe("tauri://drag-leave", () => setIsDragging(false));
    subscribe<{ paths: string[] }>("tauri://drag-drop", ({ paths }) => {
      setIsDragging(false);
      onDrop(paths);
    });

    if (import.meta.env.DEV || import.meta.env.VITE_E2E === "1")
      window.__swiftmaskInjectDrop = onDrop;
    return () => {
      dispose();
      if (window.__swiftmaskInjectDrop === onDrop)
        delete window.__swiftmaskInjectDrop;
    };
  }, [onDrop]);

  return isDragging;
}
