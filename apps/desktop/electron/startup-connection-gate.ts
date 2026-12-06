import {
  DESKTOP_CONNECTION_FAILED_CODE,
  DESKTOP_CONNECTION_STARTING_CODE,
} from "@orkestrator/protocol/connections";

/**
 * The first window opens while the Local backend starts (efficiency plan item
 * 3005). Its first document loads with this query, before the window has a
 * connection, a window context or a backend identity, so its preload exposes
 * none of them. Main recognises that document by the tag, answers its
 * connection check with "starting" (or "failed"), and once the connection is
 * ready loads the renderer again without the tag. Only that second document
 * mounts the workspace: the tag makes the decision depend on which document
 * asks rather than on when it asks, so a startup document can never mount
 * with the identity it did not read.
 */
export const STARTUP_DOCUMENT_PARAM = "orkestrator-startup";
export const STARTUP_DOCUMENT_QUERY: Readonly<Record<string, string>> = Object.freeze({
  [STARTUP_DOCUMENT_PARAM]: "pending",
});

/** Whether `url` is a startup document, loaded before its window's connection. */
export function isStartupDocumentUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  try {
    return new URL(url).searchParams.get(STARTUP_DOCUMENT_PARAM) === "pending";
  } catch {
    return false;
  }
}

type IpcSender = { senderFrame?: { url: string } | null };

export class StartupConnectionGate {
  private failed = false;

  /** The Local backend did not start and nothing else will bind the window. */
  fail(): void {
    this.failed = true;
  }

  /** Whether the request comes from a startup document. */
  isStartupDocument(event?: IpcSender): boolean {
    return isStartupDocumentUrl(event?.senderFrame?.url);
  }

  /**
   * Throws main's coded answer to a startup document's connection check;
   * any other document passes. The renderer keeps its connecting state on
   * `starting` and shows its failure screen on `failed`.
   */
  assertConnected(event?: IpcSender): void {
    if (!this.isStartupDocument(event)) return;
    throw new Error(
      this.failed
        ? `[${DESKTOP_CONNECTION_FAILED_CODE}] The Local backend did not start.`
        : `[${DESKTOP_CONNECTION_STARTING_CODE}] Orkestrator is still starting.`,
    );
  }
}
