import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpDown,
  CircleCheck,
  CircleDot,
  GitCommitHorizontal,
  MessageSquare,
} from "lucide-react";
import {
  GITHUB_NOT_FOUND_MESSAGE_PREFIX,
  gitHubPullRequestKey,
  gitHubPullRequestUrl,
  sameNumberInProjectRepository,
  type GitHubPullRequestDetail,
  type GitHubPullRequestRef,
  type GitHubPullRequestState,
  type GitHubPullRequestViewTab,
} from "@orkestrator/protocol/github-pull-requests";
import { gitHubRepositoryOf } from "@orkestrator/protocol/github-repository";
import { SegmentedSelector } from "@/components/ui/segmented-selector";
import {
  usePullRequestDetail,
  usePullRequestFiles,
  usePullRequestTimeline,
  useStablePullRequestRef,
} from "@/hooks/usePullRequestData";
import { openInBrowser } from "@/lib/backend";
import { settlePullRequestFallback } from "@/lib/pull-request-load-fallback";
import { usePullRequestOpener } from "@/lib/pull-request-opener";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useNodeScope } from "@/lib/node-scope/providers";
import { useProjectStore } from "@/stores/projectStore";
import { pullRequestsStore, resourceKey, usePullRequestsStore } from "@/stores/pullRequestsStore";
import { PullRequestChecksMenu } from "./PullRequestChecksMenu";
import { PullRequestCodeTab } from "./PullRequestCodeTab";
import { PullRequestHeader } from "./PullRequestHeader";
import { PullRequestSummaryTab, type SortOrder } from "./PullRequestSummaryTab";
import { PullRequestTimelineTab } from "./PullRequestTimelineTab";
import { checksSummaryLabel, tallyChecks } from "./pull-request-format";
import { ErrorNotice, SkeletonLines } from "./pull-request-shared";

export interface PullRequestViewProps {
  pullRequest: GitHubPullRequestRef;
  projectId?: string;
  initialView?: GitHubPullRequestViewTab;
  layout: "sidebar" | "page";
  /** Host buttons (expand-to-main-area / move-to-sidebar) rendered top-right next to the ⋯ menu. */
  headerActions?: ReactNode;
  /** Polling only runs while active (visible). Default true. */
  active?: boolean;
  /** Called when the view learns the PR title/state, so hosts can label their tab. */
  onSummaryLoaded?: (summary: {
    title: string;
    state: GitHubPullRequestState;
    isDraft: boolean;
  }) => void;
  className?: string;
}

const TAB_OPTIONS: { value: GitHubPullRequestViewTab; label: string }[] = [
  { value: "summary", label: "Summary" },
  { value: "timeline", label: "Timeline" },
  { value: "code", label: "Code" },
];

function hasFailingChecks({ checks, checksState }: GitHubPullRequestDetail): boolean {
  return tallyChecks(checks).failed > 0 || (checks.length === 0 && checksState === "failure");
}

/** The checks of a pull request without failures; those get their own menu. */
function ChecksContext({ detail }: { detail: GitHubPullRequestDetail }) {
  const tally = tallyChecks(detail.checks);
  const label = checksSummaryLabel(detail.checks, detail.checksState);
  const icon =
    tally.pending > 0 || (tally.total === 0 && detail.checksState === "pending") ? (
      <CircleDot className="size-3.5 text-amber-400" />
    ) : tally.total > 0 || detail.checksState === "success" ? (
      <CircleCheck className="size-3.5 text-success" />
    ) : null;
  return (
    <span className="flex items-center gap-1.5 truncate" data-testid="checks-summary">
      {icon}
      <span className="truncate">{label}</span>
    </span>
  );
}

function OrderToggle({
  order,
  onChange,
}: {
  order: SortOrder;
  onChange: (order: SortOrder) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onChange(order === "newest" ? "oldest" : "newest")}
      className="flex shrink-0 items-center gap-1 hover:text-foreground"
    >
      <ArrowUpDown className="size-3" />
      {order === "newest" ? "Newest first" : "Oldest first"}
    </button>
  );
}

/**
 * What the link probably meant when GitHub has no such pull request: the same
 * number in this project's own repository, which an agent can name under the
 * wrong owner. `pending` while the projects that decide it are still loading,
 * so an unloaded store is not read as "no suggestion"; a failed load decides.
 */
function useProjectPullRequestSuggestion(
  ref: GitHubPullRequestRef,
  projectId: string | undefined,
  error: string | undefined,
): { suggestion: GitHubPullRequestRef | null; pending: boolean } {
  const gitUrl = useProjectStore(
    (state) => state.projects.find((project) => project.id === projectId)?.gitUrl,
  );
  const projectsUnknown = useProjectStore((state) => !state.hasLoaded && !state.error);
  const notFound = error?.startsWith(GITHUB_NOT_FOUND_MESSAGE_PREFIX) === true;
  const suggestion = useMemo(() => {
    if (!notFound) return null;
    const repository = gitHubRepositoryOf(gitUrl);
    return repository ? sameNumberInProjectRepository(ref, repository) : null;
  }, [notFound, gitUrl, ref]);
  return {
    suggestion,
    pending: notFound && projectId !== undefined && gitUrl === undefined && projectsUnknown,
  };
}

export function PullRequestView({
  pullRequest,
  projectId,
  initialView = "summary",
  layout,
  headerActions,
  active = true,
  onSummaryLoaded,
  className,
}: PullRequestViewProps) {
  const ref = useStablePullRequestRef(pullRequest);
  const [tab, setTab] = useState<GitHubPullRequestViewTab>(initialView);
  const [visited, setVisited] = useState(() => new Set<GitHubPullRequestViewTab>([initialView]));
  const [timelineOrder, setTimelineOrder] = useState<SortOrder>("newest");
  const [revealLog, setRevealLog] = useState<{ jobId: number } | null>(null);
  const { detail, loading, error, reload } = usePullRequestDetail(ref, active);
  const { suggestion, pending: suggestionPending } = useProjectPullRequestSuggestion(
    ref,
    projectId,
    detail ? undefined : error,
  );
  const openPullRequest = usePullRequestOpener();
  const pullRequests = useNodeScope().store(pullRequestsStore);
  useEffect(() => {
    // Activation starts its load in the hook's earlier effect. Read the
    // authoritative snapshot, not this render's possibly cached failure.
    const state = pullRequests.getState();
    if (
      !active ||
      state.loading.has(resourceKey("detail", gitHubPullRequestKey(ref))) ||
      loading ||
      suggestionPending ||
      (!detail && !error)
    )
      return;
    // With a suggestion the notice offers the way on, so the browser is not
    // sent to a page that GitHub would also answer with "not found".
    void settlePullRequestFallback(ref, !detail && Boolean(error) && !suggestion).catch(() =>
      toast.error("Could not open the link"),
    );
  }, [ref, detail, error, loading, active, pullRequests, suggestion, suggestionPending]);
  const timeline = usePullRequestTimeline(ref, visited.has("timeline"));
  const files = usePullRequestFiles(ref, visited.has("code"));
  const refreshAll = usePullRequestsStore((state) => state.refreshAll);

  const selectTab = (next: GitHubPullRequestViewTab) => {
    setRevealLog(null);
    setTab(next);
    setVisited((current) => (current.has(next) ? current : new Set(current).add(next)));
  };

  // A host re-targeting the same view (e.g. a deep link to /files) switches tab.
  const lastInitialView = useRef(initialView);
  useEffect(() => {
    if (lastInitialView.current === initialView) return;
    lastInitialView.current = initialView;
    setTab(initialView);
    setVisited((current) => new Set(current).add(initialView));
  }, [initialView]);

  const onSummaryLoadedRef = useRef(onSummaryLoaded);
  useEffect(() => {
    onSummaryLoadedRef.current = onSummaryLoaded;
  });
  const title = detail?.title;
  const state = detail?.state;
  const isDraft = detail?.isDraft;
  useEffect(() => {
    if (title === undefined || state === undefined || isDraft === undefined) return;
    onSummaryLoadedRef.current?.({ title, state, isDraft });
  }, [title, state, isDraft]);

  // When GitHub reports a new update or head commit, refresh what is loaded.
  const signature = detail ? `${detail.updatedAt}|${detail.headSha}` : null;
  const lastSignature = useRef(signature);
  useEffect(() => {
    if (!signature) return;
    const previous = lastSignature.current;
    lastSignature.current = signature;
    if (!previous || previous === signature) return;
    const store = pullRequests.getState();
    const key = gitHubPullRequestKey(ref);
    if (store.timelines.has(key)) void store.loadTimeline(ref);
    if (store.files.has(key)) void store.loadFiles(ref);
  }, [pullRequests, ref, signature]);

  const pageWidth = layout === "page" ? "mx-auto w-full max-w-5xl" : "w-full";
  const codeFills = tab === "code" && Boolean(detail) && Boolean(files.files);

  const openSuggestion = (target: GitHubPullRequestRef) => {
    if (openPullRequest(target, tab)) return;
    void openInBrowser(gitHubPullRequestUrl(target)).catch(() =>
      toast.error("Could not open the link"),
    );
  };

  let body: ReactNode;
  if (!detail) {
    body =
      error && !loading && suggestion ? (
        <ErrorNotice
          message={`GitHub could not find #${ref.number} in ${ref.owner}/${ref.repo}. This project's repository is ${suggestion.owner}/${suggestion.repo}, so the link probably names the wrong owner.`}
          action={{
            label: `Open #${suggestion.number} in ${suggestion.owner}/${suggestion.repo}`,
            onClick: () => openSuggestion(suggestion),
          }}
          // The message quotes repository names and a number ("token-service", #401).
          credentialHint={false}
          onRetry={() => void reload()}
        />
      ) : error && !loading ? (
        <ErrorNotice message={error} onRetry={() => void reload()} />
      ) : (
        <SkeletonLines lines={6} />
      );
  } else if (tab === "summary") {
    body = <PullRequestSummaryTab pullRequest={ref} detail={detail} revealLog={revealLog} />;
  } else if (tab === "timeline") {
    body = timeline.timeline ? (
      <PullRequestTimelineTab
        pullRequest={ref}
        timeline={timeline.timeline}
        order={timelineOrder}
      />
    ) : timeline.error ? (
      <ErrorNotice
        message={timeline.error}
        onRetry={() => void timeline.reload()}
        retrying={timeline.loading}
      />
    ) : (
      <SkeletonLines lines={8} />
    );
  } else {
    body = files.files ? (
      <PullRequestCodeTab
        key={gitHubPullRequestKey(ref)}
        pullRequest={ref}
        files={files.files}
        canComment
      />
    ) : files.error ? (
      <ErrorNotice
        message={files.error}
        onRetry={() => void files.reload()}
        retrying={files.loading}
      />
    ) : (
      <SkeletonLines lines={8} />
    );
  }

  const staleError =
    detail && error ? (
      <ErrorNotice
        className="mb-3 py-2 text-xs"
        message={error}
        onRetry={() => void reload()}
        retrying={loading}
      />
    ) : null;
  const tabStaleError =
    tab === "timeline" && timeline.timeline && timeline.error
      ? { message: timeline.error, retry: timeline.reload, loading: timeline.loading }
      : tab === "code" && files.files && files.error
        ? { message: files.error, retry: files.reload, loading: files.loading }
        : null;

  return (
    <div
      data-testid="pull-request-view"
      data-layout={layout}
      className={cn("flex h-full min-h-0 flex-col bg-background", className)}
    >
      <div className="shrink-0 border-b border-border/60">
        <div className={pageWidth}>
          <PullRequestHeader
            pullRequest={ref}
            projectId={projectId}
            detail={detail}
            layout={layout}
            view={tab}
            headerActions={headerActions}
            refreshing={loading && Boolean(detail)}
            onRefresh={() => void refreshAll(ref)}
          />
        </div>
      </div>
      <div className="shrink-0 border-b border-border/60">
        <div className={cn("flex items-center gap-3 px-4 py-2", pageWidth)}>
          <SegmentedSelector
            semantics="tabs"
            ariaLabel="Pull request sections"
            value={tab}
            options={TAB_OPTIONS}
            onValueChange={selectTab}
            buttonClassName="h-7 px-2.5 text-xs"
          />
          <div className="ml-auto flex min-w-0 items-center gap-3 text-xs text-muted-foreground">
            {detail && hasFailingChecks(detail) ? (
              <PullRequestChecksMenu
                pullRequest={ref}
                projectId={projectId}
                detail={detail}
                onShowLog={(jobId) => {
                  selectTab("summary");
                  setRevealLog({ jobId });
                }}
              />
            ) : (
              detail && tab === "summary" && <ChecksContext detail={detail} />
            )}
            {detail && tab === "timeline" && (
              <>
                <span className="flex items-center gap-1" title="Comments">
                  <MessageSquare className="size-3.5" />
                  {detail.commentsCount}
                </span>
                <span className="flex items-center gap-1" title="Commits">
                  <GitCommitHorizontal className="size-3.5" />
                  {detail.commitsCount}
                </span>
                <OrderToggle order={timelineOrder} onChange={setTimelineOrder} />
              </>
            )}
          </div>
        </div>
      </div>
      <div
        role="tabpanel"
        aria-label={tab}
        className={cn(
          "min-h-0 flex-1",
          // The code tab scrolls its file tree and diffs on their own.
          codeFills ? "flex flex-col overflow-hidden" : "overflow-y-auto",
        )}
      >
        <div
          className={cn(
            pageWidth,
            codeFills
              ? "flex min-h-0 flex-1 flex-col"
              : tab === "code" && detail
                ? "pb-6"
                : "px-4 py-3 pb-6",
          )}
        >
          {tab === "code" && detail ? (
            <>
              {(staleError || tabStaleError) && (
                <div className="shrink-0 px-4 pt-3">
                  {staleError}
                  {tabStaleError && (
                    <ErrorNotice
                      className="py-2 text-xs"
                      message={tabStaleError.message}
                      onRetry={() => void tabStaleError.retry()}
                      retrying={tabStaleError.loading}
                    />
                  )}
                </div>
              )}
              {files.files ? body : <div className="px-4 py-3">{body}</div>}
            </>
          ) : (
            <>
              {staleError}
              {tabStaleError && (
                <ErrorNotice
                  className="mb-3 py-2 text-xs"
                  message={tabStaleError.message}
                  onRetry={() => void tabStaleError.retry()}
                  retrying={tabStaleError.loading}
                />
              )}
              {body}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
