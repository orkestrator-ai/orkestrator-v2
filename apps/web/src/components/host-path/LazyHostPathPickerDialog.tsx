import { lazyWithPreload } from "@/components/lazy-with-preload";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import { useHostPathPickerStore } from "@/lib/host-path-picker";

const HostPathPickerDialog = lazyWithPreload(
  async () => (await import("@/components/layout/shell-features")).HostPathPickerDialog,
);

/** Fetches the host folder picker's code ahead of its first open (plan items 1001, 3003). */
export function preloadHostPathPickerDialog(): Promise<unknown> {
  return HostPathPickerDialog.preload();
}

/**
 * The host folder picker, loaded on its first request rather than with the
 * shell (plan item 3003, LA-7). Its request lives in its own store, so the
 * window can ask for a path before the dialog's code has arrived; cancelling
 * the loading overlay settles the request with no path, as the dialog does.
 */
export function LazyHostPathPickerDialog() {
  const open = useHostPathPickerStore((state) => state.request !== null);
  return (
    <LazyDialogSlot
      nested
      isLoading={HostPathPickerDialog.isLoading}
      onCancel={() => useHostPathPickerStore.getState().settle(null)}
      open={open}
      label="Loading the folder picker…"
    >
      <HostPathPickerDialog />
    </LazyDialogSlot>
  );
}
