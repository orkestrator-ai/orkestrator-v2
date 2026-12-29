import { lazyWithPreload } from "@/components/lazy-with-preload";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import { useFileTransfersStore } from "@/stores/fileTransfersStore";

const FileTransfersDialog = lazyWithPreload(
  async () => (await import("@/components/layout/shell-features")).FileTransfersDialog,
);

/** The file transfer list, loaded on its first request rather than with the shell. */
export function LazyFileTransfersDialog() {
  const open = useFileTransfersStore((state) => state.open);
  const close = () => useFileTransfersStore.getState().setOpen(false);
  return (
    <LazyDialogSlot
      nested
      isLoading={FileTransfersDialog.isLoading}
      onCancel={close}
      open={open}
      label="Loading the file transfers…"
    >
      {open ? <FileTransfersDialog onClose={close} /> : null}
    </LazyDialogSlot>
  );
}
