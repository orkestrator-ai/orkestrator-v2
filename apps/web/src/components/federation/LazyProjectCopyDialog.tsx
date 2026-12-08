import { lazyWithPreload } from "@/components/lazy-with-preload";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import { useProjectCopyStore } from "@/stores/projectCopyStore";

const ProjectCopyDialog = lazyWithPreload(
  async () => (await import("@/components/layout/shell-features")).ProjectCopyDialog,
);

/** Fetches the copy-a-project-to-another-machine dialog ahead of its first open (plan items 1001, 3003). */
export function preloadProjectCopyDialog(): Promise<unknown> {
  return ProjectCopyDialog.preload();
}

/**
 * The project copy dialog, loaded on its first request rather than with the
 * shell (plan item 3003, LA-7). The request lives in `projectCopyStore`;
 * cancelling the loading overlay closes it, as the dialog's own close does.
 */
export function LazyProjectCopyDialog() {
  const open = useProjectCopyStore((state) => state.request !== null);
  return (
    <LazyDialogSlot
      nested
      isLoading={ProjectCopyDialog.isLoading}
      onCancel={() => useProjectCopyStore.getState().close()}
      open={open}
      label="Loading the project copy…"
    >
      <ProjectCopyDialog />
    </LazyDialogSlot>
  );
}
