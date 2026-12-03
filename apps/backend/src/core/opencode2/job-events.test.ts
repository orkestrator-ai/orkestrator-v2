import { afterEach, describe, expect, test } from "bun:test";
import { FakeOpenCode2Server } from "./fake-server.test-support.js";
import { OpenCode2Provider } from "./provider.js";

/**
 * Background jobs from `experimental.job.updated` (2.4.0, `jobs.ts`): the
 * provider follows them from its event stream instead of reading the job
 * list for every activity read, and reconciles with one read whenever the
 * stream (re)connects.
 */
let server: FakeOpenCode2Server | undefined;
let provider: OpenCode2Provider | undefined;
let clock = Date.now();
afterEach(async () => {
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
async function connected() {
  server = new FakeOpenCode2Server();
  clock = Date.now();
  provider = new OpenCode2Provider(server.client(), {
    monitorRetryMs: 5,
    stopSettleMs: 250,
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
    const { server, provider, session } = await connected();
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
