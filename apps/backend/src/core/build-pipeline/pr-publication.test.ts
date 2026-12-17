/**
 * The PR stage's publication evidence: who owns the next turn after a PR
 * session (the resolver, the PR model again, or nobody while GitHub catches
 * up), and which observations still describe the branch.
 */
import { describe, expect, setSystemTime, test } from "bun:test";
import type { BuildPipeline, PipelineSession } from "@orkestrator/protocol/build-pipeline";
import type { BuildPipelineService } from "./service.js";
import type { BuildPipelineServiceOptions } from "./context.js";
import { pipeline, startInput, withService } from "./service-test-support.js";
import type { StorageService } from "../storage/service.js";
import {
  type LocalResolutionState,
  type PublicationEvidence,
  readPublicationState,
  trackedChangesDigest,
} from "./branch-push.js";
import {
  PR_PUBLICATION_WAIT_MS,
  prConflictHandoffs,
  publicationWaitExpired,
  recordPublication,
} from "./pr-publication.js";

const OLD = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const TICKET = "task-default";
const KANBAN_SOURCE = { type: "kanban", taskId: TICKET } as const;

async function advanceUntil(
  service: BuildPipelineService,
  storage: StorageService,
  id: string,
  done: (snapshot: BuildPipeline) => boolean,
): Promise<BuildPipeline> {
  for (let pass = 0; pass < 30; pass += 1) {
    const snapshot = await pipeline(storage, id);
    if (done(snapshot)) return snapshot;
    await service.advanceNow(id);
  }
  throw new Error(`Pipeline stuck in ${(await pipeline(storage, id)).phase}`);
}

const finished = (snapshot: BuildPipeline) =>
  snapshot.phase === "complete" || snapshot.phase === "failed";

const livePr = (snapshot: BuildPipeline) =>
  snapshot.sessions.filter((session) => session.phase === "pr" && !session.supersededBy).at(-1);

/**
 * A model of the workspace and origin, answering the publication check the
 * way `readPublicationState` does: an accepted head the workspace and origin
 * both still hold skips the merge check; otherwise the merge check decides.
 */
function fakeGit(initial: { local: string; remote: string | null; conflicts: boolean }) {
  const git = { ...initial, calls: [] as Array<[string, string | null]> };
  const answer = (state: PublicationEvidence["state"]): PublicationEvidence => ({
    state,
    branch: "build",
    head: git.local,
    remoteHead: git.remote,
  });
  const publicationState: NonNullable<BuildPipelineServiceOptions["publicationState"]> = async (
    _environmentId,
    target,
    acceptedHead,
  ) => {
    git.calls.push([target, acceptedHead]);
    if (acceptedHead !== null && acceptedHead === git.local && git.remote === git.local)
      return answer("pushed");
    if (git.conflicts) return answer("conflict");
    if (git.local !== git.remote)
      throw new Error(
        "The PR stage ended without pushing the workspace commit. Retry the PR stage.",
      );
    return answer("pushed");
  };
  const branchPushState: NonNullable<
    BuildPipelineServiceOptions["branchPushState"]
  > = async () => ({
    branch: "build",
    head: git.local,
    remoteHead: git.remote,
  });
  return { git, publicationState, branchPushState };
}

describe("PR publication and conflict resolution", () => {
  test("a blocked publication hands off locally and returns to the PR model on the pinned target", async () => {
    const fake = fakeGit({ local: A, remote: null, conflicts: true });
    await withService(
      async (service, storage, provider, _invocations, controls) => {
        await storage.updateRepositoryConfig("project-1", {
          defaultBranch: "main",
          prBaseBranch: "dev",
        });
        const detected = { ...controls.detection!, baseBranch: "dev", headSha: B };
        controls.detection = null;
        provider.runningPhases.add("resolve-conflicts");
        const { id } = await service.start(
          startInput({
            steps: {
              pr: { agent: "claude", model: "small-pr" },
              "resolve-conflicts": { agent: "claude", model: "strong-resolver" },
            },
          }),
        );
        const resolving = await advanceUntil(
          service,
          storage,
          id,
          (p) => p.phase === "resolving-conflicts",
        );
        expect(resolving.sessions.at(-2)?.prPublication).toBe("conflict");
        expect(resolving.sessions.at(-2)?.prPublishedHead).toBe(A);
        expect(resolving.shippedPullRequestUrl).toBeUndefined();
        expect(provider.sent.at(-1)?.prompt).toContain("Do not push the branch");
        expect(provider.sent.at(-1)?.prompt).toContain(
          'git fetch --no-tags origin "refs/heads/dev"',
        );
        await service.pause(id);
        await storage.updateRepositoryConfig("project-1", {
          defaultBranch: "main",
          prBaseBranch: "release",
        });
        provider.runningPhases.delete("resolve-conflicts");
        await service.resume(id);
        await service.advanceNow(id);
        expect(
          provider.sent.some(({ prompt }) =>
            prompt.includes("Do not push or change any pull request"),
          ),
        ).toBe(true);
        await advanceUntil(service, storage, id, (p) => p.phase === "creating-pr");
        expect(provider.sent.at(-1)?.prompt).toContain("gh pr create --base dev");
        // The second PR session pushes the resolution and opens the PR.
        Object.assign(fake.git, { local: B, remote: B, conflicts: false });
        controls.detection = detected;
        const result = await advanceUntil(service, storage, id, finished);
        expect(result.phase).toBe("complete");
        expect(fake.git.calls).toEqual([
          ["dev", null],
          ["dev", B],
        ]);
        expect(provider.created.slice(-3).map((c) => [c.phase, c.options?.model])).toEqual([
          ["pr", "small-pr"],
          ["resolve-conflicts", "strong-resolver"],
          ["pr", "small-pr"],
        ]);
      },
      { publicationState: fake.publicationState },
    );
  });

  test("a repeat PR session after a local resolution does not adopt a reused environment's older PR", async () => {
    const fake = fakeGit({ local: A, remote: null, conflicts: true });
    await withService(
      async (service, storage, provider, _invocations, controls) => {
        const older = "https://github.com/acme/repo/pull/99";
        await storage.updateEnvironment("env-1", { prUrl: older, prState: "merged" });
        controls.detection = null;
        const { id } = await service.start(startInput());
        await advanceUntil(service, storage, id, (p) => p.phase === "resolving-conflicts");
        await advanceUntil(service, storage, id, (p) => p.phase === "creating-pr");
        const prompt = provider.sent.at(-1)!.prompt;
        expect(prompt).toContain("Create the pull request for the completed work.");
        expect(prompt).not.toContain(older);
      },
      { publicationState: fake.publicationState },
    );
  });

  test("waits for GitHub to compute mergeability before deciding whether to resolve", async () => {
    await withService(async (service, storage, provider, _invocations, controls) => {
      controls.detection = { ...controls.detection!, hasMergeConflicts: null };
      const { id } = await service.start(startInput());
      await advanceUntil(service, storage, id, (p) => p.phase === "creating-pr");
      await service.advanceNow(id);
      expect((await pipeline(storage, id)).phase).toBe("creating-pr");
      controls.detection = { ...controls.detection!, hasMergeConflicts: true };
      await service.advanceNow(id);
      expect((await pipeline(storage, id)).phase).toBe("resolving-conflicts");
      expect(provider.sent.at(-1)?.prompt).toContain("push it");
      controls.detection = { ...controls.detection!, hasMergeConflicts: false };
      expect((await advanceUntil(service, storage, id, finished)).phase).toBe("complete");
      expect(provider.created.filter((c) => c.phase === "pr")).toHaveLength(1);
    });
  });

  test("unfinished local resolution stays with the resolver", async () => {
    await withService(
      async (service, storage, provider, _invocations, controls) => {
        controls.detection = null;
        const { id } = await service.start(startInput());
        await advanceUntil(service, storage, id, (p) => p.phase === "resolving-conflicts");
        controls.uncommittedPaths = ["unfinished.ts"];
        const result = await advanceUntil(service, storage, id, finished);
        expect(result.failureContext?.phase).toBe("resolving-conflicts");
        expect(provider.created.filter((c) => c.phase === "pr")).toHaveLength(1);
        await service.retryStage(id);
        expect(provider.sent.at(-1)?.prompt).toContain("Do not push the branch");
      },
      { publicationState: fakeGit({ local: A, remote: null, conflicts: true }).publicationState },
    );
  });

  test("Git's resolution state, not untracked files, decides whether a local resolution finished", async () => {
    const fake = fakeGit({ local: A, remote: null, conflicts: true });
    // `notes.md` was already modified before the conflict; it is not resolution work.
    const baseline = trackedChangesDigest(["notes.md"]);
    let resolution: LocalResolutionState = {
      operation: null,
      unmergedPaths: 0,
      trackedChanges: baseline,
    };
    await withService(
      async (service, storage, provider, _invocations, controls) => {
        controls.detection = null;
        provider.runningPhases.add("resolve-conflicts");
        const { id } = await service.start(startInput());
        const resolving = await advanceUntil(
          service,
          storage,
          id,
          (p) => p.phase === "resolving-conflicts",
        );
        expect(livePr(resolving)?.prTrackedBaseline).toBe(baseline);
        // Resolved entirely to the current side and staged: porcelain shows
        // nothing, but MERGE_HEAD still says the merge is unfinished.
        resolution = { operation: "merge", unmergedPaths: 0, trackedChanges: baseline };
        provider.runningPhases.delete("resolve-conflicts");
        let result = await advanceUntil(service, storage, id, finished);
        expect(result.failureContext?.phase).toBe("resolving-conflicts");
        expect(result.error).toContain("merge is still in progress");
        // A new tracked edit left uncommitted is unfinished resolution work.
        resolution = {
          operation: null,
          unmergedPaths: 0,
          trackedChanges: trackedChangesDigest(["notes.md", "src/merged.ts"]),
        };
        await service.retryStage(id);
        result = await advanceUntil(service, storage, id, finished);
        expect(result.error).toContain("left tracked changes uncommitted");
        resolution = { operation: null, unmergedPaths: 1, trackedChanges: baseline };
        await service.retryStage(id);
        result = await advanceUntil(service, storage, id, finished);
        expect(result.error).toContain("1 conflicted path remain");
        // Committed: only the pre-existing change is left, and the PR model publishes.
        resolution = { operation: null, unmergedPaths: 0, trackedChanges: baseline };
        Object.assign(fake.git, { local: B, remote: B, conflicts: false });
        controls.detection = {
          url: "https://github.com/acme/repo/pull/1",
          state: "open",
          hasMergeConflicts: false,
          baseBranch: "main",
          headSha: B,
        };
        await service.retryStage(id);
        result = await advanceUntil(service, storage, id, finished);
        expect(result.phase).toBe("complete");
        expect(provider.created.filter((c) => c.phase === "pr")).toHaveLength(2);
      },
      {
        publicationState: fake.publicationState,
        localResolutionState: async () => resolution,
      },
    );
  });

  test("bounds repeated conflicts, and a retry gets fresh resolution attempts", async () => {
    const fake = fakeGit({ local: A, remote: null, conflicts: true });
    await withService(
      async (service, storage, provider, _invocations, controls) => {
        const { id } = await service.start(startInput());
        let result = await advanceUntil(service, storage, id, finished);
        expect(result.phase).toBe("failed");
        expect(result.error).toContain("three resolution attempts");
        expect(provider.created.filter((c) => c.phase === "resolve-conflicts")).toHaveLength(3);
        // The target is fixed; the retry must reach the resolver again.
        await service.retryStage(id);
        await advanceUntil(service, storage, id, (p) => p.phase === "resolving-conflicts");
        expect(provider.created.filter((c) => c.phase === "resolve-conflicts")).toHaveLength(4);
        Object.assign(fake.git, { local: B, remote: B, conflicts: false });
        controls.detection = { ...controls.detection!, headSha: B };
        result = await advanceUntil(service, storage, id, finished);
        expect(result.phase).toBe("complete");
      },
      { publicationState: fake.publicationState },
    );
  });

  test("an older merged PR of a reused branch neither completes the run nor closes its ticket", async () => {
    const fake = fakeGit({ local: A, remote: null, conflicts: true });
    await withService(
      async (service, storage, provider, invocations, controls) => {
        const older = "https://github.com/acme/repo/pull/7";
        controls.detection = {
          url: older,
          state: "merged",
          hasMergeConflicts: null,
          baseBranch: "main",
          headSha: OLD,
        };
        provider.runningPhases.add("resolve-conflicts");
        const { id } = await service.start(startInput({ source: KANBAN_SOURCE }));
        const resolving = await advanceUntil(
          service,
          storage,
          id,
          (p) => p.phase === "resolving-conflicts",
        );
        expect(resolving.shippedPullRequestUrl).toBeUndefined();
        expect((await storage.getEnvironment("env-1"))?.prUrl).toBeNull();
        expect(
          invocations.some(({ command }) => command === "close_kanban_task_for_merged_pr"),
        ).toBe(false);
        expect(provider.sent.at(-1)?.prompt).toContain("Do not push the branch");
      },
      { publicationState: fake.publicationState, branchPushState: fake.branchPushState },
    );
  });

  test("a merged PR that carried the workspace commit completes, after its branch was deleted", async () => {
    const fake = fakeGit({ local: A, remote: null, conflicts: false });
    await withService(
      async (service, storage, _provider, invocations, controls) => {
        const url = "https://github.com/acme/repo/pull/8";
        controls.detection = {
          url,
          state: "merged",
          hasMergeConflicts: null,
          baseBranch: "main",
          headSha: A,
        };
        const { id } = await service.start(startInput({ source: KANBAN_SOURCE }));
        const result = await advanceUntil(service, storage, id, finished);
        expect(result.phase).toBe("complete");
        expect(result.shippedPullRequestUrl).toBe(url);
        expect(
          invocations.some(({ command }) => command === "close_kanban_task_for_merged_pr"),
        ).toBe(true);
        // The merge was taken from GitHub; Git was not asked to publish again.
        expect(fake.git.calls).toEqual([]);
      },
      { publicationState: fake.publicationState, branchPushState: fake.branchPushState },
    );
  });

  test("a push proof is checked again on every pass and stops counting once the branch moves", async () => {
    const fake = fakeGit({ local: B, remote: B, conflicts: false });
    await withService(
      async (service, storage, _provider, _invocations, controls) => {
        controls.detection = null;
        const { id } = await service.start(startInput());
        const waiting = await advanceUntil(
          service,
          storage,
          id,
          (p) => livePr(p)?.prPublication === "pushed",
        );
        expect(waiting.phase).toBe("creating-pr");
        expect(livePr(waiting)?.prPublishedHead).toBe(B);
        expect(fake.git.calls.at(-1)).toEqual(["main", null]);
        await service.advanceNow(id);
        expect(fake.git.calls.at(-1)).toEqual(["main", B]);
        // Another turn moved the branch to work that conflicts, while GitHub
        // finally indexes a PR whose head is the earlier push.
        Object.assign(fake.git, { local: C, remote: C, conflicts: true });
        controls.detection = {
          url: "https://github.com/acme/repo/pull/1",
          state: "open",
          hasMergeConflicts: false,
          baseBranch: "main",
          headSha: B,
        };
        await service.advanceNow(id);
        const after = await pipeline(storage, id);
        expect(after.phase).toBe("resolving-conflicts");
        expect(after.sessions.find((s) => s.phase === "pr")?.prPublishedHead).toBe(C);
      },
      { publicationState: fake.publicationState },
    );
  });

  test("GitHub's answer about an older head neither completes the run nor skips the resolver", async () => {
    const fake = fakeGit({ local: B, remote: B, conflicts: false });
    await withService(
      async (service, storage, provider, _invocations, controls) => {
        controls.detection = {
          url: "https://github.com/acme/repo/pull/1",
          state: "open",
          hasMergeConflicts: false,
          baseBranch: "main",
          headSha: A,
        };
        const { id } = await service.start(startInput());
        await advanceUntil(service, storage, id, (p) => livePr(p)?.prPublication === "pushed");
        await service.advanceNow(id);
        await service.advanceNow(id);
        expect((await pipeline(storage, id)).phase).toBe("creating-pr");
        controls.detection = { ...controls.detection, headSha: B, hasMergeConflicts: true };
        await service.advanceNow(id);
        expect((await pipeline(storage, id)).phase).toBe("resolving-conflicts");
        expect(provider.sent.at(-1)?.prompt).toContain("push it");
      },
      { publicationState: fake.publicationState },
    );
  });

  test.each([
    ["no pull request", null, "has not shown a pull request"],
    ["unknown mergeability", "open", "can merge commit bbbbbbbbbbbb"],
  ] as const)(
    "a proven push waits for GitHub for a bounded time: %s",
    async (_name, state, message) => {
      const fake = fakeGit({ local: B, remote: B, conflicts: false });
      try {
        await withService(
          async (service, storage, _provider, _invocations, controls) => {
            controls.detection = state
              ? {
                  url: "https://github.com/acme/repo/pull/1",
                  state,
                  hasMergeConflicts: null,
                  baseBranch: "main",
                  headSha: B,
                }
              : null;
            const { id } = await service.start(startInput());
            await advanceUntil(service, storage, id, (p) => livePr(p)?.prPublication === "pushed");
            await service.advanceNow(id);
            expect((await pipeline(storage, id)).phase).toBe("creating-pr");
            setSystemTime(new Date(Date.now() + PR_PUBLICATION_WAIT_MS + 60_000));
            const result = await advanceUntil(service, storage, id, finished);
            expect(result.phase).toBe("failed");
            expect(result.failureContext?.phase).toBe("creating-pr");
            expect(result.error).toContain(message);
            expect(result.error).toContain("Retry the PR stage");
          },
          { publicationState: fake.publicationState },
        );
      } finally {
        setSystemTime();
      }
    },
  );

  test("resuming a paused PR session discards its publication evidence", async () => {
    const fake = fakeGit({ local: B, remote: B, conflicts: false });
    await withService(
      async (service, storage, provider, _invocations, controls) => {
        controls.detection = null;
        const { id } = await service.start(startInput());
        await advanceUntil(service, storage, id, (p) => livePr(p)?.prPublication === "pushed");
        await service.pause(id);
        provider.runningPhases.add("pr");
        await service.resume(id);
        const resumed = livePr(await pipeline(storage, id))!;
        expect(resumed.prPublication).toBeUndefined();
        expect(resumed.prPublishedHead).toBeUndefined();
        expect(resumed.prRemoteHead).toBeUndefined();
        expect(resumed.prCheckedAt).toBeUndefined();
      },
      { publicationState: fake.publicationState },
    );
  });

  test("Git's own error output never reaches the pipeline error or the issue comment", async () => {
    const secret = "ghs_0123456789abcdefSECRET";
    const privatePath = "/Users/someone/private/worktree";
    let store: StorageService | undefined;
    const shell = {
      git: async (_environment: unknown, args: string[]) =>
        args.includes("--abbrev-ref") ? "build\n" : `${A}\n`,
      remoteGit: async () => {
        throw new Error(
          `fatal: unable to access 'https://x-access-token:${secret}@github.com/acme/repo.git/':\n${privatePath}/.git: Permission denied`,
        );
      },
    };
    await withService(
      async (service, storage, _provider, invocations, controls) => {
        store = storage;
        controls.detection = null;
        const { id } = await service.start(
          startInput({
            source: {
              type: "github",
              repositoryOwner: "acme",
              repositoryName: "repo",
              issueNumber: 1,
              issueUrl: "https://github.com/acme/repo/issues/1",
              status: "open",
            },
          }),
        );
        const result = await advanceUntil(service, storage, id, finished);
        expect(result.phase).toBe("failed");
        expect(result.error).toContain("Git could not read origin");
        for (let pass = 0; pass < 3; pass += 1) await service.advanceNow(id);
        const comments = invocations
          .filter(({ command }) => command === "post_github_completion_comment")
          .map(({ args }) => String(args.body));
        expect(comments.length).toBeGreaterThan(0);
        for (const text of [result.error!, ...comments]) {
          expect(text).not.toContain(secret);
          expect(text).not.toContain(privatePath);
          expect(text).not.toContain("x-access-token");
        }
      },
      {
        publicationState: (environmentId, target, acceptedHead) =>
          readPublicationState(store!, shell as never, environmentId, target, acceptedHead),
      },
    );
  });
});

describe("publication evidence helpers", () => {
  const session = (overrides: Partial<PipelineSession> = {}): PipelineSession =>
    ({
      sessionKey: `s-${Math.random()}`,
      phase: "pr",
      status: "idle",
      startedAt: new Date(0).toISOString(),
      ...overrides,
    }) as PipelineSession;

  test("records a new commit's check time and keeps it while the same commit is rechecked", () => {
    const pr = session();
    const at = "2026-12-17T10:00:00.000Z";
    expect(
      recordPublication(pr, { state: "pushed", branch: "b", head: B, remoteHead: B }, at),
    ).toBe(true);
    expect(pr).toMatchObject({ prPublishedHead: B, prRemoteHead: B, prCheckedAt: at });
    expect(
      recordPublication(
        pr,
        { state: "pushed", branch: "b", head: B, remoteHead: B },
        "2026-12-17T10:05:00.000Z",
      ),
    ).toBe(false);
    expect(pr.prCheckedAt).toBe(at);
    expect(
      recordPublication(
        pr,
        { state: "conflict", branch: "b", head: C, remoteHead: null },
        "2026-12-17T10:06:00.000Z",
      ),
    ).toBe(true);
    expect(pr.prRemoteHead).toBeUndefined();
    expect(pr.prCheckedAt).toBe("2026-12-17T10:06:00.000Z");
  });

  test("only a proven push has a deadline", () => {
    const checkedAt = new Date(0).toISOString();
    expect(
      publicationWaitExpired(
        session({ prPublication: "pushed", prCheckedAt: checkedAt }),
        PR_PUBLICATION_WAIT_MS + 1,
      ),
    ).toBe(true);
    expect(
      publicationWaitExpired(
        session({ prPublication: "pushed", prCheckedAt: checkedAt }),
        PR_PUBLICATION_WAIT_MS,
      ),
    ).toBe(false);
    expect(
      publicationWaitExpired(
        session({ prPublication: "conflict", prCheckedAt: checkedAt }),
        PR_PUBLICATION_WAIT_MS * 2,
      ),
    ).toBe(false);
  });

  test("counts conflict handoffs since the delivery stage last failed, ignoring superseded ones", () => {
    const conflict = (overrides: Partial<PipelineSession> = {}) =>
      session({ prPublication: "conflict", ...overrides });
    const resolver = (overrides: Partial<PipelineSession> = {}) =>
      session({ phase: "resolve-conflicts", ...overrides });
    expect(
      prConflictHandoffs({
        sessions: [conflict(), resolver(), conflict(), resolver(), conflict()],
      }),
    ).toBe(3);
    expect(
      prConflictHandoffs({
        sessions: [conflict(), resolver(), conflict({ status: "error" }), conflict()],
      }),
    ).toBe(1);
    expect(
      prConflictHandoffs({
        sessions: [conflict({ supersededBy: "rewind-1" }), resolver(), conflict()],
      }),
    ).toBe(1);
  });
});
