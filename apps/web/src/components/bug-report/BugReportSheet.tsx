import { startCoordinatedPoll } from "@/lib/coordinated-poll";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Bug,
  Camera,
  ChevronDown,
  ExternalLink,
  FolderOpen,
  Loader2,
  LockKeyhole,
  Send,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  BUG_REPORT_AGENTS,
  BUG_REPORT_ISSUE_REPOSITORY,
  isBugReportAgent,
  type BugReportSnapshot,
} from "@orkestrator/protocol/bug-report";
import { LazyLoadBoundary, LazyLoadInlineErrorFallback } from "@/components/LazyLoadBoundary";
import { LazyAgentNativeTab } from "@/components/native-agent/LazyAgentNativeTab";
import { useMachineViews } from "@/components/federation/useMachineViews";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { openInBrowser } from "@/lib/backend";
import { openPageOrShowAddress } from "@/lib/open-page";
import { windowCapture } from "@/lib/native/window";
import { backendForScope } from "@/lib/backend/scope-backend";
import { collectBugReportClientContext } from "@/lib/bug-report/client-context";
import { openBugReport, ownBugReportMachineId } from "@/lib/bug-report/open-bug-report";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import {
  NodeScopeProvider,
  useScopesWithCommandFallback,
  useSignal,
} from "@/lib/node-scope/providers";
import { createSessionKey } from "@/lib/utils";
import { useBugReportStore } from "@/stores/bugReportStore";
import { nativeComposeStore } from "@/stores/nativeComposeStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";

const DRAFT_POLL_MS = 3_000;

type LaunchOptions = {
  modelId?: string;
  reasoningId?: string;
  fastMode: boolean;
  mode?: "build" | "plan";
  executionProfileId?: string;
};

type BrowserHandoff = { reason: string; bodyCopied: boolean; body: string | null; opened: boolean };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/**
 * The window's Report a bug sheets: its own node's, and while the sheet is
 * asked for another node shown in the window's own tree (plan item 5003),
 * that node's, on its scope. A request for a node with no scope here, which
 * is not opening one either, is closed rather than shown against another
 * node's backend.
 */
export function BugReportSheetHost() {
  const sheetNodeId = useBugReportStore((state) => state.sheetNodeId);
  const { windowScope } = useScopesWithCommandFallback();
  useSignal(windowScope.nodeScopes);
  // Opening: the region holds the node (`openBugReport` opens it) in this
  // window's tree, so its scope is on the way.
  const opening = useRemoteWorkspaceStore((state) =>
    sheetNodeId ? state.openNodes.includes(sheetNodeId) : false,
  );
  const scope = sheetNodeId ? windowScope.get(sheetNodeId as BackendId) : null;
  const unresolved = sheetNodeId !== null && !scope && !opening;
  useEffect(() => {
    if (unresolved) useBugReportStore.setState({ sheetOpen: false, sheetNodeId: null });
  }, [unresolved]);
  return (
    <>
      <BugReportSheet />
      {scope && scope.role !== "command" ? (
        <BugReportSheet key={scope.nodeId} scope={scope} />
      ) : null}
    </>
  );
}

/**
 * The Report a bug sheet.
 *
 * Hosted by the window for its own backend, and for another node shown in
 * its own tree, on that node's `scope` (plan item 5003). The report is
 * created, captured, filed and discarded through the scope's node, and its
 * agent session renders inside that scope, so it talks to that node. The
 * report itself lives in the
 * backend: closing the sheet only hides it.
 */
export function BugReportSheet({ scope }: { scope?: NodeScope | null } = {}) {
  const { scope: nearest } = useScopesWithCommandFallback();
  const nodeScope = scope ?? nearest;
  // `null`: this document's own backend; else the in-tree node the sheet is for.
  const sheetNode = nodeScope.role === "command" ? null : nodeScope.nodeId;
  const api = backendForScope(nodeScope);
  const open = useBugReportStore((state) => state.sheetOpen && state.sheetNodeId === sheetNode);
  const closeSheet = useBugReportStore((state) => state.closeSheet);
  const storeDraftInProgress = useBugReportStore((state) => state.setDraftInProgress);
  // The bottom bar's dot is this document's own node's report.
  const setDraftInProgress = useCallback(
    (inProgress: boolean) => {
      if (sheetNode === null) storeDraftInProgress(inProgress);
    },
    [sheetNode, storeDraftInProgress],
  );
  // The captured window lands in the reported tab's draft, on this node.
  const composeDrafts = useMemo(() => nodeScope.store(nativeComposeStore), [nodeScope]);
  const [snapshot, setSnapshot] = useState<BugReportSnapshot | null>(null);
  const readFence = useRef({ revision: 0, mutations: 0 });
  const [loadRevision, setLoadRevision] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pendingLaunch, setPendingLaunch] = useState<
    (LaunchOptions & { reportId: string; prompt: string }) | null
  >(null);
  const [filing, setFiling] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [draftExpanded, setDraftExpanded] = useState(false);
  const [browserHandoff, setBrowserHandoff] = useState<BrowserHandoff | null>(null);
  const [issueUrl, setIssueUrl] = useState("");
  const report = snapshot?.report ?? null;
  const draft = snapshot?.draft ?? null;

  const apply = useCallback(
    (next: BugReportSnapshot) => {
      readFence.current.revision++;
      setSnapshot(next);
      setDraftInProgress(Boolean(next.report && !next.report.filed));
    },
    [setDraftInProgress],
  );

  const mutate = useCallback(async <T,>(operation: () => Promise<T>): Promise<T> => {
    readFence.current.revision++;
    readFence.current.mutations++;
    try {
      return await operation();
    } finally {
      readFence.current.mutations--;
      readFence.current.revision++;
    }
  }, []);

  // Whether a report is open, for the bottom bar's dot, before anyone opens the sheet.
  useEffect(() => {
    let current = true;
    const revision = readFence.current.revision;
    void (async () => {
      const next = await api.getBugReport().catch(() => null);
      if (current && next && revision === readFence.current.revision) apply(next);
    })();
    return () => {
      current = false;
    };
  }, [api, apply]);

  // Opening the sheet resumes the open report, or starts one.
  const reportMachineId = sheetNode ?? ownBugReportMachineId();
  const machineLabel = useMachineLabel(reportMachineId, sheetNode === null);
  useEffect(() => {
    if (!open) return;
    let current = true;
    const revision = ++readFence.current.revision;
    const isCurrent = () => current && revision === readFence.current.revision;
    void (async () => {
      try {
        let next = await api.getBugReport();
        if (!isCurrent()) return;
        setLoadError(null);
        if (!next.report) {
          next = await api.createBugReport(
            collectBugReportClientContext({ id: reportMachineId, label: machineLabel }),
          );
        }
        if (isCurrent()) apply(next);
      } catch (error) {
        if (isCurrent()) setLoadError(errorText(error));
      }
    })();
    return () => {
      current = false;
    };
  }, [api, apply, machineLabel, open, loadRevision, reportMachineId]);

  // The agent rewrites its draft as the conversation goes; follow it while shown.
  useEffect(() => {
    if (!open || !report) return;
    let current = true;
    let reading = false;
    const poll = async () => {
      if (reading || readFence.current.mutations) return;
      reading = true;
      const revision = readFence.current.revision;
      try {
        const next = await api.getBugReport();
        if (
          current &&
          revision === readFence.current.revision &&
          (!next.report || next.report.id === report.id)
        ) {
          apply(next);
        }
      } catch {
        // A transient read failure leaves the last authoritative snapshot visible.
      } finally {
        reading = false;
      }
    };
    const stopPolling = startCoordinatedPoll({
      resource: "bug-report-draft",
      intervalMs: DRAFT_POLL_MS,
      read: poll,
      // Another node's poll runs on its own coordinator.
      ...(sheetNode === null ? {} : { scope: nodeScope }),
    });
    return () => {
      current = false;
      stopPolling();
    };
  }, [api, apply, nodeScope, open, report, sheetNode]);

  const assign = useCallback(
    async (platform: AgentPlatform, prompt: string, options: LaunchOptions) => {
      if (!report) throw new Error("The bug report is still starting");
      if (!isBugReportAgent(platform)) throw new Error("This agent cannot be used for bug reports");
      const next = await mutate(() => api.assignBugReportAgent(report.id, platform));
      setPendingLaunch({ reportId: report.id, prompt, ...options });
      apply(next);
    },
    [api, apply, mutate, report],
  );

  const capture = useCallback(async () => {
    const captureWindow = windowCapture();
    if (!captureWindow || !report) return;
    setCapturing(true);
    // Step the sheet aside so the capture shows what the user was looking at.
    closeSheet();
    try {
      await nextFrame();
      await nextFrame();
      await new Promise((resolve) => setTimeout(resolve, 250));
      const base64 = await captureWindow();
      const saved = await mutate(() => api.saveBugReportScreenshot(report.id, base64));
      apply(saved.snapshot);
      const sessionKey = createSessionKey(report.runtimeId, report.tabId);
      const compose = composeDrafts.getState();
      const current = compose.drafts.get(sessionKey);
      compose.updateDraft(sessionKey, {
        attachments: [
          ...(current?.attachments ?? []),
          {
            id: Math.random().toString(36).slice(2, 9),
            type: "image",
            path: saved.path,
            previewUrl: `data:image/png;base64,${base64}`,
            name: saved.path.split("/").pop() ?? "window.png",
          },
        ],
      });
      toast.success("Window captured", {
        description: "It is attached to your next message.",
      });
    } catch (error) {
      toast.error("Could not capture the window", { description: errorText(error) });
    } finally {
      useBugReportStore.getState().openSheet(sheetNode);
      setCapturing(false);
    }
  }, [api, apply, closeSheet, composeDrafts, mutate, report, sheetNode]);

  const file = useCallback(
    async (via?: "browser") => {
      if (!report || !draft) return;
      setFiling(true);
      try {
        const result = await mutate(() =>
          api.fileBugReport(report.id, {
            title: draft.title,
            body: draft.body,
            ...(via ? { via } : {}),
          }),
        );
        if (result.kind === "filed") {
          toast.success("Issue filed", { description: result.url });
          apply(await api.getBugReport());
          return;
        }
        let bodyCopied = false;
        if (!result.bodyInUrl) {
          try {
            await navigator.clipboard?.writeText(draft.body);
            bodyCopied = Boolean(navigator.clipboard?.writeText);
          } catch {
            bodyCopied = false;
          }
        }
        setBrowserHandoff({
          reason: result.reason,
          bodyCopied,
          body: result.bodyInUrl ? null : draft.body,
          opened: true,
        });
        await openInBrowser(result.url);
      } catch (error) {
        setBrowserHandoff({
          reason: errorText(error),
          bodyCopied: false,
          body: draft.body,
          opened: false,
        });
        toast.error("Could not file the issue", { description: errorText(error) });
      } finally {
        setFiling(false);
      }
    },
    [api, apply, draft, mutate, report],
  );

  const discard = useCallback(async () => {
    if (!report) return;
    try {
      apply(await mutate(() => api.discardBugReport(report.id)));
      setBrowserHandoff(null);
      setIssueUrl("");
      setDraftExpanded(false);
      closeSheet();
    } catch (error) {
      toast.error("Could not discard the report", { description: errorText(error) });
    }
  }, [api, apply, closeSheet, mutate, report]);

  const markFiled = useCallback(async () => {
    if (!report) return;
    try {
      apply(await mutate(() => api.markBugReportFiled(report.id, issueUrl.trim())));
      setBrowserHandoff(null);
    } catch (error) {
      toast.error("Could not record the issue", { description: errorText(error) });
    }
  }, [api, apply, issueUrl, mutate, report]);

  /*
   * The opening prompt is held until the session is observed, as the
   * coordinator holds its own: the tab sends it after its first authoritative
   * read, and the submit carries a deterministic idempotency key, so a remount
   * in the meantime (the sheet closed and reopened) cannot send it twice.
   */
  if (pendingLaunch && report?.providerSessionId) setPendingLaunch(null);
  const launch = pendingLaunch && pendingLaunch.reportId === report?.id ? pendingLaunch : null;
  const canCapture = windowCapture() !== null && Boolean(report);

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) closeSheet();
      }}
    >
      <SheetContent
        className="max-w-[min(100vw,44rem)]"
        data-testid="bug-report-sheet"
        // The composer focuses itself; Radix would otherwise focus the close button.
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <div className="shrink-0 border-b border-border/70 bg-chrome px-4 py-3 pr-10">
          <div className="flex min-w-0 items-center gap-2">
            <Bug className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <SheetTitle className="text-sm font-semibold">Report a bug</SheetTitle>
            <MachinePicker own={reportMachineId} ownDocument={sheetNode === null} />
          </div>
          <SheetDescription className="mt-1 whitespace-normal">
            An agent asks what went wrong, reads this machine's logs and drafts a GitHub issue for
            you to approve. Closing this panel keeps the report.
          </SheetDescription>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="flex items-center gap-1.5 rounded-md border border-success/25 bg-success/10 px-2 py-0.5 text-[11px] text-success">
              <LockKeyhole className="size-3" aria-hidden="true" />
              Uses a report scratch folder · asks before commands by default
            </span>
            <div className="ml-auto flex items-center gap-1">
              {canCapture ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1.5 px-2 text-xs"
                  disabled={capturing}
                  onClick={() => void capture()}
                >
                  <Camera className="size-3.5" aria-hidden="true" />
                  Capture window
                </Button>
              ) : null}
              {report ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-failure"
                  onClick={() => {
                    if (confirmDiscard) void discard();
                    else setConfirmDiscard(true);
                  }}
                  onBlur={() => setConfirmDiscard(false)}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  {confirmDiscard ? "Discard report?" : "Discard"}
                </Button>
              ) : null}
            </div>
          </div>
        </div>

        {report?.filed ? (
          <FiledNotice
            url={report.filed.url}
            screenshots={report.screenshots}
            onDone={() => void discard()}
            reveal={api.revealBugReportPath}
          />
        ) : browserHandoff ? (
          <div className="shrink-0 space-y-2 border-b border-border/70 bg-sky-500/5 px-4 py-3 text-sm">
            <p className="font-medium">Finish on GitHub</p>
            <p className="text-xs text-muted-foreground">
              {browserHandoff.reason}{" "}
              {browserHandoff.opened
                ? "The new-issue page was opened on GitHub."
                : "Check existing issues on GitHub before submitting again."}
              {browserHandoff.body
                ? browserHandoff.bodyCopied
                  ? " The body was too long for the link and is on your clipboard: paste it into the description."
                  : browserHandoff.opened
                    ? " The body was too long for the link. Clipboard access failed; copy the complete body below into the description."
                    : " The complete approved body is retained below."
                : " The draft is filled in."}{" "}
              Paste the new issue's URL here once you have submitted it.
            </p>
            {!browserHandoff.opened ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  void openPageOrShowAddress(
                    `https://github.com/${BUG_REPORT_ISSUE_REPOSITORY}/issues`,
                  )
                }
              >
                Check existing issues
              </Button>
            ) : null}
            {browserHandoff.body ? (
              <textarea
                aria-label="Issue body for manual copy"
                readOnly
                value={browserHandoff.body}
                onFocus={(event) => event.currentTarget.select()}
                className="max-h-48 w-full rounded-md border border-border bg-background p-2 text-xs"
                rows={5}
              />
            ) : null}
            <div className="flex gap-2">
              <Input
                value={issueUrl}
                onChange={(event) => setIssueUrl(event.target.value)}
                placeholder="https://github.com/orkestrator-ai/orkestrator-v2/issues/…"
                className="h-8 text-xs"
                aria-label="GitHub issue URL"
              />
              <Button
                type="button"
                size="sm"
                className="h-8"
                disabled={!issueUrl.trim()}
                onClick={() => void markFiled()}
              >
                Done
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8"
                onClick={() => setBrowserHandoff(null)}
              >
                Back
              </Button>
            </div>
          </div>
        ) : draft ? (
          <div className="shrink-0 border-b border-border/70 bg-elevated/40 px-4 py-3">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <p className="text-[11px] uppercase tracking-wide text-muted-foreground">
                  Draft issue
                </p>
                <p className="truncate text-sm font-medium" title={draft.title}>
                  {draft.title}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                aria-expanded={draftExpanded}
                onClick={() => setDraftExpanded((value) => !value)}
              >
                {draftExpanded ? "Hide" : "Review"}
                <ChevronDown
                  className={`size-3.5 transition-transform ${draftExpanded ? "rotate-180" : ""}`}
                  aria-hidden="true"
                />
              </Button>
            </div>
            {draftExpanded ? (
              <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-border/60 bg-background/60 p-2 font-mono text-[11px] leading-relaxed">
                {draft.body}
              </pre>
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                className="h-7 gap-1.5 text-xs"
                disabled={filing}
                onClick={() => void file()}
              >
                {filing ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Send className="size-3.5" aria-hidden="true" />
                )}
                File issue
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1.5 text-xs"
                disabled={filing}
                onClick={() => void file("browser")}
              >
                <ExternalLink className="size-3.5" aria-hidden="true" />
                Open on GitHub instead
              </Button>
              <span className="text-[11px] text-muted-foreground">
                Public issue. Check it for anything private first.
              </span>
            </div>
          </div>
        ) : null}

        <div className="relative min-h-0 flex-1">
          {loadError ? (
            <div className="grid h-full place-items-center p-6 text-center text-sm text-failure">
              <div className="space-y-3">
                <p>{loadError}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setLoadRevision((value) => value + 1)}
                >
                  Retry
                </Button>
              </div>
            </div>
          ) : !report ? (
            <div className="grid h-full place-items-center text-sm text-muted-foreground">
              <Loader2 className="size-5 animate-spin" aria-label="Starting the bug report" />
            </div>
          ) : (
            <LazyLoadBoundary
              loadingFallback={
                <div className="grid h-full place-items-center text-sm text-muted-foreground">
                  <Loader2 className="size-5 animate-spin" aria-label="Starting the bug report" />
                </div>
              }
              renderError={(details) => <LazyLoadInlineErrorFallback {...details} />}
            >
              <AgentSessionScope scope={sheetNode === null ? null : nodeScope}>
                <LazyAgentNativeTab
                  loadingFallback={
                    <div className="grid h-full place-items-center text-sm text-muted-foreground">
                      <Loader2
                        className="size-5 animate-spin"
                        aria-label="Starting the bug report"
                      />
                    </div>
                  }
                  key={`${report.id}:${report.agent ?? "unassigned"}`}
                  tabId={report.tabId}
                  data={{
                    platform: report.agent,
                    environmentId: report.runtimeId,
                    isLocal: true,
                    ...(report.providerSessionId ? { sessionId: report.providerSessionId } : {}),
                  }}
                  isActive
                  ownsGlobalShortcuts={false}
                  coordinatorWorkspacePath={report.scratchDir}
                  availablePlatforms={BUG_REPORT_AGENTS}
                  unassignedPlaceholder="Describe what went wrong, and what you expected to happen…"
                  emptyPlatformsMessage="Bug reports use Claude Code, Codex or OpenCode. Enable one of them in Settings → Agents."
                  onAssignPlatform={report.agent ? undefined : assign}
                  {...(launch
                    ? {
                        initialPrompt: launch.prompt,
                        initialAgentModel: launch.modelId,
                        initialReasoningEffort: launch.reasoningId,
                        initialConversationMode: launch.mode,
                        initialFastMode: launch.fastMode,
                        initialExecutionProfileId: launch.executionProfileId,
                      }
                    : {})}
                />
              </AgentSessionScope>
            </LazyLoadBoundary>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** The report's agent session inside its node's scope, when that is not this document's own. */
function AgentSessionScope({ scope, children }: { scope: NodeScope | null; children: ReactNode }) {
  return scope ? <NodeScopeProvider scope={scope}>{children}</NodeScopeProvider> : children;
}

function FiledNotice({
  url,
  screenshots,
  onDone,
  reveal,
}: {
  url: string;
  screenshots: readonly string[];
  onDone: () => void;
  /** Shows a screenshot's folder, on the report's machine. */
  reveal: (path: string) => Promise<void>;
}) {
  return (
    <div className="shrink-0 space-y-2 border-b border-border/70 bg-success/5 px-4 py-3 text-sm">
      <p className="font-medium">Issue filed. Thank you!</p>
      <button
        type="button"
        className="block max-w-full truncate text-left text-xs text-sky-300 underline-offset-2 hover:underline"
        onClick={() => void openPageOrShowAddress(url)}
      >
        {url}
      </button>
      {screenshots.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          Screenshots are not attached automatically. Drag{" "}
          {screenshots.length === 1 ? "it" : `these ${screenshots.length}`} into the issue on
          GitHub.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 text-xs"
          onClick={() => void openPageOrShowAddress(url)}
        >
          <ExternalLink className="size-3.5" aria-hidden="true" />
          Open issue
        </Button>
        {screenshots.length > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 text-xs"
            onClick={() =>
              void reveal(screenshots[0]!).catch((error: unknown) =>
                toast.error("Could not show the screenshots", { description: errorText(error) }),
              )
            }
          >
            <FolderOpen className="size-3.5" aria-hidden="true" />
            Show screenshots
          </Button>
        ) : null}
        <Button type="button" size="sm" className="h-7 text-xs" onClick={onDone}>
          Done
        </Button>
      </div>
      <p className="text-[11px] text-muted-foreground">
        Done deletes the report's scratch folder, screenshots included.
      </p>
    </div>
  );
}

/**
 * The label of the machine a report runs on: `own`, or with `ownDocument`
 * this document's bound machine first.
 */
function useMachineLabel(own: string | null, ownDocument: boolean): string {
  const machines = useMachineViews();
  const machine =
    (ownDocument ? machines.find((candidate) => candidate.bound) : undefined) ??
    machines.find((candidate) => candidate.connectionId === own || candidate.backendId === own);
  // Another node with no view yet is never called this machine.
  return machine?.name ?? (ownDocument ? "This machine" : "another machine");
}

/**
 * Which machine's logs the report reads. A report runs where its sheet is
 * hosted, so choosing another machine hands the report over to that
 * machine's own sheet.
 */
function MachinePicker({ own, ownDocument }: { own: string | null; ownDocument: boolean }) {
  const machines = useMachineViews();
  const label = useMachineLabel(own, ownDocument);
  const current = useMemo(
    () =>
      (ownDocument ? machines.find((machine) => machine.bound) : undefined) ??
      machines.find((machine) => machine.connectionId === own || machine.backendId === own) ??
      null,
    [machines, own, ownDocument],
  );
  const triggerRef = useRef<HTMLButtonElement>(null);
  if (machines.length < 2) {
    return <span className="truncate text-xs text-muted-foreground">on {label}</span>;
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={triggerRef}
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 min-w-0 gap-1 px-1.5 text-xs text-muted-foreground"
          aria-label={`Machine: ${label}`}
        >
          <span className="truncate">on {label}</span>
          <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
          The agent reads the logs of the machine it runs on
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={current?.connectionId ?? ""}
          onValueChange={(connectionId) => {
            if (connectionId === current?.connectionId) return;
            const machine = machines.find((candidate) => candidate.connectionId === connectionId);
            if (machine) openBugReport(machine.connectionId);
          }}
        >
          {machines.map((machine) => (
            <DropdownMenuRadioItem
              key={machine.connectionId}
              value={machine.connectionId}
              disabled={machine.transport !== "connected" && !machine.bound}
            >
              <span className="truncate">{machine.name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
