/**
 * Typed design failures and their classification, apart from the design
 * client so a surface on the startup path (opening a design file from the
 * file tree) can report failures without loading the design contract domain.
 * `@/lib/design-client` re-exports everything here.
 */
import { DESIGN_CONFLICT } from "@orkestrator/protocol/design-canvas";
import { hasErrorCode, ipcErrorText } from "@orkestrator/protocol/contract/ipc-error";
import { incompatibilityOfAnyCommand } from "@orkestrator/protocol/contract/errors";
import type { DesignFailure } from "@orkestrator/protocol/design-operations";

/** A typed design failure; UI branches on `failure.code`, never message text. */
export class DesignClientError extends Error {
  constructor(readonly failure: DesignFailure) {
    super(failure.message);
    this.name = "DesignClientError";
  }
}

export type DesignTransportFailure = "unsupported" | "unauthorized" | "disconnected" | "failed";

/** Classifies a transport rejection without trusting its text for anything but routing. */
export function classifyTransportError(error: unknown): DesignTransportFailure {
  if (error instanceof DesignClientError) return "failed";
  const status = (error as { status?: number } | null)?.status;
  const message = error instanceof Error ? error.message : String(error);
  if (incompatibilityOfAnyCommand(error)) return "unsupported";
  if (status === 401 || status === 403 || /Authentication required/i.test(message))
    return "unauthorized";
  if (
    (typeof status === "number" && status >= 500) ||
    status === 0 ||
    /fetch|network|disconnect|ECONNREFUSED|not available|Failed to fetch|timed? ?out/i.test(message)
  )
    return "disconnected";
  return "failed";
}

export function failureOf(error: unknown): DesignFailure {
  if (error instanceof DesignClientError) return error.failure;
  const message = error instanceof Error ? error.message : String(error);
  // A revision conflict is decided before the transport classification: the
  // gateway answers it with HTTP 500, and its "Fetch the latest snapshot" text
  // would otherwise read as a network failure. The registered code decides; an
  // older backend's conflict has only its marker.
  if (hasErrorCode(error, "design-revision-conflict", DESIGN_CONFLICT))
    return {
      code: "conflict",
      message: ipcErrorText(message).slice(0, 300),
      retry: "after-refresh",
    };
  const kind = classifyTransportError(error);
  if (kind === "disconnected")
    return {
      code: "disconnected",
      message: "The backend is unreachable; your edit is kept",
      retry: "review",
    };
  if (kind === "unauthorized")
    return { code: "forbidden", message: "Sign in again to continue editing", retry: "review" };
  if (kind === "unsupported")
    return {
      code: "unsupported",
      message: "This backend does not support that design action",
      retry: "never",
    };
  return {
    code: "storage",
    message: ipcErrorText(message).slice(0, 300),
    retry: "after-refresh",
  };
}
