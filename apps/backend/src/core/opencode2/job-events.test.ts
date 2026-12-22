import { afterEach, describe, expect, test } from "bun:test";
import { applyNeutralPartShapes } from "../native-agent/projection-neutral-shapes.js";
import { OpenCodeEnvironmentProvider } from "./environment-provider.js";
import { FakeOpenCode2Server } from "./fake-server.test-support.js";
import { OpenCode2Provider } from "./provider.js";
import { normalizeOpenCode2Transcript } from "./transcript.js";
import type { OpenCode2Message } from "./types.js";

/**
 * Background jobs from `experimental.job.updated` (2.4.0, `jobs.ts`): the
 * provider follows them from its event stream instead of reading the job
 * list for every activity read, and reconciles with one read whenever the
 * stream (re)connects.
 */
let server: FakeOpenCode2Server | undefined;
let provider: OpenCode2Provider | undefined;
let router: OpenCodeEnvironmentProvider | undefined;
let clock = Date.now();
afterEach(async () => {
  await router?.dispose();
  router = undefined;
  await provider?.dispose();
  server?.stop();
  provider = undefined;
  server = undefined;
});

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

const jobReads = () =>
  server!.calls.filter((call) => call.method === "GET" && call.path === "/api/experimental/job")
    .length;

/** A provider whose stream is open and whose first reconcile has landed, like a backend with no tab open. */
async function connected(stopSettleMs = 250) {
  server = new FakeOpenCode2Server();
  clock = Date.now();
  provider = new OpenCode2Provider(server.client(), {
    monitorRetryMs: 5,
    stopSettleMs,
    now: () => clock,
  });
  const session = await provider.createSession("build", "p");
  await provider.send(session, "make a video", { requestId: "r-1" });
  server.finishRun(session, "succeeded", "it is rendering");
  await until(() => provider!.jobs.current);
  return { server, provider, session };
}

describe("background jobs from job events", () => {
  test("a job that finishes while no tab is open reads finished on return, without a job read", async () => {
    const { server, provider, session } = await connected();
    const video = server.addBackgroundJob(session, "video", "clip.mp4");
    await until(async () => (await provider.activity(session)) === "working");
    expect((await provider.backgroundTasks(session)).map((task) => task.kind)).toEqual(["media"]);
    const before = jobReads();

    // The environment is inactive: nothing reads while the job ends and reports.
    server.finishBackgroundJob(video, "completed", "Saved clip.mp4", false);
    await until(async () => (await provider.backgroundTasks(session))[0]?.status === "completed");
    // The user returns after the report grace.
    clock += 10_000;
    expect(await provider.activity(session)).toBe("idle");
    expect(await provider.observeSession(session)).toEqual({ status: "idle" });
    const [task] = await provider.backgroundTasks(session);
    expect(task).toMatchObject({
      id: video,
      kind: "media",
      status: "completed",
      description: "clip.mp4",
      cancellable: false,
    });
    expect(task?.durationMs).toBeGreaterThanOrEqual(0);
    const snapshot = JSON.stringify(
      await provider.transcriptSnapshot(session, { limit: 50, targetBytes: 2_000_000 }),
    );
    expect(snapshot).toContain("Video generation completed: clip.mp4\\nSaved clip.mp4");
    expect(jobReads()).toBe(before);
  });

  test("a running image or Code Mode job keeps the environment working", async () => {
    const { server, provider, session } = await connected();
    for (const kind of ["image", "codemode"] as const) {
      const job = server.addBackgroundJob(session, kind);
      await until(async () => (await provider.activity(session)) === "working");
      expect(await provider.observeSession(session)).toMatchObject({ backgroundWorkLive: true });
      server.finishBackgroundJob(job, "completed", "done", false);
      clock += 10_000;
      await until(async () => (await provider.activity(session)) === "idle");
    }
  });

  test("a stop cancels sub-agent and media jobs and reads working until they settle", async () => {
    // This stop needs a second sweep, for the run its cancelled reports wake.
    // The window is wall-clock time, and 250 ms has no room for that sweep once
    // each of its requests takes 10 ms, as on a loaded host.
    const { server, provider, session } = await connected(1_000);
    const child = server.addChildSession(session, { job: true });
    const video = server.addBackgroundJob(session, "video");
    await until(async () => (await provider.backgroundTasks(session)).length === 2);
    expect(await provider.activity(session)).toBe("working");
    await provider.abort(session);
    expect(server.jobCancels.sort()).toEqual([child, video].sort());
    expect(server.shellRemovals).toEqual([]);
    expect(server.sessions.get(child)!.running).toBe(false);
    // Both cancelled reports woke the session; the stop interrupted that run.
    expect(server.sessions.get(session)!.running).toBe(false);
    expect((await provider.backgroundTasks(session)).map((task) => task.status).sort()).toEqual([
      "killed",
      "killed",
    ]);
    clock += 10_000;
    expect(await provider.activity(session)).toBe("idle");
    const snapshot = JSON.stringify(
      await provider.transcriptSnapshot(session, { limit: 50, targetBytes: 2_000_000 }),
    );
    expect(snapshot).toContain("Video generation stopped: out.mp4");
  });

  test("a stop keeps terminating a background shell by its id", async () => {
    const { server, provider, session } = await connected();
    const shell = server.addBackgroundShell(session);
    await until(async () => (await provider.activity(session)) === "working");
    await provider.abort(session);
    expect(server.shellRemovals).toEqual([shell]);
    expect(server.jobCancels).toEqual([]);
  });

  test("a reconnect reconciles what the dropped stream missed", async () => {
    const { server, provider, session } = await connected();
    const video = server.addBackgroundJob(session, "video");
    await until(async () => (await provider.activity(session)) === "working");
    // The job settles and its report is admitted while no event reaches the provider.
    server.emitJobEvents = false;
    server.finishBackgroundJob(video, "completed", "Saved", false);
    clock += 10_000;
    expect(await provider.activity(session)).toBe("working");
    const reads = jobReads();
    server.emitJobEvents = true;
    server.endEvents();
    await until(() => jobReads() > reads && provider!.jobs.current);
    expect(await provider.activity(session)).toBe("idle");
    expect(await provider.backgroundTasks(session)).toEqual([
      expect.objectContaining({
        id: video,
        status: "completed",
        kind: "media",
        cancellable: false,
        settledAt: expect.any(String),
        durationMs: expect.any(Number),
      }),
    ]);
  });

  test("a durable sequence gap reconciles the job list", async () => {
    const { server, provider, session } = await connected();
    server.emitEvent(session, "session.text.delta", { delta: "a" });
    await until(() => provider.jobs.current);
    const reads = jobReads();
    // Skip durable frames: the stream lost something, a job update perhaps.
    const seq = (server as unknown as { seq: Map<string, number> }).seq;
    seq.set(session, (seq.get(session) ?? 0) + 5);
    server.emitEvent(session, "session.text.delta", { delta: "c" });
    await until(() => jobReads() > reads && provider.jobs.current);
  });
});

/**
 * The environment provider the backend's projections read (the session state
 * snapshot, the interactive snapshot, `stop_native_agent_background_task`),
 * over a provider that follows the job events, with no tab reading.
 */
async function environment() {
  server = new FakeOpenCode2Server();
  clock = Date.now();
  const fake = server;
  let inner: OpenCode2Provider | undefined;
  router = new OpenCodeEnvironmentProvider({
    connection: async () => ({
      baseUrl: "http://127.0.0.1:1",
      password: "pw",
      directory: "/work",
      generation: "g1",
    }),
    createProvider: () => {
      inner = new OpenCode2Provider(fake.client(), {
        monitorRetryMs: 5,
        stopSettleMs: 250,
        now: () => clock,
      });
      return inner;
    },
  });
  const session = await router.createSession("build", "p");
  await router.send(session, "make a video", { requestId: "r-1" });
  fake.finishRun(session, "succeeded", "it is rendering");
  await until(() => inner?.jobs.current === true);
  return { server: fake, router, session };
}

describe("background tasks in the backend's snapshots", () => {
  test("a job that settles with no tab open is in the next snapshot, settled", async () => {
    const { server, router, session } = await environment();
    const video = server.addBackgroundJob(session, "video", "clip.mp4");
    await until(async () => (await router.activity(session)) === "working");
    expect((await router.sessionStateSnapshot(session)).backgroundTasks).toEqual([
      expect.objectContaining({ id: video, kind: "media", status: "running", cancellable: true }),
    ]);

    server.finishBackgroundJob(video, "completed", "Saved clip.mp4", false);
    clock += 10_000;
    await until(async () => (await router.activity(session)) === "idle");
    const state = await router.sessionStateSnapshot(session);
    const [task] = state.backgroundTasks ?? [];
    expect(task).toMatchObject({
      id: video,
      kind: "media",
      status: "completed",
      description: "clip.mp4",
      cancellable: false,
    });
    expect(task?.settledAt).toBeDefined();
    expect(task?.durationMs).toBe(Date.parse(task!.settledAt!) - Date.parse(task!.startedAt!));
    const interactive = await router.interactiveSnapshot(session);
    expect(interactive.backgroundTasks).toEqual(state.backgroundTasks);
    expect(JSON.stringify(interactive.messages)).toContain("Video generation completed: clip.mp4");
  });

  test("stopping one task cancels that job only, and activity reads working until it settles", async () => {
    const { server, router, session } = await environment();
    const video = server.addBackgroundJob(session, "video");
    const shell = server.addBackgroundShell(session, "sleep 60");
    await until(
      async () => (await router.sessionStateSnapshot(session)).backgroundTasks?.length === 2,
    );
    await router.stopBackgroundTask(session, video);
    expect(server.jobCancels).toEqual([video]);
    expect(server.shellRemovals).toEqual([]);
    // The shell still runs.
    expect(await router.activity(session)).toBe("working");
    await router.stopBackgroundTask(session, shell);
    expect(server.shellRemovals).toEqual([shell]);
    await until(async () =>
      ((await router.sessionStateSnapshot(session)).backgroundTasks ?? []).every(
        (task) => task.status !== "running",
      ),
    );
    server.finishRun(session, "interrupted");
    clock += 10_000;
    await until(async () => (await router.activity(session)) === "idle");
    await expect(router.stopBackgroundTask(session, "vid_unknown")).rejects.toThrow(
      "no such background task",
    );
  });
});

describe("todo lists from OpenCode rows", () => {
  test("a todowrite call carries a normalised todo snapshot through the projection", () => {
    const [row] = normalizeOpenCode2Transcript([
      {
        id: "a1",
        type: "assistant",
        content: [
          {
            type: "tool",
            id: "call_t",
            name: "todowrite",
            state: {
              status: "completed",
              input: {
                todos: [
                  {
                    id: "1",
                    content: "Read the job events",
                    status: "completed",
                    priority: "high",
                  },
                  {
                    id: "2",
                    content: "Wire the snapshot",
                    status: "in_progress",
                    priority: "medium",
                  },
                ],
              },
              content: [{ type: "text", text: "2 todos" }],
            },
          },
        ],
        time: { created: 1, completed: 2 },
      },
    ] as unknown as OpenCode2Message[]);
    const part = (row!.parts as Array<Record<string, unknown>>)[0]!;
    const projected = { ...part };
    applyNeutralPartShapes(part, projected);
    expect(projected.todoSnapshot).toEqual({
      items: [
        { id: "1", content: "Read the job events", status: "completed" },
        { id: "2", content: "Wire the snapshot", status: "in_progress" },
      ],
    });
  });
});
