import { type ComponentProps } from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import type { RestartBackendDialog as RestartBackendDialogType } from "@/components/RestartBackendDialog";
import type { AddToFolderDialog as AddToFolderDialogType } from "@/components/projects/AddToFolderDialog";
import type { DeleteProjectDialog as DeleteProjectDialogType } from "@/components/projects/DeleteProjectDialog";
import type { BulkRestartDialog as BulkRestartDialogType } from "@/components/sidebar/BulkRestartDialog";

const shellFeatures = () => import("@/components/layout/shell-features");
const DeleteProjectDialog = lazyWithPreload(
  async () => (await shellFeatures()).DeleteProjectDialog,
);
const AddToFolderDialog = lazyWithPreload(async () => (await shellFeatures()).AddToFolderDialog);
const RestartBackendDialog = lazyWithPreload(
  async () => (await shellFeatures()).RestartBackendDialog,
);
const BulkRestartDialog = lazyWithPreload(async () => (await shellFeatures()).BulkRestartDialog);

/*
 * Confirmation dialogs that show only after a menu choice, loaded on their
 * first open rather than with the shell (about 19 KB of source the first
 * paint never shows). They share the on-demand shell features' one dynamic
 * chunk (`shell-features.ts` says why), which the idle list already warms,
 * so a first open normally does not wait.
 */

export function LazyDeleteProjectDialog(props: ComponentProps<typeof DeleteProjectDialogType>) {
  return (
    <LazyDialogSlot
      isLoading={DeleteProjectDialog.isLoading}
      onCancel={() => props.onOpenChange(false)}
      open={props.open}
      label="Loading project removal…"
    >
      <DeleteProjectDialog {...props} />
    </LazyDialogSlot>
  );
}

export function LazyAddToFolderDialog(props: ComponentProps<typeof AddToFolderDialogType>) {
  return (
    <LazyDialogSlot
      isLoading={AddToFolderDialog.isLoading}
      onCancel={() => props.onOpenChange(false)}
      open={props.open}
      label="Loading folder options…"
    >
      <AddToFolderDialog {...props} />
    </LazyDialogSlot>
  );
}

/** Rendered only while its confirmation is wanted, as the eager dialog was. */
export function LazyRestartBackendDialog(props: ComponentProps<typeof RestartBackendDialogType>) {
  return (
    <LazyDialogSlot
      isLoading={RestartBackendDialog.isLoading}
      onCancel={props.onCancel}
      open
      label="Loading restart confirmation…"
    >
      <RestartBackendDialog {...props} />
    </LazyDialogSlot>
  );
}

/** Rendered only while its confirmation is wanted, as the eager dialog was. */
export function LazyBulkRestartDialog(props: ComponentProps<typeof BulkRestartDialogType>) {
  return (
    <LazyDialogSlot
      isLoading={BulkRestartDialog.isLoading}
      onCancel={props.onCancel}
      open
      label="Loading restart confirmation…"
    >
      <BulkRestartDialog {...props} />
    </LazyDialogSlot>
  );
}
