/**
 * One call from draft to picture. Creating or updating a draft starts its
 * preview and waits for it, so the agent's answer already holds the status,
 * the receipt, the page's own errors and the capture; publishing is the only
 * other call. The operation is the ordinary durable one: when it outlasts the
 * wait (or the client gives up), `get_artifact_operation` still reads it.
 */
import {
  isTerminalArtifactOperationStatus,
  type ArtifactError,
  type ArtifactToolName,
} from "@orkestrator/protocol/transcript-artifacts";

import { sha256Hex } from "./hashing.js";
import type { ResolvedArtifactCaller } from "./owner.js";
import type { ArtifactResponse } from "./service-context.js";
import type { ArtifactPreviews } from "./service-preview.js";
import type { ArtifactReads } from "./service-read.js";

/** Below the 60 s most MCP clients allow one call. */
export const DEFAULT_VERIFICATION_WAIT_MS = 45_000;

interface CaptureView {
  index: number;
  width: number;
  height: number;
}

/** The call's own authority for one tool; throws when its grant lacks the verb or has ended. */
type ResolveCaller = (tool: ArtifactToolName) => ResolvedArtifactCaller;

/**
 * What to call after a settled preview. Only an error the document can fix
 * advises an edit: rewriting the source cannot help a busy renderer, and an
 * update after a failed preview spends the repair budget. Null means no call
 * would help (a permanent refusal, or a preview somebody cancelled).
 */
export function nextAfterPreview(operation: {
  receiptId?: string;
  error?: Pick<ArtifactError, "retryClass">;
}): ArtifactToolName | null {
  if (operation.receiptId) return "publish_artifact";
  switch (operation.error?.retryClass) {
    case "after-edit":
      return "update_artifact";
    case "transient":
    case "after-refresh":
      return "preview_artifact";
    default:
      return null;
  }
}

export class ArtifactVerification {
  constructor(
    private readonly previews: Pick<ArtifactPreviews, "preview" | "whenSettled">,
    private readonly reads: Pick<ArtifactReads, "getOperation">,
    /** 0 answers at once, as before a preview was part of the call. */
    private readonly waitMs: number,
  ) {}

  /**
   * A stored draft, previewed. The draft stands whatever happens next, so a
   * preview that could not start is reported beside it, never as its failure.
   * `resolveCaller` checks the preview and read verbs, which a turn's grant
   * may not hold.
   */
  async afterDraft(
    draft: ArtifactResponse,
    requestKey: string,
    resolveCaller: ResolveCaller,
  ): Promise<ArtifactResponse> {
    const { artifactId, revision } = draft.value;
    if (this.waitMs <= 0 || draft.isError || typeof artifactId !== "string") return draft;
    let caller: ResolvedArtifactCaller;
    try {
      caller = resolveCaller("preview_artifact");
    } catch {
      return draft;
    }
    const preview = await this.previews.preview(caller, {
      // The draft's own key, so repeating the call finds the same preview.
      requestKey: `auto:${sha256Hex(requestKey).slice(0, 40)}`,
      artifactId,
      revision,
    });
    if (preview.isError)
      return { ...draft, value: { ...draft.value, previewError: preview.value.error } };
    const verified = await this.afterPreview(caller, preview, resolveCaller);
    return { ...verified, value: { ...draft.value, ...verified.value } };
  }

  /**
   * An admitted preview, with its result when it settles in time. The result
   * is what `get_artifact_operation` answers, so it needs that tool's
   * authority, asked for again after the wait and after the last read: a grant
   * can lack the read verb, or be revoked while the preview runs.
   */
  async afterPreview(
    caller: ResolvedArtifactCaller,
    admitted: ArtifactResponse,
    resolveCaller: ResolveCaller,
  ): Promise<ArtifactResponse> {
    const { operationId } = admitted.value;
    if (this.waitMs <= 0 || admitted.isError || typeof operationId !== "string") return admitted;
    await this.previews.whenSettled(caller.owner.environmentId, operationId, this.waitMs);
    const reader = (): ResolvedArtifactCaller | null => {
      try {
        return resolveCaller("get_artifact_operation");
      } catch {
        return null;
      }
    };
    const statusReader = reader();
    if (!statusReader) return admitted;
    const status = await this.reads.getOperation(statusReader, { operationId });
    if (status.isError) return admitted;
    const operation = status.value.operation as {
      status: Parameters<typeof isTerminalArtifactOperationStatus>[0];
      receiptId?: string;
      error?: ArtifactError;
    };
    if (!isTerminalArtifactOperationStatus(operation.status))
      return { ...admitted, value: { ...admitted.value, status: operation.status } };
    const captures = (status.value.evidence as { captures: CaptureView[] }).captures;
    // A verified page is shown as it opens; a failed one, where it stopped.
    const captureIndex = operation.receiptId ? 0 : captures.length - 1;
    const read =
      captures.length > 0
        ? await this.reads.getOperation(statusReader, {
            operationId,
            includePreviewImage: true,
            captureIndex,
          })
        : status;
    if (!reader()) return admitted;
    const { evidence: _evidence, ...result } = read.isError ? status.value : read.value;
    return {
      isError: false,
      value: {
        ...admitted.value,
        ...result,
        status: operation.status,
        ...(operation.receiptId ? { receiptId: operation.receiptId } : {}),
        captures: captures.map(({ index, width, height }) => ({ index, width, height })),
        next: nextAfterPreview(operation),
      },
      ...(read.image ? { image: read.image } : {}),
    };
  }
}
