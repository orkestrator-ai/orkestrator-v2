/**
 * One row of the resume-session picker, and the session shape it shows.
 *
 * Memoised (ui-performance 3002, IN-6d): archiving one session, or the
 * dialog's parent re-rendering on a streamed chunk, re-renders only the row
 * whose session or busy state changed. The session is compared structurally;
 * the dialog passes stable handlers.
 */
import { memo } from "react";
import { Archive, ArchiveRestore, Clock, Loader2, MessageSquare } from "lucide-react";
import { useMinuteClock } from "@/hooks/useMinuteClock";
import { formatRelativeTime } from "@/lib/format-relative-time";
import { rowPropsEqual } from "@/lib/row-props-equal";
import { cn } from "@/lib/utils";

/** Agent-neutral row rendered by the picker. */
export interface ResumableSession {
  id: string;
  title?: string;
  parentId?: string;
  branchLabel?: string;
  /**
   * When this session was last *worked in* — not when it was created.
   *
   * The list is ordered by this, so passing a creation timestamp would bury the
   * session the user most likely wants. Accepts anything `Date` can parse plus
   * Unix seconds via `activityAtUnixSeconds` on the caller's side.
   */
  activityAt?: string | number | Date | null;
  status?: "idle" | "running" | "error";
  /** Optional trailing detail, e.g. "12 messages". */
  detail?: string;
  /** Out of the list until "Show archived"; has to be restored to continue. */
  archived?: boolean;
  /**
   * `false` hides this row's remove/restore control even where the dialog has
   * `onArchive`: a row its provider cannot archive.
   */
  archivable?: boolean;
}

interface ResumeSessionRowProps {
  session: ResumableSession;
  /** An archive or restore of this row is in flight. */
  busy: boolean;
  /** Whether the row offers remove/restore. */
  archivable: boolean;
  onChoose: (session: ResumableSession) => void;
  onToggleArchived: (session: ResumableSession) => void;
}

function SessionAge({ activityAt }: Pick<ResumableSession, "activityAt">) {
  // Subscribe here so the clock only refreshes the label. Format against the
  // current wall time, since the shared clock's snapshot is rounded down.
  useMinuteClock();
  return <span>{formatRelativeTime(activityAt)}</span>;
}

export const ResumeSessionRow = memo(function ResumeSessionRow({
  session,
  busy,
  archivable,
  onChoose,
  onToggleArchived,
}: ResumeSessionRowProps) {
  return (
    <div
      className={cn(
        "group flex items-start gap-1 rounded-md transition-colors",
        "hover:bg-accent hover:text-accent-foreground",
      )}
    >
      <button
        disabled={busy}
        onClick={() => onChoose(session)}
        className={cn(
          "min-w-0 flex-1 rounded-md px-3 py-2 text-left",
          "focus-hairline focus-hairline-outset",
        )}
      >
        <div className="flex items-start gap-3">
          <MessageSquare className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <p className="max-w-full text-sm font-medium break-words whitespace-normal">
              {session.title || `Session ${shortResumeSessionId(session.id)}`}
            </p>
            {(session.branchLabel || session.parentId) && (
              <p className="text-xs text-muted-foreground break-words">
                {session.branchLabel || `Fork of ${shortResumeSessionId(session.parentId!)}`}
              </p>
            )}
            <div className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
              <Clock className="h-3 w-3" />
              <SessionAge activityAt={session.activityAt} />
              {session.detail && (
                <>
                  <span className="opacity-60">·</span>
                  <span>{session.detail}</span>
                </>
              )}
              {session.status === "running" && (
                <span className="ml-2 text-yellow-500">• Running</span>
              )}
              {session.status === "error" && <span className="ml-2 text-failure">• Error</span>}
              {session.archived && <span className="ml-2">• Archived</span>}
            </div>
          </div>
        </div>
      </button>
      {archivable && (
        <button
          type="button"
          aria-label={session.archived ? "Restore to list" : "Remove from list"}
          title={
            session.archived ? "Restore to list" : "Remove from list (the conversation is kept)"
          }
          disabled={busy}
          onClick={() => onToggleArchived(session)}
          className={cn(
            "m-1 shrink-0 rounded-md p-1.5 text-muted-foreground",
            "opacity-0 group-hover:opacity-100 focus:opacity-100",
            "hover:bg-background hover:text-foreground disabled:opacity-50",
            "focus-hairline",
          )}
        >
          {busy ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : session.archived ? (
            <ArchiveRestore className="h-4 w-4" />
          ) : (
            <Archive className="h-4 w-4" />
          )}
        </button>
      )}
    </div>
  );
}, rowPropsEqual<ResumeSessionRowProps>("session"));

const ACP_RESUME_TOKEN_PREFIX = "acp-session:";

/**
 * A short form of the provider's own session id, for a row with no title.
 *
 * The resume id is not always the provider's id. The ACP bridge hands out a
 * signed `acp-session:<base64url id>.<signature>` token, whose first eight
 * characters read `acp-sess` on every row, and Pi's is the session file's path,
 * `<dir>/<timestamp>_<uuid>.jsonl`. Both carry the provider's id, so show that.
 * The detail beside the label (Pi's first message, a message count) is what
 * tells two untitled rows apart; this only has to differ between them.
 */
export function shortResumeSessionId(id: string): string {
  let ownId = id;
  if (ownId.startsWith(ACP_RESUME_TOKEN_PREFIX)) {
    const token = ownId.slice(ACP_RESUME_TOKEN_PREFIX.length);
    const separator = token.lastIndexOf(".");
    const decoded = decodeBase64Url(separator > 0 ? token.slice(0, separator) : token);
    if (decoded) ownId = decoded;
  }
  const fileName = ownId.split(/[\\/]/).pop() || ownId;
  const stem = fileName.replace(/\.jsonl?$/i, "");
  const short = (stem.slice(stem.lastIndexOf("_") + 1) || stem).slice(0, 8);
  return short || id.slice(0, 8);
}

/** Printable text, or null for anything that is not base64url-encoded text. */
function decodeBase64Url(encoded: string): string | null {
  if (!encoded || encoded.length > 1_024 || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const base64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "="));
    return /^[\x21-\x7e]+$/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}
