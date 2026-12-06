/**
 * The build pipeline's step keys and iteration cap, with no imports. The CLI
 * client reads these to parse `orkestrator build` options; importing them from
 * `build-pipeline.ts` evaluated its `auto-pipeline.ts` re-export, and with it
 * Effect Schema, on every CLI invocation (plan item 2003, finding D-12).
 */

/** The steps a launcher can configure independently. */
export type BuildStepKey =
  "build" | "review" | "address-findings" | "verify" | "pr" | "resolve-conflicts";

export const BUILD_STEP_KEYS: readonly BuildStepKey[] = Object.freeze([
  "build",
  "review",
  "address-findings",
  "verify",
  "pr",
  "resolve-conflicts",
]);

export const MAX_BUILD_PIPELINE_ITERATIONS = 10;
