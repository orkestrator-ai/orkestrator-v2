import type { BackendId } from "./federation.js";
import { expect, test } from "bun:test";
import {
  ENVIRONMENT_DELETION_STEPS,
  environmentDeletionStepLabel,
  MAX_SUMMARY_MAIL_COUNT,
  NODE_SUMMARY_ENVIRONMENT_READ_ARGS,
  NODE_UNREAD_REASONS,
  repositoryHint,
  toNodeProjectSummary,
  toNodeEnvironmentSummary,
  recordUnreadFailures,
} from "./node-summaries.js";
import { newestFailuresFirst, unreadFailures } from "./attention-list.js";
import { classifyRouteFailure } from "./node/node-link/routes.js";
import { EnvironmentUnreadReasonSchema } from "./contract/domains/environments/models.js";

test("repository identities retain namespaces and ports and normalize HTTPS/SCP remotes", () => {
  const first = "https://gitlab.example/team-a/shared/app.git";
  const second = "https://gitlab.example/team-b/shared/app.git";
  expect(repositoryHint(first)).toBe("gitlab.example/team-a/shared/app");
  expect(repositoryHint(first)).toBe(repositoryHint("git@gitlab.example:team-a/shared/app.git"));
  expect(repositoryHint(first)).not.toBe(repositoryHint(second));
  expect(repositoryHint("ssh://git@gitlab.example:2222/team-a/shared/app.git")).not.toBe(
    repositoryHint(first),
  );
  expect(
    toNodeProjectSummary("bk_test" as never, { id: "p", gitUrl: first }, 0)?.repositoryHint,
  ).toBe(repositoryHint(first));
});

test("raw and wrapped TLS verification failures quarantine without fallback", () => {
  for (const code of [
    "CERT_HAS_EXPIRED",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  ]) {
    const raw = Object.assign(new Error("fetch failed"), { code });
    for (const error of [
      raw,
      new TypeError("fetch failed", { cause: raw }),
      Object.assign(new Error("unreachable"), { code: "unreachable", retryable: true, cause: raw }),
    ]) {
      expect(classifyRouteFailure(error)).toMatchObject({
        quarantine: true,
        retryable: false,
        state: "trust-blocked",
      });
    }
  }
});

test("environment summaries use finite owner order or the storage index fallback", () => {
  const raw = { id: "e", projectId: "p" };
  expect(toNodeEnvironmentSummary("bk_test" as never, { ...raw, order: -3 }, 8)?.order).toBe(-3);
  for (const order of [undefined, null, "2", NaN, Infinity, -Infinity]) {
    expect(toNodeEnvironmentSummary("bk_test" as never, { ...raw, order }, 8)?.order).toBe(8);
    expect(toNodeProjectSummary("bk_test" as never, { ...raw, order }, 8)?.order).toBe(8);
  }
  expect(toNodeEnvironmentSummary("bk_test" as never, raw)?.order).toBe(0);
});

test("search fields are bounded, path-free and additive", () => {
  const project = toNodeProjectSummary(
    "bk_test" as never,
    {
      id: "p",
      name: "telegram-scraper",
      localPath: "C:\\Users\\someone\\code\\telegram-scraper\\",
      defaultBranch: ` ${"b".repeat(400)} `,
    },
    0,
  )!;
  expect(project.pathName).toBe("telegram-scraper");
  expect(project.defaultBranch).toHaveLength(256);
  const environment = toNodeEnvironmentSummary("bk_test" as never, {
    id: "e",
    projectId: "p",
    worktreePath: `/tmp/${"w".repeat(300)}`,
    createdAt: "2026-10-01T00:00:00.000Z".padEnd(100, "Z"),
  })!;
  expect(environment.worktreeName).toHaveLength(128);
  expect(environment.createdAt).toHaveLength(64);
  // Older summaries and records without the fields simply omit them.
  const bare = toNodeProjectSummary("bk_test" as never, { id: "p", localPath: "/" }, 0)!;
  expect(Object.keys(bare)).not.toContain("pathName");
  expect(Object.keys(bare)).not.toContain("defaultBranch");
  const bareEnvironment = toNodeEnvironmentSummary("bk_test" as never, {
    id: "e",
    projectId: "p",
  })!;
  expect(Object.keys(bareEnvironment)).not.toContain("worktreeName");
  expect(Object.keys(bareEnvironment)).not.toContain("createdAt");
});

test("PR readiness signals travel without the PR URL and drop anything unrecognised", () => {
  const environment = toNodeEnvironmentSummary("bk_test" as never, {
    id: "e",
    projectId: "p",
    prUrl: "https://github.com/acme/private/pull/7",
    prState: "open",
    hasMergeConflicts: false,
    prMergeability: "clean",
  })!;
  expect(environment).toMatchObject({
    prState: "open",
    prHasMergeConflicts: false,
    prMergeability: "clean",
  });
  expect(JSON.stringify(environment)).not.toContain("github.com");

  const malformed = toNodeEnvironmentSummary("bk_test" as never, {
    id: "e",
    projectId: "p",
    prState: "OPEN",
    hasMergeConflicts: "no",
    prMergeability: "CLEAN",
  })!;
  expect(Object.keys(malformed)).not.toContain("prState");
  expect(Object.keys(malformed)).not.toContain("prHasMergeConflicts");
  expect(Object.keys(malformed)).not.toContain("prMergeability");

  // A record from a node without a PR (or before the fields) omits them.
  const bare = toNodeEnvironmentSummary("bk_test" as never, {
    id: "e",
    projectId: "p",
    prState: null,
    hasMergeConflicts: null,
    prMergeability: null,
  })!;
  for (const key of ["prState", "prHasMergeConflicts", "prMergeability"]) {
    expect(Object.keys(bare)).not.toContain(key);
  }
});

test("the recorded pull request travels as the reference its node checked, never as the URL", () => {
  const project = (raw: Record<string, unknown>) =>
    toNodeEnvironmentSummary("bk_test" as never, { id: "e", projectId: "p", ...raw })!;
  const prRef = { owner: "acme", repo: "widget", number: 7 };
  expect(project({ prRef: { ...prRef, note: "private" } }).prRef).toEqual(prRef);
  // A node that predates the field sends only its stored URL, and junk is dropped.
  expect(project({ prUrl: "https://github.com/acme/widget/pull/7" })).not.toHaveProperty("prRef");
  expect(project({ prRef: { ...prRef, repo: "w".repeat(500) } })).not.toHaveProperty("prRef");
});

test("a node's PR monitor health travels only as a confirmed flag and a known permission", () => {
  const confirmed = toNodeEnvironmentSummary("bk_test" as never, {
    id: "e",
    projectId: "p",
    prMonitorConfirmed: true,
    prViewerCanMerge: false,
  })!;
  expect(confirmed).toMatchObject({ prMonitorConfirmed: true, prViewerCanMerge: false });

  // An older node (no fields), an unconfirmed reading and junk all read as
  // unconfirmed with an unknown permission.
  for (const raw of [
    {},
    { prMonitorConfirmed: false, prViewerCanMerge: null },
    { prMonitorConfirmed: "true", prViewerCanMerge: "no" },
  ]) {
    const environment = toNodeEnvironmentSummary("bk_test" as never, {
      id: "e",
      projectId: "p",
      ...raw,
    })!;
    expect(Object.keys(environment)).not.toContain("prMonitorConfirmed");
    expect(Object.keys(environment)).not.toContain("prViewerCanMerge");
  }
});

test("a node's build pipeline and auto-merge markers travel only as true flags", () => {
  const marked = toNodeEnvironmentSummary("bk_test" as never, {
    id: "e",
    projectId: "p",
    buildPipeline: true,
    buildPipelineId: "pipeline-1",
    autoMerge: true,
  })!;
  expect(marked).toMatchObject({ buildPipeline: true, autoMerge: true });
  expect(JSON.stringify(marked)).not.toContain("pipeline-1");

  for (const raw of [
    {},
    { buildPipelineId: "stale-pipeline", autoMerge: false },
    { buildPipeline: "true", autoMerge: false },
    { buildPipelineId: 7, autoMerge: "true" },
  ]) {
    const environment = toNodeEnvironmentSummary("bk_test" as never, {
      id: "e",
      projectId: "p",
      ...raw,
    })!;
    expect(Object.keys(environment)).not.toContain("buildPipeline");
    expect(Object.keys(environment)).not.toContain("autoMerge");
  }
});

test("a project's icon is carried only as a bounded raster data URL", () => {
  const icon = "data:image/png;base64,iVBORw0KGgo=";
  expect(toNodeProjectSummary("bk_test" as never, { id: "p", icon }, 0)?.icon).toBe(icon);
  for (const value of ["data:image/svg+xml;base64,PHN2Zz4=", "https://x/icon.png", 3, null]) {
    const project = toNodeProjectSummary("bk_test" as never, { id: "p", icon: value }, 0);
    expect(project && "icon" in project).toBe(false);
  }
});

test("check summaries carry only validated counts", () => {
  const raw = {
    id: "e1",
    projectId: "p1",
    prCheckSummary: {
      passed: 1,
      total: 2,
      pending: 1,
      unexpected: "private data",
    },
  };
  const summary = toNodeEnvironmentSummary("bk_leaf" as BackendId, raw)!;
  expect(summary.prCheckSummary).toEqual({ passed: 1, total: 2, pending: 1 });
  for (const prCheckSummary of [
    {},
    null,
    [],
    { passed: -1, total: 2, pending: 0 },
    { passed: 2, total: 2, pending: 1 },
    { passed: 1, total: Infinity, pending: 0 },
  ]) {
    expect(
      toNodeEnvironmentSummary("bk_leaf" as BackendId, { ...raw, prCheckSummary })!,
    ).not.toHaveProperty("prCheckSummary");
  }
});

test("check summaries relay a usable required-failure count and drop any other", () => {
  const relay = (prCheckSummary: Record<string, unknown>) =>
    toNodeEnvironmentSummary("bk_leaf" as BackendId, { id: "e1", projectId: "p1", prCheckSummary })!
      .prCheckSummary;
  expect(relay({ passed: 1, total: 3, pending: 0, requiredFailed: 1 })).toEqual({
    passed: 1,
    total: 3,
    pending: 0,
    requiredFailed: 1,
  });
  // Clamped to the failing checks; dropped when nothing fails or it is not a count.
  expect(relay({ passed: 1, total: 3, pending: 0, requiredFailed: 9 })?.requiredFailed).toBe(2);
  expect(relay({ passed: 3, total: 3, pending: 0, requiredFailed: 0 })).toEqual({
    passed: 3,
    total: 3,
    pending: 0,
  });
  for (const requiredFailed of [-1, 1.5, "1", null]) {
    expect(relay({ passed: 1, total: 3, pending: 0, requiredFailed })).toEqual({
      passed: 1,
      total: 3,
      pending: 0,
    });
  }
});

test("environment summaries carry the row's active build and mail markers, bounded", () => {
  const raw = { id: "e", projectId: "p" };
  expect(
    toNodeEnvironmentSummary("bk_test" as never, {
      ...raw,
      buildActive: true,
      agentMailUnread: 3,
      agentMailFailed: true,
    }),
  ).toMatchObject({ buildActive: true, agentMailUnread: 3, agentMailFailed: true });
  // Older nodes and malformed values leave the fields absent.
  for (const value of [0, -1, 1.5, "3", MAX_SUMMARY_MAIL_COUNT + 1, null]) {
    const row = toNodeEnvironmentSummary("bk_test" as never, {
      ...raw,
      buildActive: "yes",
      agentMailUnread: value,
      agentMailFailed: 1,
    })!;
    expect("buildActive" in row || "agentMailUnread" in row || "agentMailFailed" in row).toBe(
      false,
    );
  }
});

test("environment summaries carry the machine's Docker availability only when it is a boolean", () => {
  const raw = { id: "e", projectId: "p" };
  for (const dockerAvailable of [true, false]) {
    expect(
      toNodeEnvironmentSummary("bk_test" as never, { ...raw, dockerAvailable })?.dockerAvailable,
    ).toBe(dockerAvailable);
  }
  // An older node sends none; a malformed value is dropped, never guessed.
  for (const dockerAvailable of [undefined, "false", 0, null]) {
    const row = toNodeEnvironmentSummary("bk_test" as never, { ...raw, dockerAvailable })!;
    expect("dockerAvailable" in row).toBe(false);
  }
});

test("a failed delete is relayed as failed, not as still running", () => {
  const failed = toNodeEnvironmentSummary("bk_test" as never, {
    id: "env",
    projectId: "project",
    lifecycleOperation: "deleting",
    deletionRequestedAt: "2026-11-05T12:00:00.000Z",
    lifecycleOperationStartedAt: "2026-11-05T12:00:00.000Z",
    deletionError: `reason ${"x".repeat(400)}`,
  });
  expect(failed?.deleting).toBe(true);
  expect(failed?.deleteFailure).toBe("Deletion failed. Retry on the owning machine.");
  expect(failed?.deleteFailure?.length).toBeLessThanOrEqual(240);
  expect(failed?.deletingSince).toBeNull();

  const running = toNodeEnvironmentSummary("bk_test" as never, {
    id: "env",
    projectId: "project",
    lifecycleOperation: "deleting",
    lifecycleOperationStartedAt: "2026-11-05T12:00:00.000Z",
  });
  expect(running?.deleting).toBe(true);
  expect(running?.deleteFailure).toBeNull();
  expect(running?.deletingSince).toBe("2026-11-05T12:00:00.000Z");
  expect(running?.deletingStep).toBeUndefined();

  // An old error with no delete behind it says nothing about deleting.
  const stale = toNodeEnvironmentSummary("bk_test" as never, {
    id: "env",
    projectId: "project",
    cleanupAfterMergeError: "old",
  });
  expect(stale?.deleting).toBe(false);
  expect(stale?.deleteFailure).toBeNull();
  expect(stale?.deletingSince).toBeNull();
});

test("a running delete relays the step it is on, and a failed or unknown one does not", () => {
  const base = {
    id: "env",
    projectId: "project",
    lifecycleOperation: "deleting",
    lifecycleOperationStartedAt: "2026-11-05T12:00:00.000Z",
  };
  expect(
    toNodeEnvironmentSummary("bk_test" as never, { ...base, deletionStep: "worktree" })
      ?.deletingStep,
  ).toBe("worktree");
  expect(
    toNodeEnvironmentSummary("bk_test" as never, {
      ...base,
      deletionStep: "worktree",
      deletionError: "Terminal process trees are still running",
    })?.deletingStep,
  ).toBeUndefined();
  // A step a newer backend added, or anything else, is not relayed.
  expect(
    toNodeEnvironmentSummary("bk_test" as never, { ...base, deletionStep: "/Users/me/secret" })
      ?.deletingStep,
  ).toBeUndefined();
  // No tombstone, no step.
  expect(
    toNodeEnvironmentSummary("bk_test" as never, {
      id: "env",
      projectId: "project",
      deletionStep: "worktree",
    })?.deletingStep,
  ).toBeUndefined();
  expect(environmentDeletionStepLabel("worktree")).toBe("removing the worktree");
  for (const step of ENVIRONMENT_DELETION_STEPS) {
    expect(environmentDeletionStepLabel(step)).toMatch(/^[a-z][a-z ]+$/);
  }
});

for (const field of ["deletionError", "cleanupAfterMergeError"]) {
  test(`summaries never relay raw ${field}`, () => {
    const summary = toNodeEnvironmentSummary("bk_test" as never, {
      id: "env",
      projectId: "project",
      deletionRequestedAt: "2026-11-05",
      [field]:
        "Cannot remove /Users/private/worktree: https://example.com/?token=secret-value C:\\Users\\private",
    });
    expect(summary?.deleteFailure).toBe("Deletion failed. Retry on the owning machine.");
    expect(JSON.stringify(summary)).not.toContain("private");
    expect(JSON.stringify(summary)).not.toContain("secret-value");
    expect(JSON.stringify(summary)).not.toContain("example.com");
  });
}

test("an unread reason travels only as a known word, and only while something is unread", () => {
  // The summary's list is the environments contract's list.
  expect([...NODE_UNREAD_REASONS].sort()).toEqual(
    [...EnvironmentUnreadReasonSchema.literals].sort(),
  );
  const summary = (raw: Record<string, unknown>) =>
    toNodeEnvironmentSummary("bk_test" as never, { id: "e", projectId: "p", ...raw })!;
  expect(summary({ hasUnreadWork: true, unreadReason: "agent_question" }).unreadReason).toBe(
    "agent_question",
  );
  for (const raw of [
    { hasUnreadWork: false, unreadReason: "agent_question" },
    { hasUnreadWork: true, unreadReason: "Which API should this use?" },
    { hasUnreadWork: true },
  ]) {
    expect(Object.keys(summary(raw))).not.toContain("unreadReason");
  }
});

test("summary reads ask the node to leave settled opening prompts out (network-bytes 1002)", () => {
  expect(NODE_SUMMARY_ENVIRONMENT_READ_ARGS).toMatchObject({
    includePrMonitorHealth: true,
    omitSettledInitialPrompt: true,
  });
});

test("an environment summary is the same with or without the opening prompt", () => {
  const nodeId = "bk_test" as BackendId;
  const row = { id: "e1", projectId: "p1", name: "feature", status: "running" };
  const withPrompt = toNodeEnvironmentSummary(nodeId, {
    ...row,
    initialPrompt: "Build the whole thing. ".repeat(200),
  });
  const withMarker = toNodeEnvironmentSummary(nodeId, { ...row, hasInitialPrompt: true });
  const bare = toNodeEnvironmentSummary(nodeId, row);
  expect(withPrompt).toEqual(bare);
  expect(withMarker).toEqual(bare);
  expect(JSON.stringify(withPrompt)).not.toContain("Build the whole thing");
});

test("alerts project only bounded tab references, including a failure behind another bell", () => {
  const raw = {
    id: "e",
    projectId: "p",
    status: "running",
    hasUnreadWork: true,
    lifecycleError: "private error text",
    unreadReason: "agent_question",
    unreadSessionEntries: [
      { sessionKey: "env-e:agent:one", reason: "agent_failed", activityAt: "2026-12-17T10:00:00Z" },
      { sessionKey: "env-e:two", reason: "agent_question" },
      { sessionKey: "env-e:three", reason: "agent_finished" },
      { sessionKey: "env-other:four", reason: "agent_failed" },
      { sessionKey: "env-e:" + "x".repeat(2048), reason: "agent_failed" },
      null,
    ],
  };
  const summary = toNodeEnvironmentSummary("bk_test" as BackendId, raw);
  expect(summary?.alertTabs).toEqual([
    { tabId: "agent:one", reason: "agent_failed", activityAt: "2026-12-17T10:00:00Z" },
    { tabId: "two", reason: "agent_question" },
  ]);
  // Finished work travels apart, so an older reader never takes it for an alert.
  expect(summary?.finishedTabs).toEqual([{ tabId: "three" }]);
  expect(summary?.environmentFinished).toBeUndefined();
  expect(summary?.lifecycleFailed).toBe(true);
  expect(JSON.stringify(summary)).not.toContain("private error text");
  expect(
    toNodeEnvironmentSummary("bk_test" as BackendId, { ...raw, hasUnreadWork: false })?.alertTabs,
  ).toBeUndefined();
});

test("an owner without per-session entries gives every unread key the environment's reason and time", () => {
  const summary = toNodeEnvironmentSummary("bk_test" as BackendId, {
    id: "e",
    projectId: "p",
    status: "running",
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    lastActivityAt: "2026-12-17T10:00:00Z",
    unreadSessionKeys: ["env-e:one", "env-other:two", 7, "env-e:three"],
  });
  expect(summary?.alertTabs).toEqual([
    { tabId: "one", reason: "agent_failed", activityAt: "2026-12-17T10:00:00Z" },
    { tabId: "three", reason: "agent_failed", activityAt: "2026-12-17T10:00:00Z" },
  ]);
});

test("waiting tmux tabs and an environment-wide failure time are projected, bounded and validated", () => {
  const raw = {
    id: "e",
    projectId: "p",
    status: "running",
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    unreadEnvironmentReason: "agent_failed",
    unreadEnvironmentFailureAt: "2026-12-17T11:00:00Z",
    waitingTmuxTabs: [
      { tabId: "a", since: "2026-12-17T10:00:00Z" },
      { tabId: "b", since: "not a time" },
      { tabId: "", since: "2026-12-17T10:00:00Z" },
      null,
      ...Array.from({ length: 40 }, (_, index) => ({
        tabId: `t${index}`,
        since: "2026-12-17T10:00:00Z",
      })),
    ],
  };
  const summary = toNodeEnvironmentSummary("bk_test" as BackendId, raw);
  expect(summary?.waitingTmuxTabs?.[0]).toEqual({ tabId: "a", since: "2026-12-17T10:00:00Z" });
  expect(summary?.waitingTmuxTabs?.length).toBeLessThanOrEqual(32);
  expect(summary?.environmentFailureAt).toBe("2026-12-17T11:00:00Z");
  // An environment-wide question covers the failure without settling it.
  const asked = toNodeEnvironmentSummary("bk_test" as BackendId, {
    ...raw,
    unreadReason: "agent_question",
    unreadEnvironmentReason: "agent_question",
  });
  expect(asked?.environmentFailureAt).toBe("2026-12-17T11:00:00Z");
  const cleared = toNodeEnvironmentSummary("bk_test" as BackendId, {
    ...raw,
    unreadEnvironmentReason: undefined,
    waitingTmuxTabs: [],
  });
  expect(cleared?.environmentFailureAt).toBeUndefined();
  expect(cleared?.waitingTmuxTabs).toBeUndefined();
});

test("a record's failures read as its summary carries them, and its source is a fixed word", () => {
  const at = "2026-12-17T11:00:00Z";
  const raw = {
    id: "e",
    projectId: "p",
    hasUnreadWork: true,
    unreadReason: "agent_question",
    unreadSessionEntries: [
      { sessionKey: "env-e:asked", reason: "agent_question", activityAt: at },
      { sessionKey: "env-e:failed", reason: "agent_failed", activityAt: at },
      { sessionKey: "multi-review:r:interactive", reason: "agent_failed", activityAt: at },
    ],
    unreadEnvironmentReason: "agent_failed",
    unreadEnvironmentFailureAt: at,
    unreadEnvironmentFailureSource: "build-pipeline",
  };
  const summary = toNodeEnvironmentSummary("bk_test" as BackendId, raw)!;
  expect(summary.environmentFailureSource).toBe("build-pipeline");
  expect(recordUnreadFailures(raw)).toEqual([
    { tabId: "failed", at },
    { at, source: "build-pipeline" },
  ]);
  expect(recordUnreadFailures(raw)).toEqual(unreadFailures(summary));
  // An environment-wide question covers the build's failure without settling it.
  expect(recordUnreadFailures({ ...raw, unreadEnvironmentReason: "agent_question" })).toEqual(
    recordUnreadFailures(raw),
  );
  // An unknown word from a newer owner is dropped, and nothing unread has none.
  const other = { ...raw, unreadEnvironmentFailureSource: "something-new" };
  expect(
    toNodeEnvironmentSummary("bk_test" as BackendId, other)?.environmentFailureSource,
  ).toBeUndefined();
  expect(recordUnreadFailures({ ...raw, hasUnreadWork: false })).toEqual([]);
});

test("a failure's reason travels as a known code only, for a tab and for the environment", () => {
  const raw = (tabReason: unknown, wideReason: unknown) => ({
    id: "env-1",
    projectId: "p",
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    unreadEnvironmentReason: "agent_failed",
    unreadEnvironmentFailureAt: "2026-12-01T10:00:00.000Z",
    unreadEnvironmentFailureReason: wideReason,
    unreadSessionEntries: [
      {
        sessionKey: "env-env-1:tab",
        reason: "agent_failed",
        activityAt: "2026-12-01T09:00:00.000Z",
        failureReason: tabReason,
      },
      // A later finish of the same record holds no failure to explain.
      {
        sessionKey: "env-env-1:done",
        reason: "agent_finished",
        activityAt: "2026-12-01T09:00:00.000Z",
        failureReason: "usage-limit",
      },
    ],
  });
  const known = raw("interrupted-update", "tests-failed");
  const summary = toNodeEnvironmentSummary("node" as BackendId, known)!;
  expect(summary.alertTabs).toEqual([
    {
      tabId: "tab",
      reason: "agent_failed",
      activityAt: "2026-12-01T09:00:00.000Z",
      failureReason: "interrupted-update",
    },
  ]);
  expect(summary.environmentFailureReason).toBe("tests-failed");
  expect(JSON.stringify(summary.finishedTabs)).not.toContain("usage-limit");
  expect(recordUnreadFailures(known)).toEqual([
    { tabId: "tab", at: "2026-12-01T09:00:00.000Z", reason: "interrupted-update" },
    { at: "2026-12-01T10:00:00.000Z", reason: "tests-failed" },
  ]);
  const text = raw("Error in /home/someone: sk-secret", "a-newer-code");
  expect(JSON.stringify(toNodeEnvironmentSummary("node" as BackendId, text))).not.toMatch(
    /secret|newer/,
  );
  // The mark itself stays, with its general words.
  expect(recordUnreadFailures(text)).toHaveLength(2);
});

test("the one failure without a tab is the newest: the environment's own or a session's", () => {
  const time = (hour: number) => `2026-12-01T${String(hour).padStart(2, "0")}:00:00.000Z`;
  const session = (hour: number, failureReason?: unknown, sessionKey?: string) => ({
    sessionKey: sessionKey ?? `multi-review:review-${hour}:interactive`,
    reason: "agent_failed",
    activityAt: time(hour),
    failureReason,
  });
  const raw = (sessions: unknown[], own: Record<string, unknown> = {}) => ({
    id: "env-1",
    projectId: "p",
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    unreadSessionEntries: sessions,
    ...own,
  });
  const build = {
    unreadEnvironmentReason: "agent_failed",
    unreadEnvironmentFailureAt: time(12),
    unreadEnvironmentFailureSource: "build-pipeline",
    unreadEnvironmentFailureReason: "step-verify",
  };
  const told = (record: Record<string, unknown>) => {
    const failures = recordUnreadFailures(record);
    // Another machine's row reads the summary, this machine's own the record.
    expect(unreadFailures(toNodeEnvironmentSummary("node" as BackendId, record)!)).toEqual(
      failures,
    );
    return newestFailuresFirst(failures);
  };

  expect(told(raw([session(10, "usage-limit"), session(11, "interrupted-update")]))).toEqual([
    { at: time(11), reason: "interrupted-update" },
  ]);
  // An older cause is not the newest failure's.
  expect(told(raw([session(10, "usage-limit"), session(11)]))).toEqual([{ at: time(11) }]);

  // Newer than a failed tab, it is told first; older, second.
  const tab = session(11, "usage-limit", "env-env-1:tab");
  expect(told(raw([tab, session(12, "interrupted-update")]))).toEqual([
    { at: time(12), reason: "interrupted-update" },
    { tabId: "tab", at: time(11), reason: "usage-limit" },
  ]);
  expect(told(raw([tab, session(10, "interrupted-update")]))[0]).toMatchObject({ tabId: "tab" });

  // Newer than a build's failure, it stands in its place, and nothing of the build's sticks.
  expect(told(raw([session(13, "interrupted-update")], build))).toEqual([
    { at: time(13), reason: "interrupted-update" },
  ]);
  expect(told(raw([session(13)], build))).toEqual([{ at: time(13) }]);
  expect(told(raw([session(11, "interrupted-update")], build))).toEqual([
    { at: time(12), source: "build-pipeline", reason: "step-verify" },
  ]);
});

test("a failed session without a tab or a readable time still gives its reason", () => {
  const raw = {
    id: "env-1",
    projectId: "p",
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    unreadSessionEntries: [
      {
        sessionKey: "multi-review:review-1:interactive",
        reason: "agent_failed",
        failureReason: "network-problem",
      },
    ],
  };
  expect(recordUnreadFailures(raw)).toEqual([{ reason: "network-problem" }]);
});

test("requests left with the user and an environment-wide finish time are projected and validated", () => {
  const since = "2026-12-17T10:00:00Z";
  const raw = {
    id: "e",
    projectId: "p",
    status: "running",
    hasUnreadWork: true,
    unreadReason: "terminal_finished",
    unreadEnvironmentReason: "terminal_finished",
    unreadEnvironmentFinishedAt: since,
    pendingUserRequests: [
      { id: "credential:1", kind: "credential", since, label: "never sent" },
      { id: "card:1", kind: "unknown", since },
      { id: "", kind: "card", since },
      null,
      ...Array.from({ length: 40 }, (_, index) => ({
        id: `shell:${index}`,
        kind: "shell",
        tabId: "t",
        since,
      })),
    ],
  };
  const summary = toNodeEnvironmentSummary("bk_test" as BackendId, raw);
  expect(summary?.userRequests?.slice(0, 2)).toEqual([
    { id: "credential:1", kind: "credential", since },
    { id: "shell:0", kind: "shell", tabId: "t", since },
  ]);
  expect(summary?.userRequests?.length).toBeLessThanOrEqual(32);
  expect(summary?.environmentFinishedAt).toBe(since);
  const settled = toNodeEnvironmentSummary("bk_test" as BackendId, {
    ...raw,
    hasUnreadWork: false,
    pendingUserRequests: undefined,
  });
  expect(settled?.environmentFinishedAt).toBeUndefined();
  expect(settled?.userRequests).toBeUndefined();
});

test("a row relays its machine's merge setting and its pipeline's result, without the reason", () => {
  const prUrl = "https://github.com/o/r/pull/1";
  const relay = (raw: Record<string, unknown>) =>
    toNodeEnvironmentSummary("bk_leaf" as BackendId, { id: "e1", projectId: "p1", prUrl, ...raw })!;
  const prPipelineResult = {
    status: "failed",
    prUrl,
    source: "merge-check",
    checkId: "check-1",
    reason: "A test fails.",
  };
  expect(relay({ prRequireChecks: false, prPipelineResult })).toMatchObject({
    prRequireChecks: false,
    prPipelineResult: { status: "failed", source: "merge-check", checkId: "check-1" },
  });
  expect(relay({ prPipelineResult }).prPipelineResult).not.toHaveProperty("reason");
  // Nor its progress, which changes every few seconds.
  const running = {
    ...prPipelineResult,
    status: "running",
    since: "2026-12-26T10:00:00.000Z",
    tests: { done: 3, total: 12 },
    retryAt: "2026-12-26T10:05:00.000Z",
  };
  expect(relay({ prPipelineResult: running }).prPipelineResult).toEqual({
    status: "running",
    source: "merge-check",
    checkId: "check-1",
  });
  // A result for another pull request, and an older machine.
  expect(
    relay({ prPipelineResult: { ...prPipelineResult, prUrl: `${prUrl}0` } }),
  ).not.toHaveProperty("prPipelineResult");
  expect(relay({})).not.toHaveProperty("prRequireChecks");
});
