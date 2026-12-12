import type { ConditionalListRead } from "./projects-environments";

/**
 * A conditional list read's answer as the renderer uses it: the bare list
 * from a backend that predates the conditional form, `unchanged`, or the rows
 * with the generation and revision they were read at. Kept out of the
 * `@/lib/backend` barrel, whose exports are command wrappers.
 */
export function conditionalListRead<T>(answer: unknown, command: string): ConditionalListRead<T> {
  if (Array.isArray(answer)) return { status: "changed", rows: answer as T[], knowledge: null };
  const value = answer as {
    status?: unknown;
    generation?: unknown;
    revision?: unknown;
    snapshot?: unknown;
  } | null;
  if (value && typeof value.generation === "string" && typeof value.revision === "string") {
    if (value.status === "unchanged") {
      return { status: "unchanged", generation: value.generation, revision: value.revision };
    }
    if (value.status === "changed" && Array.isArray(value.snapshot)) {
      return {
        status: "changed",
        rows: value.snapshot as T[],
        knowledge: { generation: value.generation, revision: value.revision },
      };
    }
  }
  throw new Error(`Invalid ${command} response`);
}
