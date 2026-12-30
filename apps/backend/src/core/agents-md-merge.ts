/**
 * Merges the pull request of an approved AGENTS.md proposal, when the user
 * approved the merge as well. Runs on the machine that holds the project copy,
 * with its GitHub credential, right after `agents-md-pr.ts` opened it.
 *
 * The permission covers exactly what the user read: the commit on the
 * request's branch has to be the approved change and nothing else
 * (`findApprovedCommit`) and the very commit Orkestrator pushed, GitHub has to
 * show that commit as the pull request's head on the same base branch, and the
 * merge request pins it. Without a record of that commit nothing merges. The
 * project's Authorized merge setting is about a coordinator's own merges and is
 * not read.
 *
 * GitHub's own rules always hold: a conflict, a requested change, branch
 * protection or a missing permission refuses. "Require checks to pass" of this
 * machine says whether GitHub's checks hold the merge too.
 *
 * One call is one attempt, and it may be repeated: a pull request that is
 * merged already, by a call whose answer was lost for example, answers
 * `merged` if it held the approved commit. Whoever holds the approval asks
 * again while the answer is `waiting` (`nodes/agents-md-update.ts`).
 */
import type { AgentsMdChange } from "@orkestrator/protocol/agents-md-orkestrator";
import {
  parseGitHubPullRequestLink,
  type GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import { createLogger } from "@orkestrator/protocol/logger";
import {
  AgentsMdPrError,
  agentsMdBranchName,
  defaultAgentsMdPrDependencies,
  findApprovedCommit,
  readRecordedCommit,
  type AgentsMdPrDependencies,
} from "./agents-md-pr.js";
import {
  refreshMonitoredPullRequest,
  withGitHubToken,
  type CommandContext,
} from "./commands/index.js";
import {
  ChecksUnsettledError,
  GitHubApiError,
  mergeChecksOf,
  mergeGitHubPullRequest,
  mergeHoldOf,
  quoteChecks,
  readPullRequestEnding,
  readReadyMerge,
  readUnmetRequiredChecks,
  recheckMergeReviews,
  requiredChecksMessage,
  sanitizeGitHubError,
  verifyMergeCandidate,
  type GitHubFetch,
} from "./git/index.js";
import { CommandFailedError } from "./shell.js";

const log = createLogger("coordinator");

/**
 * How long checks may still have to appear after the push and after the pull
 * request was opened, which starts checks of its own. Until then no checks
 * reads like a repository that has none. A check branch protection requires
 * gets as long after another one ended; any other one has the shorter
 * `CHECKS_SETTLE_MS` of every merge.
 */
export const CHECKS_APPEAR_MS = 2 * 60_000;
/** GitHub computes whether a new pull request can merge; it is usually quick. */
const PENDING_RETRY_MS = 2_000;
const PENDING_RETRIES = 5;

export interface AgentsMdMergeResult {
  status: "merged" | "waiting" | "refused";
  /** `waiting`: for GitHub's checks, or for GitHub or `origin` to answer. */
  waitingFor?: "checks" | "github";
  reason?: string;
  /**
   * `refused`: what became of the pull request, when GitHub said so. `merged`
   * is somebody else's merge of something other than the approved change.
   */
  pullRequest?: "open" | "closed" | "merged";
  /** The approved commit, once it was found on the branch. */
  headSha?: string;
  /** The merge commit. */
  mergeSha?: string;
}

export interface AgentsMdMergeInput {
  root: string;
  /** The branch the user approved the merge into; no other one is merged into. */
  baseBranch: string;
  /** The request's key, which names the branch. */
  key: string;
  changes: AgentsMdChange[];
  url: string;
  /**
   * The commit the opening step pushed; another one never merges. Absent when
   * its answer was lost: this machine's own record of the push decides then.
   */
  headSha?: string;
  deps?: AgentsMdPrDependencies;
  fetchImpl?: GitHubFetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Not a refusal: something was still moving, so the next attempt decides. */
class Unsettled extends Error {}

const waiting = (waitingFor: "checks" | "github", reason: string): AgentsMdMergeResult => ({
  status: "waiting",
  waitingFor,
  reason,
});
const refused = (
  reason: string,
  pullRequest?: AgentsMdMergeResult["pullRequest"],
): AgentsMdMergeResult => ({
  status: "refused",
  reason,
  ...(pullRequest ? { pullRequest } : {}),
});

const retargeted = (baseRef: string, approved: string): AgentsMdMergeResult =>
  refused(`The pull request targets ${baseRef} now, not ${approved}.`, "open");

/** GitHub did not answer, or answered that something changed under the merge. */
function isTransient(error: unknown): boolean {
  // A local Git command that failed says nothing about the pull request.
  if (error instanceof Unsettled || error instanceof CommandFailedError) return true;
  if (!(error instanceof GitHubApiError)) return false;
  if (error.code === "network" || error.code === "rate-limit") return true;
  if (error.code !== "github") return false;
  return (
    error.status === undefined ||
    error.status >= 500 ||
    error.status === 409 ||
    // "Base branch was modified. Review and try the merge again."
    (error.status === 405 && /base branch was modified/i.test(error.detail ?? ""))
  );
}

/** One merge attempt per request at a time; a concurrent call shares it. */
export function mergeAgentsMdPullRequest(
  context: CommandContext,
  input: AgentsMdMergeInput,
): Promise<AgentsMdMergeResult> {
  return context.runtime.coordinatorRequests.joinAgentsMdMerge(input.key, async () => {
    const ref = parseGitHubPullRequestLink(input.url);
    if (!ref) return refused("Its address is not a GitHub pull request.");
    try {
      return await withGitHubToken(context, (token) => {
        const ending = endingReader(context, input, ref, token);
        const attempt = async (): Promise<AgentsMdMergeResult> => {
          let result: AgentsMdMergeResult;
          try {
            result = await mergeOnce(context, input, ref, token, ending);
          } catch (error) {
            const reason = sanitizeGitHubError(error, token);
            result = isTransient(error) ? waiting("github", reason) : refused(reason);
          }
          if (result.status !== "refused" || result.pullRequest) return result;
          // Somebody may have closed or merged it while this attempt ran.
          const state = await ending().catch(() => undefined);
          if (state === undefined) return result;
          return state ?? { ...result, pullRequest: "open" };
        };
        // Ready merges of one repository run one after another.
        return context.mergeDecisions?.lanes.run(`${ref.owner}/${ref.repo}`, attempt) ?? attempt();
      });
    } catch (error) {
      // No usable GitHub credential on this machine.
      return refused(error instanceof Error ? error.message : String(error));
    }
  });
}

const depsOf = (context: CommandContext, input: AgentsMdMergeInput): AgentsMdPrDependencies =>
  input.deps ?? defaultAgentsMdPrDependencies(context.storage, context.runtime.gitHubCli);

/** The commit Orkestrator pushed for the request, or null when nothing says which. */
const approvedCommit = async (
  context: CommandContext,
  input: AgentsMdMergeInput,
): Promise<string | null> =>
  input.headSha ??
  (await readRecordedCommit({ root: input.root, key: input.key, deps: depsOf(context, input) }));

/** The answer for a pull request that ended or left the approved base branch, or null. */
type EndingReader = () => Promise<AgentsMdMergeResult | null>;

/** A merge counts only for the approved commit on the approved base branch, whoever made it. */
function endingReader(
  context: CommandContext,
  input: AgentsMdMergeInput,
  ref: GitHubPullRequestRef,
  token: string,
): EndingReader {
  return async () => {
    const ending = await readPullRequestEnding(token, ref, {
      fetchImpl: input.fetchImpl,
      cache: null,
    });
    // Said before anything GitHub finds wrong with a merge into the other branch.
    if (ending.state === "open")
      return ending.baseRef && ending.baseRef !== input.baseBranch
        ? retargeted(ending.baseRef, input.baseBranch)
        : null;
    if (ending.state === "unconfirmed")
      return waiting("github", "GitHub does not name the merge commit yet.");
    if (ending.state === "closed") return refused("It was closed without merging.", "closed");
    void refreshMonitoredPullRequest(ref, context);
    const approved = await approvedCommit(context, input);
    if (!approved)
      return refused(
        "Orkestrator has no record of the commit it pushed, so it cannot tell whether this is what you approved.",
        "merged",
      );
    if (ending.headSha !== approved)
      return refused("It held another commit than the approved one.", "merged");
    if (ending.baseRef !== input.baseBranch)
      return refused(`It was merged into ${ending.baseRef}, not ${input.baseBranch}.`, "merged");
    return { status: "merged", mergeSha: ending.sha };
  };
}

async function mergeOnce(
  context: CommandContext,
  input: AgentsMdMergeInput,
  ref: GitHubPullRequestRef,
  token: string,
  ending: EndingReader,
): Promise<AgentsMdMergeResult> {
  const options = { fetchImpl: input.fetchImpl, cache: null };
  const deps = depsOf(context, input);

  // First, because GitHub may have deleted the branch with the merge.
  const earlier = await ending();
  if (earlier) return earlier;

  const approved = await approvedCommit(context, input);
  if (!approved)
    return refused(
      "Orkestrator has no record of the commit it pushed, so it cannot tell whether this is what you approved.",
    );
  let headSha: string | null;
  try {
    headSha = await findApprovedCommit({
      root: input.root,
      baseBranch: input.baseBranch,
      key: input.key,
      changes: input.changes,
      deps,
    });
  } catch (error) {
    if (error instanceof AgentsMdPrError && error.code === "fetch-failed")
      return waiting("github", error.message);
    throw error;
  }
  const branch = agentsMdBranchName(input.key);
  if (!headSha) return refused(`Its branch ${branch} is gone.`);
  if (approved !== headSha) return refused(`Branch ${branch} no longer holds the approved commit.`);
  return {
    ...(await mergeApproved({
      context,
      input,
      ref,
      token,
      options,
      branch,
      headSha,
      deps,
      ending,
    })),
    headSha,
  };
}

async function mergeApproved(at: {
  context: CommandContext;
  input: AgentsMdMergeInput;
  ref: GitHubPullRequestRef;
  token: string;
  options: { fetchImpl?: GitHubFetch; cache: null };
  branch: string;
  headSha: string;
  deps: AgentsMdPrDependencies;
  ending: EndingReader;
}): Promise<AgentsMdMergeResult> {
  const { context, input, ref, token, options, branch, headSha } = at;
  const requiresChecks = async () => (await context.mergeDecisions?.requiresChecks()) ?? true;
  const requireChecks = await requiresChecks();
  const committed = await at.deps.git(["show", "-s", "--format=%ct", headSha], { cwd: input.root });
  const committedAt = Number(committed.toString("utf8").trim()) * 1000;
  const checksMayAppear: ChecksMayAppear = (...since) => {
    const latest = Math.max(
      committedAt,
      ...since.map((time) => Date.parse(time ?? "")).filter(Number.isFinite),
    );
    return (input.now ?? Date.now)() - latest < CHECKS_APPEAR_MS;
  };

  const ready = await readReady(at, requireChecks, checksMayAppear);
  if ("status" in ready) return ready;
  if (ready.expectedHeadSha !== headSha)
    return refused("The pull request no longer holds exactly the approved commit.");
  if (ready.expectedBaseRef !== input.baseBranch)
    return retargeted(ready.expectedBaseRef, input.baseBranch);
  if (requireChecks && checksMayAppear(ready.createdAt))
    return waiting("checks", "GitHub's checks may not have started yet.");

  let sent = false;
  let failure: unknown;
  try {
    const answer = await mergeGitHubPullRequest(
      token,
      ref,
      {
        method: ready.method,
        expectedHeadSha: headSha,
        expectedBaseRef: ready.expectedBaseRef,
        deleteBranch: false,
      },
      {
        ...options,
        beforeMerge: async (latest) => {
          const candidate = verifyMergeCandidate(ref, latest, { requireChecks });
          const head = latest.head as { ref?: unknown } | undefined;
          if (
            candidate.expectedHeadSha !== headSha ||
            head?.ref !== branch ||
            (typeof latest.changed_files === "number" && latest.changed_files !== 1)
          )
            throw new Error("The pull request no longer holds exactly the approved change.");
          if (!candidate.mergeable || (await requiresChecks()) !== requireChecks)
            throw new Unsettled("The pull request changed while it was about to merge.");
          // Last read before the write: a review the head pin cannot see.
          await recheckMergeReviews(token, ref, latest, options);
          sent = true;
        },
      },
    );
    if (answer.merged && answer.sha) {
      log.info("pr.merged", {
        mode: "agents-md-approval",
        number: ref.number,
        method: ready.method,
        sha: answer.sha,
      });
      void refreshMonitoredPullRequest(ref, context);
      return { status: "merged", mergeSha: answer.sha };
    }
    failure = new Unsettled(answer.message ?? "GitHub did not confirm the merge.");
  } catch (error) {
    failure = error;
  }
  // The merge was sent and its answer was lost or unclear: GitHub may have merged it.
  const outcome = sent ? await at.ending().catch(() => null) : null;
  if (!outcome) throw failure;
  if (outcome.status === "merged")
    log.info("pr.merge-reconciled", {
      mode: "agents-md-approval",
      number: ref.number,
      sha: outcome.mergeSha,
    });
  return outcome;
}

/** Whether checks may still have to appear, counted from the push or a later time given. */
type ChecksMayAppear = (...since: Array<string | null>) => boolean;

/** The pull request once it can merge, or why not now. */
async function readReady(
  at: Parameters<typeof mergeApproved>[0],
  requireChecks: boolean,
  checksMayAppear: ChecksMayAppear,
): Promise<Awaited<ReturnType<typeof readReadyMerge>> | AgentsMdMergeResult> {
  const { ref, token, options } = at;
  const sleep = at.input.sleep ?? Bun.sleep;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readReadyMerge(token, ref, options, { requireChecks, now: at.input.now });
    } catch (error) {
      if (error instanceof ChecksUnsettledError) return waiting("checks", error.message);
      const checks = mergeChecksOf(error);
      if (checks)
        return checks.failed.length > 0
          ? refused(`GitHub checks failed: ${quoteChecks(checks.failed)}.`)
          : waiting("checks", "GitHub's checks are still running.");
      const hold = mergeHoldOf(error);
      if (hold === "pending") {
        if (attempt >= PENDING_RETRIES)
          return waiting("github", "GitHub is still working out whether it can merge.");
        await sleep(PENDING_RETRY_MS);
        continue;
      }
      if (hold !== "blocked") throw error;
      const unmet = await readUnmetRequiredChecks(token, ref, options).catch((failure: unknown) => {
        // No answer now is not a rule that blocks: the next attempt asks again.
        if (isTransient(failure)) throw failure;
        return null;
      });
      const message = unmet && requiredChecksMessage(unmet);
      if (unmet && !message && isTransient(unmet.unread)) throw unmet.unread;
      if (!unmet || !message)
        return refused(
          "The branch protection on GitHub blocks it. It may need an approving review, or another rule is not met.",
        );
      // Required checks that still run are GitHub's to wait for, whatever the setting
      // says. One nobody reported yet may be a summary job that waits for the others.
      const running =
        unmet.failed.length === 0 &&
        (unmet.running ||
          (unmet.missing.length > 0 && checksMayAppear(unmet.createdAt, unmet.latestCheckAt)));
      return running ? waiting("checks", message) : refused(message);
    }
  }
}
