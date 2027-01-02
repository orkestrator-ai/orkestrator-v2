import { hintJsonSchema } from "./json-schema-hint.js";
import {
  REVIEW_VALIDATION_PLAN_COMMAND,
  REVIEW_VALIDATION_PLAN_EXPECTS,
  REVIEW_VALIDATION_SCOPES,
  reviewValidationPlanIssues,
  type ReviewValidationPlan,
  type ReviewValidationPlanIssue,
} from "./review-validation.js";

/*
 * Kept apart from `review-validation.ts`: the window loads that file at
 * startup for the plain checks of a run, and has no use for the schema, its
 * hints or the error a refused plan throws.
 */

/**
 * The hints say what {@link reviewValidationPlanIssues} accepts where the
 * schema accepts more. Only the repository knows its HEAD, and only the plan
 * the ids it may depend on, so those have no example.
 */
function validationPlanSchema(withScope: boolean): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["headRef", "commands", "limitations"],
    properties: {
      headRef: hintJsonSchema(
        { type: "string" },
        { expects: REVIEW_VALIDATION_PLAN_EXPECTS.headRef, example: undefined },
      ),
      commands: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: [
            "id",
            "command",
            "cwd",
            "dependsOn",
            "resources",
            "weight",
            "timeoutMs",
            ...(withScope ? ["scope"] : []),
          ],
          properties: {
            id: hintJsonSchema(
              { type: "string" },
              {
                expects: REVIEW_VALIDATION_PLAN_EXPECTS.id,
                example: REVIEW_VALIDATION_PLAN_COMMAND.id,
              },
            ),
            command: { type: "string" },
            cwd: hintJsonSchema(
              { type: "string" },
              { example: REVIEW_VALIDATION_PLAN_COMMAND.cwd },
            ),
            dependsOn: hintJsonSchema(
              { type: "array", items: hintJsonSchema({ type: "string" }, { example: undefined }) },
              { example: REVIEW_VALIDATION_PLAN_COMMAND.dependsOn },
            ),
            resources: hintJsonSchema(
              { type: "array", items: { type: "string" } },
              { example: REVIEW_VALIDATION_PLAN_COMMAND.resources },
            ),
            weight: { type: "integer", enum: [1, 2] },
            timeoutMs: hintJsonSchema(
              { type: "integer" },
              {
                expects: REVIEW_VALIDATION_PLAN_EXPECTS.timeoutMs,
                example: REVIEW_VALIDATION_PLAN_COMMAND.timeoutMs,
              },
            ),
            ...(withScope
              ? {
                  scope: hintJsonSchema(
                    { type: "string", enum: [...REVIEW_VALIDATION_SCOPES] },
                    { example: REVIEW_VALIDATION_PLAN_COMMAND.scope },
                  ),
                }
              : {}),
          },
        },
      },
      limitations: hintJsonSchema(
        { type: "array", items: hintJsonSchema({ type: "string" }, { example: undefined }) },
        { example: [] },
      ),
    },
  };
}

/**
 * Provider-facing schema review preparation's discovery turn answers with:
 * every command names its {@link ReviewValidationScope}.
 * {@link parseReviewValidationPlan} adds the domain checks.
 */
export const REVIEW_VALIDATION_PLAN_SCHEMA: Record<string, unknown> = validationPlanSchema(true);

/**
 * The plan shape before scopes, frozen as graph type `validation-plan@1`: a
 * versioned graph type never gains a required field, or its existing values
 * and producers would stop validating.
 */
export const REVIEW_VALIDATION_PLAN_V1_SCHEMA: Record<string, unknown> =
  validationPlanSchema(false);

/** A refused plan, with one issue per wrong entry. */
export class ReviewValidationPlanError extends Error {
  constructor(readonly issues: readonly ReviewValidationPlanIssue[]) {
    const named = issues.slice(0, 3).map(({ path, message }) => `${path}: ${message}`);
    const more = issues.length - named.length;
    super(
      `Invalid validation plan. ${named.join(" ")}${more > 0 ? ` (and ${more} more wrong ${more === 1 ? "entry" : "entries"})` : ""}`,
    );
    this.name = "ReviewValidationPlanError";
  }
}

export function parseReviewValidationPlan(value: unknown): ReviewValidationPlan {
  const issues = reviewValidationPlanIssues(value);
  if (issues.length > 0) throw new ReviewValidationPlanError(issues);
  return value as ReviewValidationPlan;
}
