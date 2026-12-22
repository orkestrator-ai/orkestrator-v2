import { ChevronDown, CircleX, ExternalLink, RotateCw, Wrench } from "lucide-react";
import {
  gitHubActionsJobOf,
  isFailingCheck,
} from "@orkestrator/protocol/github-pull-request-checks";
import type {
  GitHubPullRequestCheck,
  GitHubPullRequestDetail,
  GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { usePullRequestCheckActions } from "@/hooks/usePullRequestCheckFix";
import { checksSummaryLabel } from "./pull-request-format";
import { openExternalLink } from "./pull-request-shared";

/**
 * For an item with a {@link MenuLabel}: a disabled item dims its icon and label
 * but not the reason, which has to stay readable.
 */
export const REASONED_ITEM_CLASS = "data-[disabled]:opacity-100 data-[disabled]:[&_svg]:opacity-50";

/** A menu item's label with, when it is disabled, the reason under it. */
export function MenuLabel({ label, reason }: { label: string; reason?: string | null }) {
  return (
    <span className="flex min-w-0 flex-col">
      <span className={reason ? "opacity-50" : undefined}>{label}</span>
      {reason && <span className="text-[11px] text-muted-foreground">{reason}</span>}
    </span>
  );
}

/**
 * The failing marker at the top of the pull request view: opens the failed
 * checks, "Fix with agent" and "Re-run failed jobs".
 */
export function PullRequestChecksMenu({
  pullRequest,
  projectId,
  detail,
  onShowLog,
}: {
  pullRequest: GitHubPullRequestRef;
  projectId?: string;
  detail: GitHubPullRequestDetail;
  /** Shows the end of a GitHub Actions job's log in the view. */
  onShowLog: (jobId: number) => void;
}) {
  const { fix, rerun, rerunning, fixBlockedReason } = usePullRequestCheckActions(
    pullRequest,
    projectId,
  );
  const failed = detail.checks.filter(isFailingCheck);
  const fixBlocked = fixBlockedReason(detail);
  const rerunBlocked = rerunning
    ? "Starting the jobs…"
    : !failed.some((check) => gitHubActionsJobOf(pullRequest, check))
      ? "Only GitHub Actions jobs can be re-run here."
      : !detail.viewerPermissions.canWrite
        ? "You need write access to the repository."
        : null;
  const show = (check: GitHubPullRequestCheck) => {
    const jobId = gitHubActionsJobOf(pullRequest, check)?.jobId;
    if (jobId) onShowLog(jobId);
    else if (check.detailsUrl) openExternalLink(check.detailsUrl);
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        data-testid="checks-summary"
        aria-label={`${checksSummaryLabel(detail.checks, detail.checksState)}: show failed checks and actions`}
        className="flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-failure transition-colors hover:bg-hover/50 focus-hairline data-[state=open]:bg-hover/50"
      >
        <CircleX className="size-3.5" />
        <span className="whitespace-nowrap">
          {checksSummaryLabel(detail.checks, detail.checksState)}
        </span>
        <ChevronDown className="size-3" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-80 max-w-[calc(100vw-1rem)]"
        data-testid="failed-checks-menu"
      >
        <DropdownMenuLabel className="text-xs text-muted-foreground">
          Failed checks
        </DropdownMenuLabel>
        {/* The actions below stay in view however many checks failed. */}
        <DropdownMenuGroup className="max-h-60 overflow-y-auto">
          {failed.map((check, index) => {
            const job = gitHubActionsJobOf(pullRequest, check);
            return (
              <DropdownMenuItem
                key={`${check.detailsUrl ?? check.name}:${index}`}
                disabled={!job?.jobId && !check.detailsUrl}
                onSelect={() => show(check)}
              >
                <CircleX className="text-failure" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate" title={check.name}>
                    {check.name}
                  </span>
                  {(check.summary || check.context) && (
                    <span
                      className="truncate text-[11px] text-muted-foreground"
                      title={check.summary || check.context}
                    >
                      {check.summary || check.context}
                    </span>
                  )}
                </span>
                {!job?.jobId && check.detailsUrl && (
                  <ExternalLink className="size-3.5" aria-label="Opens in the browser" />
                )}
              </DropdownMenuItem>
            );
          })}
          {failed.length === 0 && (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">
              GitHub didn’t say which checks failed.
            </p>
          )}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className={REASONED_ITEM_CLASS}
          disabled={fixBlocked !== null}
          onSelect={() => void fix()}
        >
          <Wrench />
          <MenuLabel label="Fix with agent" reason={fixBlocked} />
        </DropdownMenuItem>
        <DropdownMenuItem
          className={REASONED_ITEM_CLASS}
          disabled={rerunBlocked !== null}
          onSelect={() => void rerun()}
        >
          <RotateCw />
          <MenuLabel label="Re-run failed jobs" reason={rerunBlocked} />
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
