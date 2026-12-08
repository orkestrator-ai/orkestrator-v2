/**
 * The contract between the New Environment form and the flow that creates
 * from it in the background (ui-performance 2006, FB-6).
 *
 * The form closes on submit. The flow shows a "Creating…" row in the sidebar
 * (`stores/environmentCreateStore.ts`) and settles `settled` when the backend
 * answers. A create that fails before the environment exists records the
 * submitted options as a failed draft, and the dialog reopens with them and
 * the error.
 */
import type { ClaudeOptions } from "./CreateEnvironmentDialog";

/** A create accepted by the flow and still running after the form closes. */
export interface BackgroundCreate {
  /** True once the environment exists and is configured; false otherwise. */
  settled: Promise<boolean>;
}

export function isBackgroundCreate(value: unknown): value is BackgroundCreate {
  return (
    typeof value === "object" &&
    value !== null &&
    "settled" in value &&
    (value as BackgroundCreate).settled instanceof Promise
  );
}

/** What a failed create hands back to the reopened form. */
export type CreateEnvironmentDraft = ClaudeOptions;
