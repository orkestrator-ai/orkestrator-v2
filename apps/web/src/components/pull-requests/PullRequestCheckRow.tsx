import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  ChevronRight,
  CircleCheck,
  CircleDot,
  CircleMinus,
  CircleX,
  ExternalLink,
} from "lucide-react";
import {
  gitHubActionsJobOf,
  isFailingCheck,
  type GitHubFailedCheckLog,
} from "@orkestrator/protocol/github-pull-request-checks";
import type {
  GitHubPullRequestCheck,
  GitHubPullRequestCheckConclusion,
  GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import { Button } from "@/components/ui/button";
import { useScopeApi } from "@/hooks/useScopeBackend";
import * as githubPullRequests from "@/lib/backend/github-pull-requests";
import { cn } from "@/lib/utils";
import { ErrorNotice, SkeletonLines, errorMessage, openExternalLink } from "./pull-request-shared";

export function CheckConclusionIcon({
  conclusion,
  className,
}: {
  conclusion: GitHubPullRequestCheckConclusion;
  className?: string;
}) {
  const base = cn("size-3.5 shrink-0", className);
  switch (conclusion) {
    case "success":
      return <CircleCheck className={cn(base, "text-success")} aria-label="Passed" />;
    case "failure":
    case "timed-out":
    case "action-required":
    case "cancelled":
      return <CircleX className={cn(base, "text-failure")} aria-label="Failed" />;
    case "pending":
      return <CircleDot className={cn(base, "text-amber-400")} aria-label="Pending" />;
    case "skipped":
    case "neutral":
    case "stale":
      return <CircleMinus className={cn(base, "text-muted-foreground")} aria-label="Skipped" />;
  }
}

function LogText({ text, name }: { text: string; name: string }) {
  const ref = useRef<HTMLPreElement>(null);
  // The failure is at the end.
  useLayoutEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text]);
  return (
    <pre
      ref={ref}
      tabIndex={0}
      aria-label={`End of the log of ${name}`}
      className="max-h-80 overflow-auto rounded-md border border-border/60 bg-black/30 p-2 font-mono text-[11px] leading-relaxed whitespace-pre text-foreground/90 focus-hairline"
    >
      {text}
    </pre>
  );
}

/** The failed steps, annotations and end of the log of one GitHub Actions job. */
function FailedCheckLog({
  pullRequest,
  headSha,
  jobId,
  runId,
  name,
  fallbackUrl,
}: {
  pullRequest: GitHubPullRequestRef;
  headSha: string;
  jobId: number;
  runId: number;
  name: string;
  fallbackUrl: string;
}) {
  const backend = useScopeApi(githubPullRequests.createGithubPullRequestsApi, githubPullRequests);
  const { owner, repo } = pullRequest;
  const [log, setLog] = useState<GitHubFailedCheckLog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [reading, setReading] = useState(true);
  useEffect(() => {
    let current = true;
    backend
      .getGitHubFailedCheckLog({ owner, repo }, { jobId, runId, headSha })
      .then(
        (value) => {
          if (!current) return;
          setLog(value);
          setError(null);
        },
        (reason: unknown) => {
          if (current) setError(errorMessage(reason, "Could not read this log."));
        },
      )
      .finally(() => {
        if (current) setReading(false);
      });
    return () => {
      current = false;
    };
  }, [backend, owner, repo, jobId, runId, headSha, attempt]);
  const retry = useCallback(() => {
    setReading(true);
    setAttempt((value) => value + 1);
  }, []);

  const problem = error ?? log?.unavailableReason ?? null;
  return (
    <div className="space-y-2 pt-1 pr-1.5 pb-2 pl-7 text-xs" data-testid="failed-check-log">
      {!log && !error && (
        <div role="status" aria-label={`Loading the log of ${name}`}>
          <SkeletonLines lines={4} />
        </div>
      )}
      {log && log.failedSteps.length > 0 && (
        <p>
          <span className="text-muted-foreground">
            {log.failedSteps.length === 1 ? "Failed step: " : "Failed steps: "}
          </span>
          <span className="break-words text-foreground">{log.failedSteps.join(", ")}</span>
        </p>
      )}
      {log && log.annotations.length > 0 && (
        <ul className="space-y-1">
          {log.annotations.map((annotation, index) => (
            <li key={index} className="break-words whitespace-pre-wrap text-foreground/90">
              {annotation.path && (
                <span className="font-mono text-[11px] text-muted-foreground">
                  {annotation.path}
                  {annotation.line ? `:${annotation.line}` : ""}{" "}
                </span>
              )}
              {annotation.message}
            </li>
          ))}
        </ul>
      )}
      {log?.log !== undefined && (
        <>
          {log.truncated && (
            <p className="text-[11px] text-muted-foreground">
              Only the end of the failed steps is shown.
            </p>
          )}
          <LogText text={log.log} name={name} />
        </>
      )}
      {problem && (
        <ErrorNotice className="p-2 text-xs" message={problem} onRetry={retry} retrying={reading} />
      )}
      <Button
        variant="link"
        size="sm"
        className="h-auto p-0 text-xs has-[>svg]:px-0"
        onClick={() => openExternalLink(log?.htmlUrl || fallbackUrl)}
      >
        <ExternalLink className="size-3" />
        Open the full log on GitHub
      </Button>
    </div>
  );
}

/**
 * One check of the head commit. A failed GitHub Actions check opens to the end
 * of its log; every other check is its link.
 */
export function PullRequestCheckRow({
  pullRequest,
  headSha,
  check,
  reveal,
}: {
  pullRequest: GitHubPullRequestRef;
  /** The commit the check is on. */
  headSha: string;
  check: GitHubPullRequestCheck;
  /** A request to show this check's log; a new object asks again. */
  reveal?: object | null;
}) {
  const failing = isFailingCheck(check);
  const job = failing ? gitHubActionsJobOf(pullRequest, check) : null;
  const jobId = job?.jobId;
  const [open, setOpen] = useState(Boolean(reveal));
  const [shownReveal, setShownReveal] = useState(reveal);
  if (reveal !== shownReveal) {
    setShownReveal(reveal);
    if (reveal) setOpen(true);
  }
  const rowRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (reveal) rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [reveal]);
  const contentId = useId();

  const label = (
    <>
      <CheckConclusionIcon conclusion={check.conclusion} />
      <span className="min-w-0 flex-1">
        <span className="block truncate" title={check.summary || check.name}>
          <span className="text-foreground">{check.name}</span>
          {check.context && check.context !== check.name && (
            <span className="text-muted-foreground"> · {check.context}</span>
          )}
        </span>
        {failing && check.summary && (
          <span className="block truncate text-[11px] text-muted-foreground" title={check.summary}>
            {check.summary}
          </span>
        )}
      </span>
    </>
  );

  return (
    <li ref={rowRef}>
      <div className="flex items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-muted/40">
        {jobId ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? contentId : undefined}
            onClick={() => setOpen(!open)}
            className="flex min-w-0 flex-1 items-center gap-2 rounded text-left focus-hairline"
          >
            {label}
            <ChevronRight
              className={cn(
                "size-3 shrink-0 text-muted-foreground transition-transform",
                open && "rotate-90",
              )}
            />
          </button>
        ) : (
          label
        )}
        {check.detailsUrl && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-6"
            aria-label={`Open details for ${check.name}`}
            onClick={() => openExternalLink(check.detailsUrl!)}
          >
            <ExternalLink className="size-3" />
          </Button>
        )}
      </div>
      {job && jobId && open && (
        <div id={contentId}>
          <FailedCheckLog
            pullRequest={pullRequest}
            headSha={headSha}
            jobId={jobId}
            runId={job.runId}
            name={check.name}
            fallbackUrl={check.detailsUrl ?? ""}
          />
        </div>
      )}
    </li>
  );
}
