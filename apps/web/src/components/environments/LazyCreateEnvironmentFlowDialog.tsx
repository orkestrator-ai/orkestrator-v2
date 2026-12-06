import { lazy, type ComponentProps } from "react";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import type { CreateEnvironmentFlowDialog as CreateEnvironmentFlowDialogType } from "./CreateEnvironmentFlowDialog";

const CreateEnvironmentFlowDialog = lazy(async () => ({
  default: (await import("./CreateEnvironmentFlowDialog")).CreateEnvironmentFlowDialog,
}));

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
      onCancel={() => props.onOpenChange(false)}
      open={props.open}
      label="Loading environment options…"
    >
      <CreateEnvironmentFlowDialog {...props} />
    </LazyDialogSlot>
  );
}
