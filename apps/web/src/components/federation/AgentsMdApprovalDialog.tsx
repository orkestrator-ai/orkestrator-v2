import { useEffect, useMemo, useState } from "react";
import { AlertCircle, Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  bindAgentsMdOccurrences,
  diffAgentsMdLines,
  mergeOrkestratorSection,
  parseAgentsMdChanges,
  type AgentsMdChange,
  type AgentsMdChangeOutcome,
  type AgentsMdDiffLine,
  type AgentsMdMergeResult,
} from "@orkestrator/protocol/agents-md-orkestrator";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Z_FULLSCREEN_DIALOG } from "@/constants/z-index";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { readNodeActionRequest, resolveNodeActionRequest } from "@/lib/portal/action-request-calls";
import {
  previewAgentsMdUpdate,
  type AgentsMdPreview,
  type NodeActionRequestView,
} from "@/lib/portal/portal-store";

const ACTION_LABEL: Record<AgentsMdChange["action"], string> = {
  add: "Add",
  replace: "Replace",
  remove: "Remove",
};

const RESULT_NOTE: Partial<Record<AgentsMdChangeOutcome["result"], string>> = {
  already: "no change needed",
  conflict: "conflict",
};

type Merged =
  | { ok: true; result: AgentsMdMergeResult; diff: AgentsMdDiffLine[] }
  | { ok: false; error: string };

// Entries are single lines (the backend refuses line breaks) but wrap on screen.
const LINE_BREAKS = /[\r\n\u000b\u000c\u0085\u2028\u2029]/g;

function insertNormalizedText(field: HTMLTextAreaElement, incoming: string) {
  const available =
    field.maxLength - field.value.length + field.selectionEnd - field.selectionStart;
  const text = incoming.replace(LINE_BREAKS, " ").slice(0, Math.max(0, available));
  field.focus();
  // insertText preserves native undo history; assigning value or setRangeText
  // does not. Keep a fallback for engines without this editing command.
  if (!field.ownerDocument.execCommand?.("insertText", false, text)) {
    field.setRangeText(text, field.selectionStart, field.selectionEnd, "end");
  }
  return field.value;
}

/** `merge` and `open` both approve; only `merge` covers merging the pull request. */
type Decision = "merge" | "open" | "reject";

const GOES_ON = "It is still being carried out. The Coordinator reports how it ends.";

/**
 * An approval without an answer. It runs in the backend, so losing the
 * connection does not stop it: what the request says now is reported, and a
 * failure only when the approval never arrived.
 */
async function announceLostAnswer(request: NodeActionRequestView, error: unknown) {
  const description = error instanceof Error ? error.message : String(error);
  try {
    const now = await readNodeActionRequest(request.requestId, request.owner);
    if (now && now.state !== "pending") return announceOutcome(now, now.approval?.merge === true);
  } catch {
    toast.warning("No answer about the approval", {
      description: `It may still go ahead; the Coordinator reports how it ends. ${description}`,
    });
    return;
  }
  toast.error("Could not resolve the request", { description });
}

/** Says what became of an approval, and never that it merged when it did not. */
function announceOutcome({ state, result }: NodeActionRequestView, merge: boolean) {
  const description = result?.message;
  // Approved and going on by itself: checks still run, or a machine is offline.
  if (state === "approved")
    toast.info("AGENTS.md change approved", { description: description ?? GOES_ON });
  else if (state !== "executed") toast.warning(`AGENTS.md not updated: ${state}`, { description });
  else if (result?.code === "pr-merged")
    toast.success("AGENTS.md change merged", { description: result.url });
  else if (!result?.url) toast.success("AGENTS.md already up to date", { description });
  else if (result.code === "pr-not-merged")
    toast.warning("Pull request opened, not merged", { description });
  else if (result.code === "pr-closed")
    toast.warning("Pull request closed, AGENTS.md not updated", { description });
  else if (result.code === "pr-merged-other")
    toast.warning("Pull request merged, but not as you approved it", { description });
  else if (merge)
    // The machine that holds the request predates merging and ignored that part.
    toast.warning("Pull request opened, not merged", {
      description: `The Coordinator's machine runs an older Orkestrator that cannot merge it: ${result.url}`,
    });
  else toast.success("Pull request opened", { description: result.url });
}

interface Row {
  change: AgentsMdChange;
  text: string;
  include: boolean;
}

/**
 * A coordinator asked to save decisions to the `## Orkestrator` section of
 * the project's AGENTS.md. The user sees the change as a diff against that
 * section on the latest base branch, may edit or drop entries, and approves
 * or declines. Only an approval opens a pull request. The main button also
 * approves merging it, which the backend then does; the second one opens it
 * for somebody to review first.
 *
 * The diff comes from the same merge the backend runs when it opens the pull
 * request, so what is shown is what the pull request changes (unless the base
 * moves meanwhile, when the backend re-applies the entries and reports a
 * conflict instead of guessing).
 */
export function AgentsMdApprovalDialog({
  request,
  onSettled,
}: {
  request: NodeActionRequestView;
  onSettled: () => void;
}) {
  const [preview, setPreview] = useState<AgentsMdPreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[]>(() =>
    (request.agentsMd?.changes ?? []).map((change) => ({
      change,
      text: change.text,
      include: true,
    })),
  );
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [busy, setBusy] = useState<Decision | null>(null);

  useEffect(() => {
    let active = true;
    void previewAgentsMdUpdate(request.requestId, request.owner)
      .then((value) => {
        if (active) setPreview(value);
      })
      .catch((error: unknown) => {
        if (active) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      active = false;
    };
  }, [request.requestId, request.owner, previewAttempt]);

  // The user's final entries, validated by the same rules the backend applies.
  const proposal = useMemo((): { changes: AgentsMdChange[] } | { error: string } => {
    const included = rows.filter((row) => row.include);
    if (included.length === 0) return { error: "Keep at least one entry, or decline." };
    try {
      return {
        changes: parseAgentsMdChanges(included.map((row) => ({ ...row.change, text: row.text }))),
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }, [rows]);

  const merged = useMemo((): Merged | null => {
    if (!preview || !("changes" in proposal)) return null;
    try {
      const result = mergeOrkestratorSection(
        preview.section.exists ? preview.section.text : null,
        proposal.changes,
      );
      return {
        ok: true,
        result,
        diff: diffAgentsMdLines(result.sectionBefore ?? "", result.sectionAfter ?? ""),
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }, [preview, proposal]);

  const outcomes = merged?.ok ? merged.result.outcomes : [];
  const conflicts = merged?.ok ? merged.result.conflicts : [];
  const unchanged = merged?.ok === true && !merged.result.changed && conflicts.length === 0;
  // Outcomes follow the included rows in order.
  const outcomeByRow = new Map<number, AgentsMdChangeOutcome["result"]>();
  let included = 0;
  for (const [index, row] of rows.entries()) {
    if (!row.include) continue;
    const outcome = outcomes[included];
    if (outcome) outcomeByRow.set(index, outcome.result);
    included += 1;
  }

  const canApprove =
    !!preview &&
    !loadError &&
    merged?.ok === true &&
    conflicts.length === 0 &&
    "changes" in proposal;

  const decide = async (choice: Decision) => {
    const decision = choice === "reject" ? "reject" : "approve";
    if (busy || (decision === "approve" && !canApprove)) return;
    setBusy(choice);
    try {
      const resolved = await resolveNodeActionRequest(
        request.requestId,
        decision,
        decision === "approve" && "changes" in proposal && preview
          ? {
              // Bind each numbered change to the copies shown in this preview,
              // so a base that moves before the pull request cannot shift it.
              changes: bindAgentsMdOccurrences(
                preview.section.exists ? preview.section.text : null,
                proposal.changes,
              ),
              merge: choice === "merge",
            }
          : undefined,
        request.owner,
      );
      if (decision === "approve") announceOutcome(resolved, choice === "merge");
    } catch (error) {
      if (decision === "approve") await announceLostAnswer(request, error);
      else
        toast.error("Could not resolve the request", {
          description: error instanceof Error ? error.message : String(error),
        });
    } finally {
      setBusy(null);
      onSettled();
    }
  };

  const target = request.targets[0];
  const where = target?.projectName ?? "this project";
  const separateTarget =
    target?.nodeName &&
    (!request.ownerName || (target.nodeId !== request.owner && target.nodeName !== "this machine"));

  return (
    // Like the other coordinator requests, it stays until approved or declined.
    <Dialog open>
      {/* Long tokens (paths, URLs) in entries and the diff wrap instead of widening the dialog.
          The header and buttons stay put; the entries and diff scroll between them. */}
      <DialogContent
        size="3xl"
        className={cn("flex flex-col wrap-anywhere", Z_FULLSCREEN_DIALOG)}
        overlayClassName={Z_FULLSCREEN_DIALOG}
        data-testid="agents-md-request"
        showCloseButton={false}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>Save decisions to AGENTS.md?</DialogTitle>
          <DialogDescription>
            The Coordinator{request.ownerName ? ` on ${request.ownerName}` : ""} proposes changes to
            the ## Orkestrator section of AGENTS.md in {where}
            {separateTarget ? ` on ${target.nodeName}` : ""}. You can edit or drop entries.
            Approving opens a pull request for this change only and merges it, as soon as GitHub and
            any checks it has to pass allow. To have it reviewed first, open it without merging.
            {request.reason ? ` Its reason: “${request.reason}”` : ""}
          </DialogDescription>
        </DialogHeader>

        {/* The padding keeps focus rings clear of the scroll area's edges. */}
        <div
          className="-mx-1 min-h-0 flex-1 space-y-4 overflow-y-auto px-1 py-1"
          data-testid="agents-md-body"
        >
          <section className="min-w-0 space-y-2" aria-label="Proposed entries">
            {rows.map((row, index) => {
              const result = outcomeByRow.get(index);
              return (
                <div
                  key={`${row.change.action}:${row.change.replaces ?? ""}:${index}`}
                  className="flex items-start gap-3 rounded-md border border-white/[0.08] p-2"
                  data-testid="agents-md-entry"
                >
                  <Checkbox
                    className="mt-2"
                    checked={row.include}
                    disabled={!!busy}
                    aria-label={`Include entry ${index + 1}`}
                    onCheckedChange={(value) =>
                      setRows((current) =>
                        current.map((item, at) =>
                          at === index ? { ...item, include: value === true } : item,
                        ),
                      )
                    }
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {ACTION_LABEL[row.change.action]}
                        {row.change.occurrence === undefined
                          ? null
                          : ` occurrence ${row.change.occurrence}`}
                      </span>
                      {row.change.replaces ? (
                        <span className="truncate">“{row.change.replaces}” with</span>
                      ) : null}
                      {result && RESULT_NOTE[result] ? (
                        <span
                          className={cn(result === "conflict" ? "text-failure" : "")}
                          data-testid="agents-md-entry-note"
                        >
                          ({RESULT_NOTE[result]})
                        </span>
                      ) : null}
                    </div>
                    {row.change.action === "remove" ? (
                      <p className="font-mono text-xs">{row.text}</p>
                    ) : (
                      <Textarea
                        value={row.text}
                        disabled={!!busy || !row.include}
                        aria-label={`Entry ${index + 1} text`}
                        maxLength={500}
                        rows={1}
                        className="max-h-[calc(8lh+0.75rem+2px)] min-h-9 resize-none py-1.5"
                        onPaste={(event) => {
                          const incoming = event.clipboardData.getData("text/plain");
                          if (incoming === incoming.replace(LINE_BREAKS, " ")) return;
                          event.preventDefault();
                          const text = insertNormalizedText(event.currentTarget, incoming);
                          setRows((current) =>
                            current.map((item, at) => (at === index ? { ...item, text } : item)),
                          );
                        }}
                        ref={(field) => {
                          if (!field) return;
                          // Native beforeinput exposes drop data after the browser has
                          // positioned the caret at the drop location. React's synthetic
                          // beforeinput does not expose every native input path.
                          const beforeInput = (event: InputEvent) => {
                            const incoming =
                              event.dataTransfer?.getData("text/plain") || event.data;
                            if (
                              !event.cancelable ||
                              event.isComposing ||
                              !incoming ||
                              incoming === incoming.replace(LINE_BREAKS, " ")
                            )
                              return;
                            event.preventDefault();
                            const text = insertNormalizedText(field, incoming);
                            setRows((current) =>
                              current.map((item, at) => (at === index ? { ...item, text } : item)),
                            );
                          };
                          field.addEventListener("beforeinput", beforeInput);
                          return () => field.removeEventListener("beforeinput", beforeInput);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && !event.nativeEvent.isComposing)
                            event.preventDefault();
                        }}
                        onChange={(event) => {
                          // Fallback for other input paths (e.g. IME or dictation).
                          // Replacements have the same length, preserving the caret.
                          const field = event.target;
                          const text = field.value.replace(LINE_BREAKS, " ");
                          if (text !== field.value) {
                            const { selectionStart, selectionEnd } = field;
                            field.value = text;
                            field.setSelectionRange(selectionStart, selectionEnd);
                          }
                          setRows((current) =>
                            current.map((item, at) => (at === index ? { ...item, text } : item)),
                          );
                        }}
                      />
                    )}
                  </div>
                </div>
              );
            })}
            {"error" in proposal ? (
              <p className="text-xs text-failure" role="alert">
                {proposal.error}
              </p>
            ) : null}
          </section>

          <section className="min-w-0 space-y-1" aria-label="Change to the section">
            {loadError ? (
              <div>
                <p className="flex items-center gap-2 text-sm text-failure">
                  <AlertCircle className="h-4 w-4" /> Could not read the current section:{" "}
                  {loadError}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  disabled={!!busy}
                  onClick={() => {
                    setLoadError(null);
                    setPreview(null);
                    setPreviewAttempt((attempt) => attempt + 1);
                  }}
                >
                  Retry preview
                </Button>
              </div>
            ) : !preview ? (
              <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Reading AGENTS.md on the base branch…
              </p>
            ) : (
              <>
                <p className="text-xs text-muted-foreground">
                  Compared with origin/{preview.baseBranch} ({preview.baseCommit.slice(0, 8)})
                  {preview.section.exists
                    ? ""
                    : preview.fileExists
                      ? "; the section will be added at the end of AGENTS.md"
                      : "; AGENTS.md will be created"}
                  .{preview.fetched ? "" : " Could not fetch the latest base; this may be stale."}
                </p>
                {merged?.ok ? (
                  <pre
                    className="max-h-72 overflow-auto rounded-md border border-white/[0.08] p-2 text-xs leading-5"
                    data-testid="agents-md-diff"
                  >
                    {merged.diff.map((line, index) => (
                      <div
                        key={index}
                        data-diff={line.type}
                        className={cn(
                          "whitespace-pre-wrap",
                          line.type === "add" && "bg-success/10 text-success",
                          line.type === "remove" && "bg-failure/10 text-failure line-through",
                          line.type === "same" && "text-muted-foreground",
                        )}
                      >
                        {line.type === "add" ? "+ " : line.type === "remove" ? "- " : "  "}
                        {line.text}
                      </div>
                    ))}
                  </pre>
                ) : merged && !merged.ok ? (
                  <p className="text-xs text-failure">{merged.error}</p>
                ) : null}
                {conflicts.length > 0 ? (
                  <p className="text-xs text-failure" role="alert">
                    {conflicts.map((outcome) => outcome.detail).join(" ")} Drop that entry or
                    decline and ask the Coordinator to propose again.
                  </p>
                ) : unchanged ? (
                  <p className="text-xs text-muted-foreground">
                    The section already says this; approving changes nothing.
                  </p>
                ) : null}
              </>
            )}
          </section>
        </div>

        <DialogFooter className="shrink-0">
          <Button
            type="button"
            variant="outline"
            disabled={!!busy}
            onClick={() => void decide("reject")}
          >
            Decline
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={!!busy || !canApprove}
            onClick={() => void decide("open")}
          >
            {busy === "open" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Open PR without merging
          </Button>
          <Button
            type="button"
            disabled={!!busy || !canApprove}
            onClick={() => void decide("merge")}
          >
            {busy === "merge" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Approve and merge
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
