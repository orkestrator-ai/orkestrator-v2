import type { ComponentProps } from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { LazyLoadBoundary, LazyLoadInlineErrorFallback } from "@/components/LazyLoadBoundary";
import { Skeleton } from "@/components/ui/skeleton";
import type { GitHubCliSetup as GitHubCliSetupType } from "./GitHubCliSetup";

const GitHubCliSetup = lazyWithPreload(
  async () => (await import("@/components/layout/shell-features")).GitHubCliSetup,
);

/** Fetches the GitHub CLI sign-in panel ahead of its first showing (plan items 1001, 3003). */
export function preloadGitHubCliSetup(): Promise<unknown> {
  return GitHubCliSetup.preload();
}

/**
 * The GitHub CLI sign-in panel inside the "Sign in to GitHub" reminder,
 * loaded when the reminder shows rather than with the shell (plan item 3003,
 * LA-7). The reminder's own title, text and buttons render at once; this
 * part shows a placeholder of its size until its code arrives.
 */
export function LazyGitHubCliSetup(props: ComponentProps<typeof GitHubCliSetupType>) {
  return (
    <div className="relative">
      <LazyLoadBoundary
        loadingFallback={
          <div role="status" aria-label="Loading GitHub sign-in" className="flex flex-col gap-2">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-9 w-40" />
          </div>
        }
        renderError={(details) => <LazyLoadInlineErrorFallback {...details} inFlow />}
      >
        <GitHubCliSetup {...props} />
      </LazyLoadBoundary>
    </div>
  );
}
