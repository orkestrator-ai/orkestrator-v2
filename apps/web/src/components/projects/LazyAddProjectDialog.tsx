import { type ComponentProps } from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import type { AddProjectDialog as AddProjectDialogType } from "./AddProjectDialog";

const AddProjectDialog = lazyWithPreload(
  async () => (await import("@/components/layout/shell-features")).AddProjectDialog,
);

/**
 * The Add project dialog, loaded on its first open rather than with the shell:
 * the dialog and its GitHub repository picker are about 42 KB of source the
 * first paint never shows. It shares one dynamic chunk with the other
 * on-demand shell features (`components/layout/shell-features.ts` says why),
 * which the idle list already warms (`startup-preloads.ts`), so its first
 * open normally does not wait.
 */
export function LazyAddProjectDialog(props: ComponentProps<typeof AddProjectDialogType>) {
  return (
    <LazyDialogSlot
      isLoading={AddProjectDialog.isLoading}
      onCancel={() => props.onOpenChange(false)}
      open={props.open}
      label="Loading project options…"
    >
      <AddProjectDialog {...props} />
    </LazyDialogSlot>
  );
}
