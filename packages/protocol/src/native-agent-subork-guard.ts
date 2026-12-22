/**
 * The shape check for `suborks` on a session-state snapshot.
 *
 * Its own file because `native-agent.ts` needs it at run time, and `suborks.ts`
 * reaches back into modules that import `native-agent.ts`.
 */
import type { NativeAgentSuborkBatchView, NativeAgentSuborkView } from "./suborks.js";

/** As the other session-state lists: far above what a session retains. */
const MAX_BATCHES = 512;
/** One call names at most a few targets; refused ones are listed too. */
const MAX_SUBORKS_PER_BATCH = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optional(value: unknown, type: "string" | "number" | "boolean"): boolean {
  return value === undefined || typeof value === type;
}

function isSuborkView(value: unknown): value is NativeAgentSuborkView {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.name === "string" &&
    // Any string: a newer backend may name an agent or a status this build does
    // not know, and that must not cost the reader the whole session.
    typeof value.status === "string" &&
    optional(value.agent, "string") &&
    optional(value.model, "string") &&
    optional(value.modelLabel, "string") &&
    optional(value.line, "string") &&
    optional(value.startedAt, "string") &&
    optional(value.endedAt, "string") &&
    optional(value.tokens, "number") &&
    optional(value.readOnly, "string") &&
    optional(value.guarded, "boolean") &&
    optional(value.transcriptRevision, "number")
  );
}

function isSuborkBatchView(value: unknown): value is NativeAgentSuborkBatchView {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.createdAt === "string" &&
    typeof value.status === "string" &&
    typeof value.delivery === "string" &&
    optional(value.deliveryDetail, "string") &&
    optional(value.settledAt, "string") &&
    Array.isArray(value.suborks) &&
    value.suborks.length <= MAX_SUBORKS_PER_BATCH &&
    value.suborks.every(isSuborkView)
  );
}

/** Whether a snapshot's optional `suborks` is absent or safe to render. */
export function isOptionalNativeAgentSuborkBatches(
  value: unknown,
): value is NativeAgentSuborkBatchView[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) && value.length <= MAX_BATCHES && value.every(isSuborkBatchView))
  );
}
