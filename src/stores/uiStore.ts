import { create } from "zustand";

export type NoticeSeverity = "error" | "warning" | "info";

export type AppNotice = {
  /** Replace identity for React keys / a11y. */
  id: string;
  severity: NoticeSeverity;
  title: string;
  body?: string;
  code?: string;
};

type UiState = {
  /** True while NC license or model download modal is open. */
  modalBlocksShortcuts: boolean;
  setModalBlocksShortcuts: (blocked: boolean) => void;

  /** Single shared notice slot (newest replaces). */
  notice: AppNotice | null;
  showNotice: (notice: Omit<AppNotice, "id"> & { id?: string }) => void;
  dismissNotice: () => void;
};

let noticeSeq = 0;

export const useUiStore = create<UiState>((set) => ({
  modalBlocksShortcuts: false,
  setModalBlocksShortcuts: (blocked) => set({ modalBlocksShortcuts: blocked }),

  notice: null,
  showNotice: (notice) =>
    set({
      notice: {
        ...notice,
        id: notice.id ?? `notice-${++noticeSeq}`,
      },
    }),
  dismissNotice: () => set({ notice: null }),
}));

export const uiStore = useUiStore;
