import { createLogger, formatLogError } from "@/lib/logger";
import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { useStableCallback } from "@/hooks/useStableCallback";
import { ResumeSessionRow, type ResumableSession } from "./NativeResumeSessionRow";

export { shortResumeSessionId, type ResumableSession } from "./NativeResumeSessionRow";

const log = createLogger("web.chat");

/** The most of a failure's own message the dialog shows; the backend bounds a bridge's to this. */
const MAX_FAILURE_DETAIL_CHARS = 500;

interface NativeResumeSessionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Used in the dialog copy: "Select a previous {agentLabel} session…". */
  agentLabel: string;
  /**
   * Fetches the candidate list. Called exactly once per open, never on a
   * re-render.
   *
   * The latest prop is read through a ref, so the identity does not have to be
   * stable: a chat tab re-renders on every streamed chunk, and keying the fetch
   * on an inline lambda would flash the spinner and rebuild the list under the
   * user's cursor for the whole turn.
   */
  fetchSessions: () => Promise<ResumableSession[]>;
  onResume: (sessionId: string) => void;
  /** Excluded from the list — resuming the session you are in is a no-op. */
  currentSessionId?: string;
  emptyMessage?: string;
  /**
   * Takes a row out of the list (`archived: true`) or puts it back. The
   * provider keeps the conversation either way; this is never a delete. Absent
   * where the platform cannot archive, and the rows then offer no remove and no
   * "Show archived".
   */
  onArchive?: (sessionId: string, archived: boolean) => Promise<void>;
}

/**
 * Session picker shared by every native chat tab.
 *
 * Replaces three near-identical dialogs that differed only in their client
 * type, the timestamp field they sorted on, and whether they rendered status
 * badges. Sorting is always most-recently-active first; the OpenCode copy used
 * to sort on creation time, so its most recently used session was not
 * necessarily at the top.
 */
export function NativeResumeSessionDialog({
  open,
  onOpenChange,
  agentLabel,
  fetchSessions,
  onResume,
  currentSessionId,
  emptyMessage = "No previous sessions found.",
  onArchive,
}: NativeResumeSessionDialogProps) {
  const [fetchedSessions, setFetchedSessions] = useState<ResumableSession[]>([]);
  const [archiving, setArchiving] = useState<ReadonlySet<string>>(() => new Set());
  const [showArchived, setShowArchived] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<{ detail: string | null } | null>(null);
  const requestGenerationRef = useRef(0);
  const choiceGenerationRef = useRef(0);

  // Latest-props refs, so the fetch below can be keyed on `open` alone.
  const fetchSessionsRef = useRef(fetchSessions);
  const agentLabelRef = useRef(agentLabel);
  useEffect(() => {
    fetchSessionsRef.current = fetchSessions;
    agentLabelRef.current = agentLabel;
  });

  // Each open cycle starts loading from a clean slate, set while rendering so
  // the effect below only issues the request.
  const [wasOpen, setWasOpen] = useState(false);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setIsLoading(true);
      setError(null);
      setShowArchived(false);
    }
  }

  useEffect(() => {
    if (!open) return;

    const requestGeneration = ++requestGenerationRef.current;

    void (async () => {
      try {
        const all = await fetchSessionsRef.current();
        if (requestGeneration !== requestGenerationRef.current) return;
        setFetchedSessions(all);
      } catch (err) {
        if (requestGeneration !== requestGenerationRef.current) return;

        log.error("session-list.load-failed", {
          platform: agentLabelRef.current,
          error: formatLogError(err),
        });
        setError({ detail: failureDetail(err) });
      } finally {
        if (requestGeneration === requestGenerationRef.current) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      // Ignore a request started for a previous open cycle or component
      // instance. It may still settle, but it no longer owns state.
      requestGenerationRef.current += 1;
      choiceGenerationRef.current += 1;
    };
  }, [open]);

  /**
   * Derived rather than baked in at fetch time: the exclusion and the ordering
   * both have to stay correct when the session the user is in changes while the
   * picker is open, and neither is a reason to hit the bridge again.
   */
  const { sessions, archivedCount } = useMemo(() => {
    const rows = fetchedSessions.filter((session) => session.id !== currentSessionId);
    const archivedCount = onArchive ? rows.filter((session) => session.archived).length : 0;
    return {
      archivedCount,
      sessions: rows
        .filter((session) => !session.archived || (onArchive && showArchived))
        .sort(
          // Archived rows stay below every live one.
          (a, b) =>
            Number(Boolean(a.archived)) - Number(Boolean(b.archived)) ||
            activityTimestamp(b) - activityTimestamp(a),
        ),
    };
  }, [fetchedSessions, currentSessionId, onArchive, showArchived]);

  const setRowArchived = (id: string, archived: boolean) =>
    setFetchedSessions((current) =>
      current.map((entry) => (entry.id === id ? { ...entry, archived } : entry)),
    );

  /** Marks the row busy while `work` runs, and reports a refusal as `failure`. */
  const whileArchiving = async (
    id: string,
    failure: string,
    work: () => Promise<void>,
  ): Promise<boolean> => {
    setArchiving((current) => new Set(current).add(id));
    try {
      await work();
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : failure);
      return false;
    } finally {
      setArchiving((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };

  /**
   * Takes the row out once the provider confirms, and offers to put it back. A
   * refusal (the conversation is open in another tab, say) leaves it listed.
   */
  const archive = (session: ResumableSession) => {
    if (!onArchive) return;
    void whileArchiving(session.id, "Could not remove the session", async () => {
      await onArchive(session.id, true);
      setRowArchived(session.id, true);
      toast("Removed from the list", {
        description: "The conversation itself is kept.",
        action: {
          label: "Undo",
          onClick: () => {
            void restore(session);
          },
        },
      });
    });
  };

  const restore = (session: ResumableSession): Promise<boolean> =>
    whileArchiving(session.id, "Could not restore the session", async () => {
      await onArchive?.(session.id, false);
      setRowArchived(session.id, false);
    });

  /** The provider refuses to continue an archived conversation, so restore it first. */
  const choose = async (session: ResumableSession) => {
    const choiceGeneration = ++choiceGenerationRef.current;
    if (session.archived && !(await restore(session))) return;
    if (choiceGeneration !== choiceGenerationRef.current) return;
    onResume(session.id);
  };

  // Rows are memoised (ui-performance 3002, IN-6d): one stable handler each,
  // which runs with this render's props.
  const chooseRow = useStableCallback((session: ResumableSession) => void choose(session));
  const toggleRowArchived = useStableCallback((session: ResumableSession) =>
    session.archived ? void restore(session) : archive(session),
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) choiceGenerationRef.current += 1;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>Resume session</DialogTitle>
          <DialogDescription>
            Select a previous {agentLabel} session to continue the conversation.
          </DialogDescription>
        </DialogHeader>

        <div className="mt-2 min-w-0">
          {!isLoading && !error && archivedCount > 0 && (
            <div className="mb-2 flex items-center justify-end gap-2">
              <Label htmlFor="resume-show-archived" className="text-xs text-muted-foreground">
                Show archived ({archivedCount})
              </Label>
              <Switch
                id="resume-show-archived"
                checked={showArchived}
                onCheckedChange={setShowArchived}
              />
            </div>
          )}
          {isLoading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          ) : error ? (
            <div className="py-8 text-center text-sm">
              <p className="text-failure">Failed to load sessions</p>
              {error.detail && (
                <p className="mt-1 break-words text-xs text-muted-foreground">{error.detail}</p>
              )}
            </div>
          ) : sessions.length === 0 ? (
            <div className="py-8 text-center text-sm text-muted-foreground">{emptyMessage}</div>
          ) : (
            <ScrollArea className="h-[300px] overflow-hidden">
              <div className="space-y-1 pr-4">
                {sessions.map((session) => (
                  <ResumeSessionRow
                    key={session.id}
                    session={session}
                    busy={archiving.has(session.id)}
                    archivable={Boolean(onArchive) && session.archivable !== false}
                    onChoose={chooseRow}
                    onToggleArchived={toggleRowArchived}
                  />
                ))}
              </div>
            </ScrollArea>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * What a failed list says about itself, shown under the fixed heading. Any
 * bridge's words end up here, so it is only ever rendered as text.
 */
function failureDetail(err: unknown): string | null {
  const message = err instanceof Error ? err.message.trim() : "";
  return message ? message.slice(0, MAX_FAILURE_DETAIL_CHARS) : null;
}

/** Sort key. Unknown timestamps sink to the bottom rather than to 1970. */
function activityTimestamp(session: ResumableSession): number {
  const value = session.activityAt;
  if (value === null || value === undefined || value === "") return 0;
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isNaN(time) ? 0 : time;
}
