import { useMemo } from "react";
import { toast } from "sonner";
import {
  checkFixBlockedReason,
  projectsOfGitHubRepository,
  type CheckFixEligibility,
  type GitHubCheckFixResult,
} from "@orkestrator/protocol/github-pull-request-checks";
import {
  gitHubPullRequestKey,
  type GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import { errorMessage } from "@/components/pull-requests/pull-request-shared";
import { useNodeScope } from "@/lib/node-scope/providers";
import { openBackendEnvironment } from "@/lib/open-backend-environment";
import { useProjectStore } from "@/stores/projectStore";
import { usePullRequestsStore } from "@/stores/pullRequestsStore";

const NOTICE_MS = 15_000;

/** Who else has to pull the fix, or undefined when nobody does. */
function pullNotice({ otherEnvironments }: GitHubCheckFixResult): string | undefined {
  if (otherEnvironments.length === 0) return undefined;
  const names = otherEnvironments.map((environment) => `“${environment.name}”`).join(", ");
  return otherEnvironments.length === 1
    ? `${names} also works on this branch and will need to pull the fix.`
    : `${names} also work on this branch and will need to pull the fix.`;
}

/** Re-run and "Fix with agent" for the failing checks of a pull request. */
export function usePullRequestCheckActions(ref: GitHubPullRequestRef, projectId?: string) {
  const scope = useNodeScope();
  const key = gitHubPullRequestKey(ref);
  const projects = useProjectStore((state) => state.projects);
  const { owner, repo } = ref;
  const hasProject = useMemo(
    () => projectsOfGitHubRepository({ owner, repo }, projects).length > 0,
    [owner, repo, projects],
  );
  const fixChecks = usePullRequestsStore((state) => state.fixChecks);
  const rerunFailedChecks = usePullRequestsStore((state) => state.rerunFailedChecks);
  const fixing = usePullRequestsStore((state) => state.mutations.has(`fix-checks:${key}`));
  const rerunning = usePullRequestsStore((state) => state.mutations.has(`rerun-checks:${key}`));

  const open = (result: GitHubCheckFixResult, environmentId: string) => {
    // The selection stands even when the record's read fails: the environment
    // list delivers it next.
    void openBackendEnvironment(scope, result.projectId, environmentId).catch(() => undefined);
  };

  const fix = async () => {
    const id = toast.loading(`Reading what failed on #${ref.number}…`);
    try {
      const result = await fixChecks(ref, projectId);
      const { environment } = result;
      if (result.outcome === "existing" && environment) {
        toast.info(`“${environment.name}” is already fixing this commit`, {
          id,
          duration: NOTICE_MS,
          description: "No second environment was started.",
          action: { label: "Open environment", onClick: () => open(result, environment.id) },
        });
      } else if (result.outcome === "started" && environment) {
        const description = pullNotice(result);
        toast.success(`Started “${environment.name}”`, {
          id,
          description,
          ...(description ? { duration: NOTICE_MS } : {}),
        });
        open(result, environment.id);
      } else {
        toast.info("The latest commit has no failing checks", { id });
      }
    } catch (error) {
      toast.error("Could not start an environment for these checks", {
        id,
        description: errorMessage(error, "Try again."),
      });
    }
  };

  const rerun = async () => {
    try {
      const { failures } = await rerunFailedChecks(ref);
      if (failures.length > 0) {
        toast.warning("Some failed jobs could not be re-run", {
          description: failures[0]?.message,
        });
      } else {
        toast.success("Re-running the failed jobs");
      }
    } catch (error) {
      toast.error("Could not re-run the failed jobs", {
        description: errorMessage(error, "Try again."),
      });
    }
  };

  return {
    fix,
    rerun,
    rerunning,
    /** Why Fix with agent is disabled, or null. */
    fixBlockedReason: (pull: Omit<CheckFixEligibility, "hasProject">): string | null =>
      fixing ? "Starting an environment…" : checkFixBlockedReason({ ...pull, hasProject }),
  };
}
