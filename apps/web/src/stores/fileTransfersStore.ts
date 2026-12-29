import { create } from "zustand";

/** Whether the "File transfers" list is open. The command node keeps the transfers. */
interface FileTransfersStore {
  open: boolean;
  setOpen: (open: boolean) => void;
}

export const useFileTransfersStore = create<FileTransfersStore>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));
