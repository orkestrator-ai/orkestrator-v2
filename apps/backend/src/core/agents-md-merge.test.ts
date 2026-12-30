import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentsMdChange } from "@orkestrator/protocol/agents-md-orkestrator";
import {
  CHECKS_APPEAR_MS,
  mergeAgentsMdPullRequest,
  type AgentsMdMergeInput,
} from "./agents-md-merge.js";
import {
  agentsMdBranchName,
  agentsMdCommitRef,
  defaultAgentsMdPrDependencies,
  findApprovedCommit,
  openAgentsMdPullRequest,
  type AgentsMdPrDependencies,
} from "./agents-md-pr.js";
import type { CommandContext } from "./commands/index.js";
import { CHECKS_SETTLE_MS } from "./git/index.js";
import { CoordinatorRequestFlights } from "./coordinator/request-flights.js";
import { MergeLanes } from "./merge-decisions/index.js";
import { runCommand } from "./shell.js";

// Real Git against a local bare "origin" and scripted GitHub answers; nothing
// reaches GitHub.

const TIMEOUT = 60_000;
const KEY = "0123456789abcdef01234567";
const BRANCH = agentsMdBranchName(KEY);
const URL_ = "https://github.com/acme/widgets/pull/7";
const MERGE_SHA = "b".repeat(40);
const CHANGES: AgentsMdChange[] = [{ action: "add", text: "Use bun." }];
const repo = { full_name: "acme/widgets" };

let root: string;
let checkout: string;
let seed: string;
let deps: AgentsMdPrDependencies;
/** The approved commit, as the pull request step reported it. */
let headSha: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await runCommand("git", args, { cwd, timeoutMs: TIMEOUT })).stdout.trim();
}

async function commit(file: string, content: string, message: string): Promise<string> {
  await writeFile(path.join(seed, file), content);
  await git(seed, "add", "-A");
  await git(seed, "commit", "-q", "-m", message);
  return git(seed, "rev-parse", "HEAD");
}

/** Moves the request's branch on origin, as somebody else would. */
const pushBranch = (sha: string) =>
  git(seed, "push", "-q", "-f", "origin", `${sha}:refs/heads/${BRANCH}`);

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "agents-md-merge-"));
  const origin = path.join(root, "origin.git");
  seed = path.join(root, "seed");
  checkout = path.join(root, "checkout");
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  await git(root, "init", "-q", "-b", "main", seed);
  for (const [name, value] of [
    ["user.name", "Test User"],
    ["user.email", "test@example.com"],
    ["commit.gpgsign", "false"],
  ] as const)
    await git(seed, "config", name, value);
  await git(seed, "remote", "add", "origin", origin);
  await commit("AGENTS.md", "# Agents\n\n## Orkestrator\n\n- Keep it short.\n", "seed");
  await git(seed, "push", "-q", "origin", "HEAD:main");
  await git(root, "clone", "-q", origin, checkout);
  await git(checkout, "config", "user.name", "Test User");
  await git(checkout, "config", "user.email", "test@example.com");
  await git(checkout, "config", "commit.gpgsign", "false");
  deps = {
    ...defaultAgentsMdPrDependencies(undefined, undefined),
    worktreeRoot: path.join(root, "worktrees"),
    gh: async (args) => (args[1] === "list" ? "[]" : args[1] === "create" ? `${URL_}\n` : ""),
  };
  const opened = await openAgentsMdPullRequest(new CoordinatorRequestFlights(), {
    root: checkout,
    baseBranch: "main",
    key: KEY,
    changes: CHANGES,
    reason: "Agreed",
    merge: true,
    deps,
  });
  headSha = opened.headSha!;
  await git(seed, "fetch", "-q", "origin", BRANCH);
}, TIMEOUT);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

interface GitHub {
  pull: Record<string, unknown> & { head: { repo: unknown; ref: string; sha: string } };
  reviews: unknown[];
  checkRuns: unknown[];
  required: string[];
  /** Answers for the rulesets; GitHub has none by default. */
  rules: () => Response;
  canPush: boolean;
  writes: unknown[];
  requiresChecks: boolean;
  /** Replaces the merge's answer; the merge itself still happened when `merges`. */
  put: { merges: boolean; answer(): Response };
  beforeRead(target: URL): void;
}
let github: GitHub;

beforeEach(async () => {
  await pushBranch(headSha);
  github = {
    pull: {
      number: 7,
      state: "open",
      draft: false,
      mergeable: true,
      mergeable_state: "clean",
      changed_files: 1,
      user: { login: "viewer" },
      base: { repo, ref: "main" },
      head: { repo, ref: BRANCH, sha: headSha },
    },
    reviews: [],
    checkRuns: [],
    required: [],
    rules: () => Response.json([]),
    canPush: true,
    writes: [],
    requiresChecks: false,
    put: { merges: true, answer: () => Response.json({ merged: true, sha: MERGE_SHA }) },
    beforeRead: () => {},
  };
});

function markMerged() {
  Object.assign(github.pull, {
    state: "closed",
    merged: true,
    merge_commit_sha: MERGE_SHA,
    merged_by: { login: "viewer" },
  });
}

const fetchImpl = (async (input, init) => {
  const target = new URL(String(input));
  const at = target.pathname.replace("/repos/acme/widgets", "");
  if (init?.method === "PUT") {
    expect(at).toBe("/pulls/7/merge");
    github.writes.push(JSON.parse(String(init.body)));
    if (github.put.merges) markMerged();
    return github.put.answer();
  }
  github.beforeRead(target);
  if (at === "/pulls/7") return Response.json(github.pull);
  if (at === "/pulls/7/reviews") return Response.json(github.reviews);
  if (at.endsWith("/check-runs")) return Response.json({ check_runs: github.checkRuns });
  if (at.endsWith("/status")) return Response.json({ statuses: [] });
  if (at === "/branches/main")
    return Response.json({
      protection: { required_status_checks: { contexts: github.required } },
    });
  if (at.startsWith("/rules/")) return github.rules();
  if (at === "/user") return Response.json({ login: "viewer" });
  if (at === "") return Response.json({ permissions: { push: github.canPush } });
  throw new Error(`Unexpected GitHub path ${at}`);
}) as typeof fetch;

function context(token = "fixture-only"): CommandContext {
  return {
    storage: {
      loadConfig: async () => ({ global: { useHostGitHubCredentials: false, githubToken: token } }),
      loadEnvironments: async () => [],
    },
    runtime: { coordinatorRequests: new CoordinatorRequestFlights() },
    mergeDecisions: { lanes: new MergeLanes(), requiresChecks: async () => github.requiresChecks },
  } as unknown as CommandContext;
}

const later = () => Date.now() + CHECKS_APPEAR_MS + 60_000;
const merge = (over: Partial<AgentsMdMergeInput> = {}, on = context()) =>
  mergeAgentsMdPullRequest(on, {
    root: checkout,
    baseBranch: "main",
    key: KEY,
    changes: CHANGES,
    url: URL_,
    headSha,
    deps,
    fetchImpl,
    sleep: async () => {},
    ...over,
  });
const check = (name: string, conclusion: string | null, completedAt?: number) => ({
  name,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  ...(completedAt ? { completed_at: gitHubTime(completedAt) } : {}),
});
const gitHubTime = (at: number) => new Date(at).toISOString().replace(/\.\d+Z$/, "Z");

describe("mergeAgentsMdPullRequest", () => {
  test("merges the approved commit, pinned, without waiting for checks", async () => {
    github.checkRuns = [check("unit", null)];
    github.pull.mergeable_state = "unstable";
    expect(await merge()).toEqual({ status: "merged", mergeSha: MERGE_SHA, headSha });
    expect(github.writes).toEqual([expect.objectContaining({ sha: headSha })]);
  });

  test("a repeat, and two calls at once, merge once", async () => {
    const on = context();
    const [first, second] = await Promise.all([merge({}, on), merge({}, on)]);
    expect([first.status, second.status, (await merge({}, on)).status]).toEqual([
      "merged",
      "merged",
      "merged",
    ]);
    expect(github.writes).toHaveLength(1);
  });

  test("a merged pull request whose branch GitHub deleted is merged, not refused", async () => {
    markMerged();
    await git(seed, "push", "-q", "origin", `:refs/heads/${BRANCH}`);
    expect(await merge()).toMatchObject({ status: "merged", mergeSha: MERGE_SHA });
    expect(github.writes).toEqual([]);
  });

  test("a lost merge answer is read back", async () => {
    github.put.answer = () => {
      throw new Error("socket closed");
    };
    expect(await merge()).toMatchObject({ status: "merged", mergeSha: MERGE_SHA });
    // The same lost answer without a merge asks again instead of failing.
    reopen();
    github.put = {
      merges: false,
      answer: () => {
        throw new Error("socket closed");
      },
    };
    expect(await merge()).toMatchObject({ status: "waiting", waitingFor: "github" });
  });

  test("with checks required it waits for them, names a failure and merges once they pass", async () => {
    github.requiresChecks = true;
    // Right after the push GitHub shows no checks yet, which is not a pass.
    expect(await merge()).toMatchObject({ status: "waiting", waitingFor: "checks" });
    github.checkRuns = [check("unit", null), check("lint", "success")];
    expect(await merge({ now: later })).toMatchObject({ status: "waiting", waitingFor: "checks" });
    expect(github.writes).toEqual([]);
    github.checkRuns = [check("unit", "failure"), check("lint", null)];
    const failed = await merge({ now: later });
    expect(failed.status).toBe("refused");
    expect(failed.reason).toContain("“unit”");
    expect(github.writes).toEqual([]);
    github.checkRuns = [check("unit", "success"), check("lint", "success")];
    expect((await merge({ now: later })).status).toBe("merged");
  });

  test("a project without any checks merges once they had time to appear", async () => {
    github.requiresChecks = true;
    expect((await merge()).status).toBe("waiting");
    expect((await merge({ now: later })).status).toBe("merged");
  });

  test("a required check holds the merge although the setting is off", async () => {
    github.pull.mergeable_state = "blocked";
    github.required = ["build"];
    github.checkRuns = [check("build", null)];
    expect(await merge({ now: later })).toMatchObject({ status: "waiting", waitingFor: "checks" });
    github.checkRuns = [check("build", "failure")];
    const failed = await merge({ now: later });
    expect(failed.status).toBe("refused");
    expect(failed.reason).toContain("“build” failed");
    // Never reported: it may still appear at first, and stands in the way later.
    github.checkRuns = [];
    expect((await merge()).status).toBe("waiting");
    expect((await merge({ now: later })).reason).toContain("“build” did not run");
    expect(github.writes).toEqual([]);
  });

  for (const [name, arrange, reason] of [
    [
      "a missing required review",
      () => (github.pull.mergeable_state = "blocked"),
      "branch protection",
    ],
    [
      "a change request",
      () => github.reviews.push({ user: { login: "reviewer" }, state: "CHANGES_REQUESTED" }),
      "requested changes",
    ],
    [
      "a conflict",
      () => Object.assign(github.pull, { mergeable: false, mergeable_state: "dirty" }),
      "conflicts",
    ],
    ["missing permission", () => (github.canPush = false), "no permitted merge method"],
    ["a closed pull request", () => (github.pull.state = "closed"), "closed without merging"],
    [
      "another target branch",
      () => (github.pull.base = { repo, ref: "release" }),
      "targets release",
    ],
    [
      "another head on GitHub",
      () => (github.pull.head.sha = "c".repeat(40)),
      "no longer holds exactly the approved commit",
    ],
    [
      "another changed file on GitHub",
      () => (github.pull.changed_files = 2),
      "no longer holds exactly the approved change",
    ],
  ] as const)
    test(`${name} refuses, says why and writes nothing`, async () => {
      arrange();
      const result = await merge();
      expect(result.status).toBe("refused");
      expect(result.reason).toContain(reason);
      expect(result.pullRequest).toBe(github.pull.state === "closed" ? "closed" : "open");
      expect(github.writes).toEqual([]);
    });

  for (const [name, arrange] of [
    ["conflicts", () => Object.assign(github.pull, { mergeable: false, mergeable_state: "dirty" })],
    ["is blocked", () => (github.pull.mergeable_state = "blocked")],
    ["has a running check", () => (github.checkRuns = [check("unit", null)])],
  ] as const)
    test(`another target branch is named first when the merge into it ${name}`, async () => {
      github.requiresChecks = true;
      github.pull.base = { repo, ref: "release" };
      arrange();
      expect(await merge({ now: later })).toEqual({
        status: "refused",
        reason: "The pull request targets release now, not main.",
        pullRequest: "open",
      });
      expect(github.writes).toEqual([]);
    });

  test("a pull request closed while the merge was about to go out is closed, not open", async () => {
    github.beforeRead = (target) => {
      if (target.pathname.endsWith("/reviews")) github.pull.state = "closed";
    };
    expect(await merge()).toMatchObject({ status: "refused", pullRequest: "closed" });
    expect(github.writes).toEqual([]);
  });

  test("somebody else's merge of another commit or into another branch is not the approved change", async () => {
    markMerged();
    github.pull.head.sha = "c".repeat(40);
    const other = await merge();
    expect(other).toMatchObject({ status: "refused", pullRequest: "merged" });
    expect(other.reason).toContain("another commit than the approved one");
    github.pull.head.sha = headSha;
    github.pull.base = { repo, ref: "release" };
    expect(await merge()).toMatchObject({ status: "refused", pullRequest: "merged" });
    expect(github.writes).toEqual([]);
    // Found out only while reading back a merge whose answer was lost.
    reopen();
    github.pull.base = { repo, ref: "main" };
    github.put.answer = () => {
      github.pull.head.sha = "c".repeat(40);
      throw new Error("socket closed");
    };
    expect(await merge()).toMatchObject({ status: "refused", pullRequest: "merged" });
    expect(github.writes).toHaveLength(1);
  });

  test("required checks that cannot be read right now wait instead of ending the approval", async () => {
    github.pull.mergeable_state = "blocked";
    github.required = ["build"];
    github.checkRuns = [check("build", null)];
    let reads = 0;
    // The state, the readiness, then the read that names the required checks.
    github.beforeRead = (target) => {
      if (target.pathname.endsWith("/pulls/7") && ++reads === 3) throw new Error("offline");
    };
    expect(await merge()).toMatchObject({ status: "waiting", waitingFor: "github" });
    expect(reads).toBe(3);
    // One of the two sources answers without naming anything; the other is down.
    github.required = [];
    github.rules = () => Response.json({ message: "Server Error" }, { status: 502 });
    expect(await merge()).toMatchObject({ status: "waiting", waitingFor: "github" });
    expect(github.writes).toEqual([]);
    github.rules = () => Response.json([]);
    github.checkRuns = [check("build", "success")];
    github.pull.mergeable_state = "clean";
    expect((await merge()).status).toBe("merged");
  });

  test("a pull request opened just now for an older commit waits for its checks to appear", async () => {
    github.requiresChecks = true;
    const now = later();
    github.pull.created_at = gitHubTime(now - 5_000);
    expect(await merge({ now: () => now })).toMatchObject({
      status: "waiting",
      waitingFor: "checks",
    });
    github.checkRuns = [check("unit", null)];
    expect((await merge({ now: () => now })).status).toBe("waiting");
    github.checkRuns = [check("unit", "failure")];
    expect((await merge({ now: () => now })).status).toBe("refused");
    // Branch protection names a check that has not started for the new pull request.
    github.requiresChecks = false;
    github.pull.mergeable_state = "blocked";
    github.required = ["build"];
    github.checkRuns = [];
    expect((await merge({ now: () => now })).status).toBe("waiting");
    expect(github.writes).toEqual([]);
  });

  test("a required summary check nobody reported yet is waited for while others run", async () => {
    github.pull.mergeable_state = "blocked";
    github.required = ["gate"];
    github.checkRuns = [check("unit", null)];
    const now = later();
    const at = (time: number) => merge({ now: () => time });
    expect(await at(now)).toMatchObject({ status: "waiting", waitingFor: "checks" });
    // The last job just ended, and GitHub creates the summary job only now.
    github.checkRuns = [check("unit", "success", now)];
    expect(await at(now + 5_000)).toMatchObject({ status: "waiting", waitingFor: "checks" });
    // Nothing runs any more and it never came.
    expect((await at(now + CHECKS_APPEAR_MS + 5_000)).reason).toContain("“gate” did not run");
    expect(github.writes).toEqual([]);
    github.checkRuns = [check("unit", "success"), check("gate", "success")];
    github.pull.mergeable_state = "clean";
    expect((await at(now)).status).toBe("merged");
  });

  test("a job that depends on the one that just passed is waited for, required or not", async () => {
    github.requiresChecks = true;
    const now = later();
    const at = (time: number) => merge({ now: () => time });
    // Opened long ago: only the last finished check says that another may follow.
    github.pull.created_at = gitHubTime(now - 10 * 60_000);
    github.checkRuns = [check("build", "success", now - 1_000)];
    expect(await at(now)).toMatchObject({ status: "waiting", waitingFor: "checks" });
    github.checkRuns = [check("build", "success", now - 1_000), check("test", null)];
    expect((await at(now + CHECKS_SETTLE_MS)).status).toBe("waiting");
    expect(github.writes).toEqual([]);
    // Nothing further appeared within the short wait.
    github.checkRuns = [check("build", "success", now - 1_000)];
    expect((await at(now + CHECKS_SETTLE_MS)).status).toBe("merged");
  });

  test("the wait counts from before the checks were read, not from when slower reads ended", async () => {
    github.requiresChecks = true;
    let clock = later();
    github.pull.created_at = gitHubTime(clock - 10 * 60_000);
    const build = check("build", "success", clock - CHECKS_SETTLE_MS + 2_000);
    github.checkRuns = [build];
    // The reviews take so long that the wait would be over by the time they are here.
    github.beforeRead = (target) => {
      if (target.pathname.endsWith("/reviews")) clock += 5_000;
    };
    expect(await merge({ now: () => clock })).toMatchObject({
      status: "waiting",
      waitingFor: "checks",
    });
    // The job that was listed meanwhile is seen by the next attempt.
    github.checkRuns = [build, check("test", null)];
    expect((await merge({ now: () => clock })).status).toBe("waiting");
    expect(github.writes).toEqual([]);
  });

  test("where checks do not decide, a check that just passed delays nothing", async () => {
    github.checkRuns = [check("build", "success", Date.now())];
    expect((await merge()).status).toBe("merged");
  });

  test("a branch behind its base is refused with that reason", async () => {
    github.pull.mergeable_state = "behind";
    expect(await merge()).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("branch is behind main"),
      pullRequest: "open",
    });
    expect(github.writes).toEqual([]);
  });

  test("GitHub's own refusal of the merge is passed on", async () => {
    github.put = {
      merges: false,
      answer: () =>
        Response.json(
          { message: "At least 1 approving review is required by reviewers with write access." },
          { status: 405 },
        ),
    };
    const result = await merge();
    expect(result.status).toBe("refused");
    expect(result.reason).toContain("At least 1 approving review is required");
    github.put.answer = () =>
      Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
    expect((await merge()).reason).toContain("denied permission");
    // A base that moved under the merge is not a refusal.
    github.put.answer = () =>
      Response.json(
        { message: "Base branch was modified. Review and try the merge again." },
        { status: 405 },
      );
    expect((await merge()).status).toBe("waiting");
  });

  test("a change request that arrives during the reads is seen before the write", async () => {
    let reads = 0;
    github.beforeRead = (target) => {
      if (target.pathname.endsWith("/reviews") && ++reads === 2)
        github.reviews.push({ user: { login: "reviewer" }, state: "CHANGES_REQUESTED" });
    };
    expect((await merge()).reason).toContain("requested changes");
    expect(github.writes).toEqual([]);
  });

  test("an unreachable GitHub or origin waits; a missing credential refuses", async () => {
    const down = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await merge({ fetchImpl: down })).toMatchObject({
      status: "waiting",
      waitingFor: "github",
    });
    const noOrigin: AgentsMdPrDependencies = {
      ...deps,
      remoteGit: async () => {
        throw new Error("could not resolve host");
      },
    };
    expect(await merge({ deps: noOrigin })).toMatchObject({
      status: "waiting",
      waitingFor: "github",
    });
    expect((await merge({}, context(""))).status).toBe("refused");
  });

  test("GitHub still working out mergeability is asked again, then waited for", async () => {
    Object.assign(github.pull, { mergeable: null, mergeable_state: "unknown" });
    let slept = 0;
    const sleep = async () => {
      if (++slept === 2) Object.assign(github.pull, { mergeable: true, mergeable_state: "clean" });
    };
    expect((await merge({ sleep })).status).toBe("merged");
    reopen();
    Object.assign(github.pull, { mergeable: null, mergeable_state: "unknown" });
    expect(await merge()).toMatchObject({ status: "waiting", waitingFor: "github" });
  });
});

/** Opens the scripted pull request again within one test. */
function reopen() {
  for (const key of ["merged", "merge_commit_sha", "merged_by"]) delete github.pull[key];
  Object.assign(github.pull, { state: "open", mergeable: true, mergeable_state: "clean" });
  github.put = { merges: true, answer: () => Response.json({ merged: true, sha: MERGE_SHA }) };
}

describe("what counts as the approved commit", () => {
  const find = () =>
    findApprovedCommit({ root: checkout, baseBranch: "main", key: KEY, changes: CHANGES, deps });
  const at = async (sha: string, work: () => Promise<string>) => {
    await git(seed, "checkout", "-q", "--detach", sha);
    const made = await work();
    await git(seed, "checkout", "-q", "main");
    await pushBranch(made);
  };

  test(
    "another commit, another file or another text never merges",
    async () => {
      const approvedText = await git(seed, "show", `${headSha}:AGENTS.md`);
      for (const [name, work] of [
        ["a commit on top", () => commit("AGENTS.md", `${approvedText}\n- More.\n`, "more")],
        ["a second file", () => commit("README.md", "hello\n", "readme")],
      ] as const) {
        await at(headSha, work);
        const result = await merge({ headSha: undefined });
        expect([name, result.status]).toEqual([name, "refused"]);
        expect(result.reason).toContain("no longer holds exactly the approved change");
      }
      // One commit on the base, but not the approved text.
      await at("main", () => commit("AGENTS.md", `${approvedText}\n- Unapproved.\n`, "other"));
      expect((await merge({ headSha: undefined })).reason).toContain("AGENTS.md is different");
      // The approved text in another commit than the one that was pushed.
      await at("main", () => commit("AGENTS.md", `${approvedText}\n`, "same text"));
      expect((await merge()).reason).toContain("no longer holds the approved commit");
      expect(github.writes).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "after a lost opening answer only the commit this machine recorded merges",
    async () => {
      // A fresh process: the pull request is found, and with it the recorded commit.
      const replay = () =>
        openAgentsMdPullRequest(new CoordinatorRequestFlights(), {
          root: checkout,
          baseBranch: "main",
          key: KEY,
          changes: CHANGES,
          reason: "Agreed",
          merge: true,
          deps: {
            ...deps,
            gh: async (args) =>
              args[1] === "list" ? JSON.stringify([{ url: URL_, state: "OPEN" }]) : "",
          },
        });
      expect(await replay()).toMatchObject({ status: "existing", headSha });
      const approvedText = await git(seed, "show", `${headSha}:AGENTS.md`);
      await at("main", async () => {
        await chmod(path.join(seed, "AGENTS.md"), 0o755);
        return commit("AGENTS.md", `${approvedText}\n`, "same text, executable");
      });
      github.pull.head.sha = await git(seed, "ls-remote", "origin", `refs/heads/${BRANCH}`).then(
        (line) => line.split("\t")[0]!,
      );
      expect(github.pull.head.sha).not.toBe(headSha);
      expect(await replay()).toMatchObject({ status: "existing", headSha });
      expect((await merge({ headSha: undefined })).reason).toContain(
        "no longer holds the approved commit",
      );
      // The approved commit is back, but nothing says any more that it is the one.
      await pushBranch(headSha);
      github.pull.head.sha = headSha;
      await git(checkout, "update-ref", "-d", agentsMdCommitRef(KEY));
      try {
        const unknown = await merge({ headSha: undefined });
        expect(unknown.status).toBe("refused");
        expect(unknown.reason).toContain("no record of the commit");
        expect(github.writes).toEqual([]);
      } finally {
        await git(checkout, "update-ref", agentsMdCommitRef(KEY), headSha);
      }
      expect((await merge({ headSha: undefined })).status).toBe("merged");
    },
    TIMEOUT,
  );

  test(
    "a base that moved on since keeps the commit approved; a deleted branch has none",
    async () => {
      await commit("CHANGELOG.md", "news\n", "base moves on");
      await git(seed, "push", "-q", "origin", "main");
      expect(await find()).toBe(headSha);
      await git(seed, "push", "-q", "origin", `:refs/heads/${BRANCH}`);
      expect(await find()).toBeNull();
      expect((await merge()).reason).toContain("is gone");
    },
    TIMEOUT,
  );
});
