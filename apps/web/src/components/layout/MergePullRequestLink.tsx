import { ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { openPullRequestUrl } from "@/lib/pull-request-opener";

/** The pull request a merge question is about. */
export interface MergePullRequest {
  url: string;
  /** Absent until the PR monitor has read it. */
  title?: string | null;
}

/**
 * Names the pull request a merge would act on, as a link to its page on
 * GitHub. It always opens the browser, never the files panel: the merge
 * window stays open in front of the app, so a panel would open behind it.
 */
export function MergePullRequestLink({ pullRequest }: { pullRequest: MergePullRequest }) {
  const number = pullRequest.url.match(/\/pull\/(\d+)/)?.[1];
  const label = [number ? `#${number}` : "Pull request", pullRequest.title?.trim()]
    .filter(Boolean)
    .join(" ");
  return (
    <p className="min-w-0 text-sm [overflow-wrap:anywhere]">
      <a
        href={pullRequest.url}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="merge-pull-request-link"
        className="rounded-sm font-medium text-blue-400 hover:underline"
        onClick={(event) => {
          // The desktop window refuses new windows, so the shell opens the page.
          event.preventDefault();
          void openPullRequestUrl(pullRequest.url, { external: true }).catch(() =>
            toast.error("Could not open the pull request"),
          );
        }}
      >
        {label}
        <span className="sr-only"> (opens the pull request on GitHub)</span>
        {/* The no-break space keeps the icon on the last word's line. */}
        {"\u00a0"}
        <ExternalLink className="inline size-3.5 align-[-0.125em]" aria-hidden />
      </a>
    </p>
  );
}
