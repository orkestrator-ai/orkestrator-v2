import type { ConnectionList } from "@orkestrator/protocol/connections";
import type { DatabaseUpgradeProgress } from "@orkestrator/protocol/backend-startup";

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
  private upgrade: DatabaseUpgradeProgress | null = null;

  /** Startup failed and nothing else will bind the window. */
  fail(): void {
    this.failed = true;
  }

  /** The Local backend is upgrading its database, or (null) no longer is. */
  setUpgrade(progress: DatabaseUpgradeProgress | null): void {
    this.upgrade = progress;
  }

  /** What a startup document sees of its connection; undefined for any other document. */
  replyFor(event?: IpcSender): Partial<ConnectionList> | undefined {
    const startupState = this.stateFor(event);
    if (!startupState) return undefined;
    return {
      startupState,
      ...(startupState === "starting" && this.upgrade ? { startupUpgrade: this.upgrade } : {}),
    };
  }

  /** Whether the request comes from a startup document. */
  isStartupDocument(event?: IpcSender): boolean {
    return isStartupDocumentUrl(event?.senderFrame?.url);
  }

  stateFor(event?: IpcSender): "starting" | "failed" | undefined {
    if (!this.isStartupDocument(event)) return undefined;
    return this.failed ? "failed" : "starting";
  }
}
