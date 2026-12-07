import { type ComponentProps } from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import type { CreateEnvironmentFlowDialog as CreateEnvironmentFlowDialogType } from "./CreateEnvironmentFlowDialog";

const CreateEnvironmentFlowDialog = lazyWithPreload(
  async () => (await import("./CreateEnvironmentFlowDialog")).CreateEnvironmentFlowDialog,
);

/**
 * Fetches the New Environment dialog's code ahead of its first open (plan
 * item 1001): from the idle list after first paint, and on intent at its
 * triggers.
 */
export function preloadCreateEnvironmentDialog(): Promise<unknown> {
  return CreateEnvironmentFlowDialog.preload();
}

/**
 * The New Environment dialog, loaded on its first open rather than with the
 * shell (plan item 2003): the form, its model picker and its feature-build
 * fields are a large part of the startup bundle otherwise.
 */
export function LazyCreateEnvironmentFlowDialog(
  props: ComponentProps<typeof CreateEnvironmentFlowDialogType>,
) {
  return (
    <LazyDialogSlot
      isLoading={CreateEnvironmentFlowDialog.isLoading}
      onCancel={() => props.onOpenChange(false)}
      open={props.open}
      label="Loading environment options…"
    >
      <CreateEnvironmentFlowDialog {...props} />
    </LazyDialogSlot>
  );
}
