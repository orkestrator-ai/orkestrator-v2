import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { configureLogger, resetLogger, type LogRecord } from "@orkestrator/protocol/logger";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { lifecycleMachine } from "./build-pipeline/kanban-transitions-test-support.js";
import { withService, startInput, mutateStored } from "./build-pipeline/service-test-support.js";
import {
  githubCompletionMarker,
  GitHubCompletionComments,
  postRecordedGitHubCompletionComment,
  type GitHubCommentTargetResolver,
} from "./github-completion-comments.js";
import { IntegrationLocks } from "./integration-locks.js";
import { LINEAR_WRITE_RETRY_MS } from "./linear/write-drain.js";
import { StorageService } from "./storage/service.js";

/**
 * A GitHub-issue build's completion comment, against real storage and a
 * faked GitHub (docs/architecture/tickets.md, "Completion comments on GitHub
 * issues").
 */

const TOKEN = "github_pat_test_token";
const originalFetch = globalThis.fetch;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  globalThis.fetch = originalFetch;
  resetLogger();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const resolveTarget: GitHubCommentTargetResolver = async () => ({
  token: TOKEN,
  repository: { owner: "acme", name: "web" },
});

/** Issue #7's comments; `down` makes GitHub unreachable. */
function fakeGitHub() {
  const state = { comments: [] as string[], down: false, requests: 0 };
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    state.requests += 1;
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
    if (state.down) throw new TypeError("fetch failed");
    expect(String(url)).toContain("/repos/acme/web/issues/7/comments");
    const answer = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    if ((init?.method ?? "GET") === "GET") {
      return answer(
        state.comments.map((body, index) => ({
          id: index + 1,
          body,
          created_at: "2026-12-03T12:00:00.000Z",
          updated_at: "2026-12-03T12:00:00.000Z",
          user: { login: "ork" },
        })),
      );
    }
    const { body } = JSON.parse(String(init?.body)) as { body: string };
    state.comments.push(body);
    return answer(
      {
        id: state.comments.length,
        body,
        created_at: "2026-12-03T12:00:00.000Z",
        updated_at: "2026-12-03T12:00:00.000Z",
        user: { login: "ork" },
      },
      201,
    );
  }) as unknown as typeof fetch;
  return state;
}

function clock() {
  let now = Date.parse("2026-12-03T12:00:00Z");
  const timers: Array<{ callback: () => void; at: number }> = [];
  return {
    now: () => now,
    schedule: (callback: () => void, delayMs: number) => {
      const timer = { callback, at: now + delayMs };
      timers.push(timer);
      return timer;
    },
    cancel: (timer: unknown) => {
      const index = timers.indexOf(timer as (typeof timers)[number]);
      if (index >= 0) timers.splice(index, 1);
    },
    pending: () => timers.length,
    advance(ms: number) {
      now += ms;
      for (const timer of timers.splice(0)) {
        if (timer.at <= now) timer.callback();
        else timers.push(timer);
      }
    },
  };
}

const githubSource = {
  type: "github",
  repositoryOwner: "acme",
  repositoryName: "web",
  issueNumber: 7,
  issueUrl: "https://github.com/acme/web/issues/7",
  status: "open",
} as BuildPipeline["source"];

/** A machine whose builds end through the real recovery and its queue. */
async function machine() {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "ork-github-comments-"));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const storage = new StorageService(dir);
  await storage.init();
  await storage.addProject({
    id: "project-1",
    name: "Web",
    gitUrl: "https://github.com/acme/web.git",
    localPath: null,
    addedAt: new Date(0).toISOString(),
    order: 0,
  });
  cleanups.push(() => storage.close());
  const locks = new IntegrationLocks();
  const time = clock();
  const queue = new GitHubCompletionComments(locks, time);
  cleanups.push(() => queue.shutdown());
  const life = await lifecycleMachine(storage, "env-1", "project-1", {
    writeGitHubComment: (pipeline, comment) =>
      queue.submit(storage, resolveTarget, pipeline, comment),
    restoreGitHubComment: (pipeline, comment) =>
      queue.restore(storage, resolveTarget, pipeline, comment),
  });
  queue.onPosted((comment) => life.recovery.noteCompletionCommentPosted(comment));
  const pipeline = life.pipeline("GH-7", { source: githubSource });
  await storage.saveBuildPipeline(pipeline.id, "project-1", "env-1", 1, pipeline);
  const stored = async () =>
    (await storage.getBuildPipeline(pipeline.id))?.snapshot as BuildPipeline | undefined;
  return { storage, locks, queue, life, pipeline, time, stored };
}

describe("a GitHub-issue build's completion comment", () => {
  test("is posted as the build completes", async () => {
    const github = fakeGitHub();
    const { storage, queue, life, pipeline, stored } = await machine();
    await life.ended(pipeline, "complete");
    await queue.idle();
    expect(github.comments).toEqual([expect.stringContaining("✅ Orkestrator build completed")]);
    expect(github.comments[0]).toContain(`<!-- orkestrator-github-run:${pipeline.id}:complete -->`);
    expect(await stored()).toMatchObject({ completionCommentStatus: "posted" });
    expect(await storage.githubComments.listGitHubPendingComments()).toEqual([]);
  });

  test("is posted for a completion that follows a failure, once each", async () => {
    const github = fakeGitHub();
    const { life, pipeline, queue, stored } = await machine();
    pipeline.error = "tests failed";
    await life.ended(pipeline, "failed");
    await queue.idle();
    await life.ended(pipeline, "complete");
    await queue.idle();
    expect(github.comments).toEqual([
      expect.stringContaining("❌ Orkestrator build failed"),
      expect.stringContaining("✅ Orkestrator build completed"),
    ]);
    expect(await stored()).toMatchObject({
      phase: "complete",
      completionCommentStatus: "posted",
      completionCommentId: "2",
    });
    // Reconciled again, and ending each way again, adds nothing.
    await life.ended(pipeline, "complete");
    await life.ended(pipeline, "failed");
    expect(github.comments).toHaveLength(2);
  });

  test("a completion recorded without an ending is not taken for this one", async () => {
    const github = fakeGitHub();
    const { storage, life, pipeline } = await machine();
    // As a version before comments were kept per ending recorded a failure.
    github.comments.push(
      `❌ Orkestrator build failed.\n\n<!-- orkestrator-github-run:${pipeline.id} -->`,
    );
    await storage.kanban.saveGitHubCompletionComment({
      pipelineId: pipeline.id,
      repositoryOwner: "acme",
      repositoryName: "web",
      issueNumber: 7,
      status: "posted",
      commentId: "1",
    });
    await life.ended(pipeline, "complete");
    expect(github.comments).toHaveLength(2);
  });

  test("adopts a completion posted under the plain marker before comments were kept per ending", async () => {
    const github = fakeGitHub();
    const { life, pipeline, stored } = await machine();
    github.comments.push(
      `✅ Orkestrator build completed for **Ticket**.\n\n<!-- orkestrator-github-run:${pipeline.id} -->`,
    );
    await life.ended(pipeline, "complete");
    expect(github.comments).toHaveLength(1);
    expect(await stored()).toMatchObject({
      completionCommentStatus: "posted",
      completionCommentId: "1",
    });
  });

  test("is retried with backoff while GitHub is unreachable, and the build then says it was posted", async () => {
    const records: LogRecord[] = [];
    configureLogger({
      sink: (output) => {
        if (output.record) records.push(output.record);
      },
    });
    const github = fakeGitHub();
    github.down = true;
    const { storage, queue, life, pipeline, time, stored } = await machine();
    await life.ended(pipeline, "complete");
    await queue.idle();
    expect(await stored()).toMatchObject({
      completionCommentStatus: "failed",
      completionCommentError: expect.stringContaining(
        "Unable to reach GitHub. Check your network connection and try again. The comment is queued and will be retried.",
      ),
    });
    time.advance(LINEAR_WRITE_RETRY_MS);
    await queue.idle();
    const [pending] = await storage.githubComments.listGitHubPendingComments();
    expect(pending).toMatchObject({ attempts: 2, outcome: "complete" });
    expect(Date.parse(pending!.nextAttemptAt) - time.now()).toBe(2 * LINEAR_WRITE_RETRY_MS);

    github.down = false;
    time.advance(2 * LINEAR_WRITE_RETRY_MS);
    await queue.idle();
    expect(github.comments).toHaveLength(1);
    expect(await storage.githubComments.listGitHubPendingComments()).toEqual([]);
    expect(await stored()).toMatchObject({
      completionCommentStatus: "posted",
      completionCommentId: "1",
    });
    expect(time.pending()).toBe(0);
    expect(JSON.stringify(records)).not.toContain(TOKEN);
    // The comment's text is never logged.
    expect(JSON.stringify(records)).not.toContain("Orkestrator build completed");
  });

  test("outlives the pipeline and its environment, and a restart, and is posted once", async () => {
    const github = fakeGitHub();
    github.down = true;
    const { storage, locks, queue, life, pipeline, time } = await machine();
    await life.ended(pipeline, "complete");
    await queue.idle();
    queue.shutdown();
    await storage.deleteBuildPipelinesByEnvironment("env-1");
    await storage.removeEnvironment("env-1");
    expect(await storage.githubComments.listGitHubPendingComments()).toHaveLength(1);

    github.down = false;
    const next = new GitHubCompletionComments(locks, {
      ...time,
      now: () => time.now() + LINEAR_WRITE_RETRY_MS,
    });
    cleanups.push(() => next.shutdown());
    const noted = mock((comment: Parameters<typeof life.recovery.noteCompletionCommentPosted>[0]) =>
      life.recovery.noteCompletionCommentPosted(comment),
    );
    next.onPosted(noted);
    next.start(storage, resolveTarget);
    await next.idle();
    expect(github.comments).toEqual([expect.stringContaining("✅ Orkestrator build completed")]);
    expect(noted).toHaveBeenCalledTimes(1);
    expect(await storage.githubComments.listGitHubPendingComments()).toEqual([]);
    // Nothing more to do: a further drain posts nothing.
    next.requestDrain();
    await next.idle();
    expect(github.comments).toHaveLength(1);
  });

  test("an answer lost after GitHub accepted the comment is not posted twice", async () => {
    const github = fakeGitHub();
    const { storage, queue, pipeline, time } = await machine();
    // GitHub has it, but neither the record nor the pipeline knows.
    github.comments.push(
      `✅ Orkestrator build completed.\n\n<!-- orkestrator-github-run:${pipeline.id}:complete -->`,
    );
    pipeline.phase = "complete";
    await storage.saveBuildPipeline(pipeline.id, "project-1", "env-1", 1, pipeline);
    await queue.restore(storage, resolveTarget, pipeline, { outcome: "complete", body: "Done" });
    time.advance(0);
    await queue.idle();
    expect(github.comments).toHaveLength(1);
    expect(await storage.githubComments.listGitHubPendingComments()).toEqual([]);
  });

  test("a later ending replaces a comment still queued for an earlier one", async () => {
    const github = fakeGitHub();
    github.down = true;
    const { storage, queue, life, pipeline, time } = await machine();
    pipeline.error = "tests failed";
    await life.ended(pipeline, "failed");
    await life.ended(pipeline, "complete");
    await queue.idle();
    expect(await storage.githubComments.listGitHubPendingComments()).toMatchObject([
      { pipelineId: pipeline.id, outcome: "complete" },
    ]);
    github.down = false;
    time.advance(LINEAR_WRITE_RETRY_MS);
    await queue.idle();
    expect(github.comments).toEqual([expect.stringContaining("✅ Orkestrator build completed")]);
  });

  test("a newer failure replaces a queued success, and a stale submit cannot replace it", async () => {
    const github = fakeGitHub();
    github.down = true;
    const { storage, queue, life, pipeline, time, stored } = await machine();
    await life.ended(pipeline, "complete");
    const earlier = { ...pipeline };
    await life.ended(pipeline, "failed");
    await expect(
      queue.submit(storage, resolveTarget, earlier, {
        outcome: "complete",
        body: "Earlier ending",
      }),
    ).rejects.toThrow("A later ending");
    await queue.idle();
    expect(await storage.githubComments.listGitHubPendingComments()).toMatchObject([
      { pipelineId: pipeline.id, outcome: "failed", attempts: 1 },
    ]);
    github.down = false;
    time.advance(LINEAR_WRITE_RETRY_MS);
    await queue.idle();
    expect(github.comments).toEqual([expect.stringContaining("❌ Orkestrator build failed")]);
    expect(await stored()).toMatchObject({ phase: "failed", completionCommentStatus: "posted" });
  });

  test("Restart Step followed by cancellation delivers the new failed ending", async () => {
    const github = fakeGitHub();
    github.down = true;
    const time = clock();
    const queue = new GitHubCompletionComments(new IntegrationLocks(), time);
    cleanups.push(() => queue.shutdown());
    let queueStorage: StorageService;
    await withService(
      async (service, storage) => {
        queueStorage = storage;
        await storage.addProject({
          id: "project-1",
          name: "Web",
          gitUrl: "https://github.com/acme/web.git",
          localPath: null,
          addedAt: new Date(0).toISOString(),
          order: 0,
        });
        queue.onPosted((comment) => service.noteCompletionCommentPosted(comment));
        const started = await service.start(startInput({ source: githubSource }));
        for (let pass = 0; pass < 6; pass += 1) {
          await service.advanceNow(started.id);
        }
        const queued = await storage.githubComments.listGitHubPendingComments();
        expect(queued).toMatchObject([{ outcome: "complete" }]);
        const completed = (await storage.getBuildPipeline(started.id))?.snapshot as BuildPipeline;
        const build = completed.sessions.find(({ phase }) => phase === "build");
        expect(build).toBeDefined();
        await service.restartStep(started.id, build!.sessionKey);
        await service.cancel(started.id);
        await queue.idle();
        expect(await storage.githubComments.listGitHubPendingComments()).toMatchObject([
          { pipelineId: started.id, outcome: "failed" },
        ]);
        github.down = false;
        time.advance(LINEAR_WRITE_RETRY_MS);
        await queue.idle();
        expect(github.comments).toEqual([expect.stringContaining("❌ Orkestrator build failed")]);
        expect((await storage.getBuildPipeline(started.id))?.snapshot).toMatchObject({
          completionCommentStatus: "posted",
        });
        queue.shutdown();
      },
      {
        writeGitHubComment: (pipeline, comment) =>
          queue.submit(queueStorage, resolveTarget, pipeline, comment),
      },
    );
  });

  test("an ending admitted beyond the former capacity survives environment deletion", async () => {
    const github = fakeGitHub();
    github.down = true;
    const { storage, queue, life, pipeline, time } = await machine();
    const old = Array.from({ length: 500 }, (_, index) =>
      storage.githubComments.enqueueGitHubPendingComment(
        {
          pipelineId: `backlog-${index}`,
          projectId: pipeline.projectId,
          revision: 1,
          repositoryOwner: "acme",
          repositoryName: "web",
          issueNumber: 7,
          outcome: "complete",
          body: "Backlog",
        },
        new Date(time.now() + 3 * LINEAR_WRITE_RETRY_MS),
      ),
    );
    await life.ended(pipeline, "complete");
    await queue.idle();
    expect(await storage.githubComments.listGitHubPendingComments()).toHaveLength(501);
    await storage.deleteBuildPipelinesByEnvironment("env-1");
    await storage.removeEnvironment("env-1");
    storage.githubComments.finishGitHubPendingComment(old[0]!);
    github.down = false;
    time.advance(LINEAR_WRITE_RETRY_MS);
    await queue.idle();
    expect(github.comments).toEqual([
      expect.stringContaining(githubCompletionMarker(pipeline.id, "complete")),
    ]);
    expect(await storage.githubComments.listGitHubPendingComments()).toHaveLength(499);
    queue.requestDrain();
    await queue.idle();
    expect(github.comments).toHaveLength(1);
  });

  test("legacy success and new failure get distinct receipts", async () => {
    const github = fakeGitHub();
    const { storage, life, pipeline, stored } = await machine();
    github.comments.push(
      `✅ Orkestrator build completed.\n\n${githubCompletionMarker(pipeline.id)}`,
    );
    await life.ended(pipeline, "failed");
    expect(github.comments).toHaveLength(2);
    expect(await stored()).toMatchObject({
      completionCommentStatus: "posted",
      completionCommentId: "2",
    });
    expect(await storage.kanban.getGitHubCompletionComment(pipeline.id, "failed")).toMatchObject({
      commentId: "2",
    });
  });

  test("an outcome-free retry adopts a suffixed completion without a receipt", async () => {
    const github = fakeGitHub();
    const { storage, locks, pipeline } = await machine();
    github.comments.push(`Done.\n\n${githubCompletionMarker(pipeline.id, "complete")}`);
    await expect(
      postRecordedGitHubCompletionComment(storage, locks, resolveTarget, {
        pipelineId: pipeline.id,
        projectId: pipeline.projectId,
        repositoryOwner: "acme",
        repositoryName: "web",
        issueNumber: 7,
        body: "Done",
      }),
    ).resolves.toMatchObject({ status: "already-posted", commentId: "1" });
    expect(github.comments).toHaveLength(1);
  });

  test("both receipts prevent reposting even after the remote comments are edited", async () => {
    const github = fakeGitHub();
    const { life, pipeline, storage } = await machine();
    await life.ended(pipeline, "failed");
    await life.ended(pipeline, "complete");
    github.comments.splice(0, 2, "Edited failure", "Edited completion");
    const requests = github.requests;
    await life.ended(pipeline, "failed");
    await life.ended(pipeline, "complete");
    expect(github.requests).toBe(requests);
    expect(await storage.kanban.getGitHubCompletionComment(pipeline.id, "failed")).toMatchObject({
      commentId: "1",
    });
    expect(await storage.kanban.getGitHubCompletionComment(pipeline.id, "complete")).toMatchObject({
      commentId: "2",
    });
  });

  test("a queued attempt progresses through multiple pages with separate request deadlines", async () => {
    const github = fakeGitHub();
    const { storage, queue, pipeline, time } = await machine();
    const fetchGitHub = globalThis.fetch;
    let pages = 0;
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") return fetchGitHub(url, init);
      pages += 1;
      time.advance(16_000);
      init?.signal?.throwIfAborted();
      return new Response("[]", {
        headers: {
          "content-type": "application/json",
          ...(pages === 1
            ? {
                link: '<https://api.github.com/repos/acme/web/issues/7/comments?per_page=100&page=2>; rel="next"',
              }
            : {}),
        },
      });
    }) as unknown as typeof fetch;
    await queue.restore(storage, resolveTarget, pipeline, { outcome: "complete", body: "Done" });
    await queue.idle();
    expect(pages).toBe(2);
    expect(github.comments).toEqual([expect.stringContaining("Done")]);
    expect(await storage.githubComments.listGitHubPendingComments()).toEqual([]);
  });

  test("a build running again is not marked posted by its previous ending's comment", async () => {
    fakeGitHub();
    const { storage, life, pipeline, stored } = await machine();
    await life.ended(pipeline, "failed");
    pipeline.phase = "building";
    delete pipeline.completionCommentStatus;
    await storage.saveBuildPipeline(pipeline.id, "project-1", "env-1", 1, pipeline);
    await life.recovery.noteCompletionCommentPosted({
      pipelineId: pipeline.id,
      outcome: "failed",
      commentId: "1",
    });
    expect((await stored())?.completionCommentStatus).toBeUndefined();
  });

  test("goes with its project when the project is removed", async () => {
    const github = fakeGitHub();
    github.down = true;
    const { storage, queue, life, pipeline } = await machine();
    await life.ended(pipeline, "complete");
    await queue.idle();
    expect(await storage.githubComments.listGitHubPendingComments()).toHaveLength(1);
    await storage.removeEnvironment("env-1");
    await storage.removeProject("project-1");
    expect(await storage.githubComments.listGitHubPendingComments()).toEqual([]);
  });

  test("startup restores a failed comment and delivers it without a manual retry", async () => {
    const github = fakeGitHub();
    const queue = new GitHubCompletionComments(new IntegrationLocks());
    cleanups.push(() => queue.shutdown());
    let restoreStorage: StorageService;
    await withService(
      async (service, storage) => {
        restoreStorage = storage;
        await storage.addProject({
          id: "project-1",
          name: "Web",
          gitUrl: "https://github.com/acme/web.git",
          localPath: null,
          addedAt: new Date(0).toISOString(),
          order: 0,
        });
        const started = await service.start(startInput());
        await mutateStored(storage, started.id, (pipeline) => {
          pipeline.phase = "complete";
          pipeline.source = githubSource;
          pipeline.completionCommentStatus = "failed";
          pipeline.completionCommentError = "Unable to reach GitHub.";
        });
        queue.onPosted((comment) => service.noteCompletionCommentPosted(comment));
        await service.init();
        expect(await storage.githubComments.listGitHubPendingComments()).toMatchObject([
          { pipelineId: started.id, outcome: "complete" },
        ]);
        queue.start(storage, resolveTarget);
        await queue.idle();
        expect(github.comments).toHaveLength(1);
        expect((await storage.getBuildPipeline(started.id))?.snapshot).toMatchObject({
          completionCommentStatus: "posted",
          completionCommentId: "1",
        });
        queue.shutdown();
      },
      {
        restoreGitHubComment: (pipeline, comment) =>
          queue.restore(restoreStorage, resolveTarget, pipeline, comment),
      },
    );
  });

  test("startup restores all retained failures beyond the former restore cap", async () => {
    const restoreGitHubComment = mock(async () => {});
    await withService(
      async (service, storage) => {
        const started = await service.start(startInput());
        const terminal = {
          ...started,
          phase: "failed",
          source: githubSource,
          completionCommentStatus: "failed",
        };
        for (let index = 0; index <= 500; index += 1) {
          const id = `restored-github-${index}`;
          await storage.saveBuildPipeline(id, started.projectId, started.environmentId, 1, {
            ...terminal,
            id,
            taskId: id,
          });
        }
        await service.init();
        expect(restoreGitHubComment).toHaveBeenCalledTimes(501);
      },
      { restoreGitHubComment },
    );
  });

  test("manual retry of a deferred entry recovers automatically if the posted-status save throws", async () => {
    const github = fakeGitHub();
    const time = clock();
    const queue = new GitHubCompletionComments(new IntegrationLocks(), time);
    cleanups.push(() => queue.shutdown());
    let restoreStorage: StorageService;
    await withService(
      async (service, storage) => {
        restoreStorage = storage;
        await storage.addProject({
          id: "project-1",
          name: "Web",
          gitUrl: "https://github.com/acme/web.git",
          localPath: null,
          addedAt: new Date(0).toISOString(),
          order: 0,
        });
        const started = await service.start(startInput());
        const stored = async () =>
          (await storage.getBuildPipeline(started.id))?.snapshot as BuildPipeline;
        await mutateStored(storage, started.id, (pipeline) => {
          pipeline.phase = "complete";
          pipeline.source = githubSource;
        });
        queue.onPosted((comment) => service.noteCompletionCommentPosted(comment));
        github.down = true;
        await expect(service.retryCompletionComment(started.id)).rejects.toThrow("queued");
        await queue.idle();
        expect(await storage.githubComments.listGitHubPendingComments()).toMatchObject([
          { attempts: 1, outcome: "complete" },
        ]);

        github.down = false;
        const fault = mock(async (stage: string) => {
          if (
            stage === "after-control-save" &&
            (await stored()).completionCommentStatus === "posted"
          ) {
            storage.setBuildPipelineTranscriptFaults(null);
            throw new Error("posted status save failed");
          }
        });
        storage.setBuildPipelineTranscriptFaults({ at: fault });
        await expect(service.retryCompletionComment(started.id)).rejects.toThrow(
          "posted status save failed",
        );
        await queue.idle();
        expect(github.comments).toHaveLength(1);
        expect((await stored()).completionCommentStatus).toBe("failed");
        expect(await storage.githubComments.listGitHubPendingComments()).toHaveLength(1);

        time.advance(LINEAR_WRITE_RETRY_MS);
        await queue.idle();
        expect(github.comments).toHaveLength(1);
        expect(await stored()).toMatchObject({
          completionCommentStatus: "posted",
          completionCommentId: "1",
        });
        expect(await storage.githubComments.listGitHubPendingComments()).toEqual([]);
        queue.shutdown();
      },
      {
        writeGitHubComment: (pipeline, comment) =>
          queue.submit(restoreStorage, resolveTarget, pipeline, comment),
      },
    );
  });

  test("a Kanban build never reaches the queue", async () => {
    const { storage, queue, pipeline } = await machine();
    await expect(
      queue.submit(
        storage,
        resolveTarget,
        { ...pipeline, source: { type: "kanban", taskId: "task-1" } },
        { outcome: "complete", body: "Done" },
      ),
    ).rejects.toThrow("could not be queued");
    expect(await storage.githubComments.listGitHubPendingComments()).toEqual([]);
  });

  test("concurrent direct posts of one ending create one comment", async () => {
    const github = fakeGitHub();
    const { storage, locks, pipeline } = await machine();
    const input = {
      pipelineId: pipeline.id,
      projectId: "project-1",
      repositoryOwner: "acme",
      repositoryName: "web",
      issueNumber: 7,
      body: "✅ Orkestrator build completed.",
      outcome: "complete" as const,
    };
    const results = await Promise.all([
      postRecordedGitHubCompletionComment(storage, locks, resolveTarget, input),
      postRecordedGitHubCompletionComment(storage, locks, resolveTarget, input),
    ]);
    expect(github.comments).toHaveLength(1);
    expect(results.map((result) => result.status).sort()).toEqual(["already-posted", "posted"]);
  });
});
