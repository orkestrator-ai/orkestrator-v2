/**
 * The `review-transcript` topic's keys and parts (docs/architecture/push-events.md).
 * Apart from `push-events.ts`, which a renderer loads at startup: only the
 * Multi Review views need these.
 *
 * Browser-safe: no Node or Bun imports.
 */
import { pushUtf8Bytes, type PushTopic } from "./push-events.js";

/**
 * A Multi Review reviewer's transcript, or a preparation, consolidation or
 * Fix step's (docs/architecture/push-events.md, "The `review-transcript`
 * topic"). The frame says the reviewer's record or its provider session's
 * transcript moved; the view reads it with the conditional transcript read it
 * already has (`get_multi_review_reviewer_transcript`,
 * `get_multi_review_step_transcript`).
 */
export const REVIEW_TRANSCRIPT_PUSH_TOPIC = "review-transcript" satisfies PushTopic;
/**
 * `status`: the reviewer's (or step session's) record moved: status,
 * dispatch, report, error, progress or a replaced session. `transcript`: its
 * provider session's transcript moved.
 */
export const REVIEW_TRANSCRIPT_PUSH_PARTS = ["status", "transcript"] as const;
export type ReviewTranscriptPushPart = (typeof REVIEW_TRANSCRIPT_PUSH_PARTS)[number];
export const REVIEW_TRANSCRIPT_STEP_KINDS = ["prepare", "consolidate", "address-findings"] as const;
/** A workflow or reviewer id longer than this (UTF-8) makes no key. */
export const REVIEW_TRANSCRIPT_PUSH_ID_MAX_BYTES = 256;

export type ReviewTranscriptPushKey =
  | { workflowId: string; reviewerId: string; step?: undefined }
  | {
      workflowId: string;
      step: (typeof REVIEW_TRANSCRIPT_STEP_KINDS)[number];
      reviewerId?: undefined;
    };

/** `<workflowId>/reviewer/<reviewerId>` or `<workflowId>/step/<step>`. */
export function formatReviewTranscriptPushKey(key: ReviewTranscriptPushKey): string {
  return key.step === undefined
    ? `${key.workflowId}/reviewer/${key.reviewerId}`
    : `${key.workflowId}/step/${key.step}`;
}

// oxlint-disable-next-line no-control-regex -- refusing control characters is the point
const REVIEW_TRANSCRIPT_ID = /^[^\s/\u0000-\u001f\u007f]+$/u;

export function parseReviewTranscriptPushKey(key: string): ReviewTranscriptPushKey | null {
  const parts = key.split("/");
  if (parts.length !== 3) return null;
  const [workflowId, kind, target] = parts as [string, string, string];
  if (!REVIEW_TRANSCRIPT_ID.test(workflowId) || !REVIEW_TRANSCRIPT_ID.test(target)) return null;
  if (pushUtf8Bytes(workflowId) > REVIEW_TRANSCRIPT_PUSH_ID_MAX_BYTES) return null;
  if (pushUtf8Bytes(target) > REVIEW_TRANSCRIPT_PUSH_ID_MAX_BYTES) return null;
  if (kind === "reviewer") return { workflowId, reviewerId: target };
  if (kind === "step" && (REVIEW_TRANSCRIPT_STEP_KINDS as readonly string[]).includes(target)) {
    return { workflowId, step: target as (typeof REVIEW_TRANSCRIPT_STEP_KINDS)[number] };
  }
  return null;
}
