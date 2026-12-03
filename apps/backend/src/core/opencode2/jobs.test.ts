import { describe, expect, test } from "bun:test";
import {
  OPENCODE2_JOB_UPDATED_EVENT,
  OpenCode2JobTracker,
  openCode2BackgroundTask,
  openCode2JobPending,
  parseOpenCode2BackgroundJob,
} from "./jobs.js";
import type { OpenCode2BackgroundJob } from "./types.js";

const started = 1_700_000_000_000;
const shell = (status: OpenCode2BackgroundJob["status"] = "running", id = "shl_1") =>
  ({
    id,
    kind: "shell",
    sessionID: "ses_p",
    status,
    time: { started, ...(status === "running" ? {} : { completed: started + 2_500 }) },
    shellID: id,
    command: "bun test",
  }) as OpenCode2BackgroundJob;
const event = (info: unknown) => ({ type: OPENCODE2_JOB_UPDATED_EVENT, data: { info } });

describe("parseOpenCode2BackgroundJob", () => {
  test("reads every 2.4.4 kind, skips an unknown one and refuses a malformed one", () => {
    const base = { sessionID: "ses_p", status: "running", time: { started } };
    expect(
      parseOpenCode2BackgroundJob({
        ...base,
        id: "ses_c",
        kind: "subagent",
        childSessionID: "ses_c",
        agent: "general",
        description: "look",
      }),
    ).toMatchObject({ kind: "subagent", childSessionID: "ses_c" });
    expect(
      parseOpenCode2BackgroundJob({ ...base, id: "vid_1", kind: "video", path: "a.mp4" }),
    ).toMatchObject({ kind: "video", path: "a.mp4" });
    expect(
      parseOpenCode2BackgroundJob({
        ...base,
        id: "img_1",
        kind: "image",
        path: "a.png",
        model: "p/m",
      }),
    ).toMatchObject({ kind: "image", model: "p/m" });
    expect(
      parseOpenCode2BackgroundJob({
        ...base,
        id: "cm_1",
        kind: "codemode",
        title: "Code Mode script",
      }),
    ).toMatchObject({ kind: "codemode", title: "Code Mode script" });
    expect(parseOpenCode2BackgroundJob(shell())).toMatchObject({ kind: "shell", shellID: "shl_1" });
    expect(parseOpenCode2BackgroundJob({ ...base, id: "x", kind: "hologram" })).toBeNull();
    // A settled job without its completion time, a video without its path, a bad shell id.
    expect(
      parseOpenCode2BackgroundJob({
        ...base,
        id: "v",
        kind: "video",
        status: "completed",
        path: "a",
      }),
    ).toBeUndefined();
    expect(parseOpenCode2BackgroundJob({ ...base, id: "v", kind: "video" })).toBeUndefined();
    expect(parseOpenCode2BackgroundJob({ ...shell(), shellID: "../x" })).toBeUndefined();
  });

  test("a settled job is pending only within its report grace", () => {
    expect(openCode2JobPending(shell(), started + 60_000)).toBe(true);
    expect(openCode2JobPending(shell("completed"), started + 4_000)).toBe(true);
    expect(openCode2JobPending(shell("completed"), started + 6_000)).toBe(false);
  });
});

describe("openCode2BackgroundTask", () => {
  test("maps kinds, statuses, wall time and cancellability", () => {
    const video = parseOpenCode2BackgroundJob({
      id: "vid_1",
      kind: "video",
      sessionID: "ses_p",
      status: "completed",
      time: { started, completed: started + 42_000 },
      path: "clip.mp4",
    })!;
    expect(openCode2BackgroundTask(video)).toEqual({
      id: "vid_1",
      kind: "media",
      status: "completed",
      description: "clip.mp4",
      startedAt: new Date(started).toISOString(),
      settledAt: new Date(started + 42_000).toISOString(),
      durationMs: 42_000,
      cancellable: false,
    });
    expect(openCode2BackgroundTask(shell())).toMatchObject({
      kind: "shell",
      status: "running",
      description: "bun test",
      cancellable: true,
    });
    expect(openCode2BackgroundTask(shell("running")).durationMs).toBeUndefined();
    expect(openCode2BackgroundTask(shell("cancelled")).status).toBe("killed");
    expect(openCode2BackgroundTask(shell("error")).status).toBe("failed");
    const child = parseOpenCode2BackgroundJob({
      id: "ses_c",
      kind: "subagent",
      sessionID: "ses_p",
      status: "running",
      time: { started },
      childSessionID: "ses_c",
      agent: "general",
      description: "look around",
    })!;
    expect(openCode2BackgroundTask(child)).toMatchObject({
      kind: "agent",
      description: "look around",
      cancellable: true,
    });
  });
});

describe("OpenCode2JobTracker", () => {
  function tracker(listed: () => Promise<OpenCode2BackgroundJob[]>) {
    let live = true;
    let reads = 0;
    const jobs = new OpenCode2JobTracker(
      {
        listBackgroundJobs: async () => {
          reads += 1;
          return listed();
        },
      },
      { live: () => live, now: () => started + 1_000 },
    );
    return {
      jobs,
      reads: () => reads,
      setLive: (value: boolean) => {
        live = value;
      },
    };
  }

  test("reconciles once, then follows events; an invalidation reconciles again", async () => {
    let server: OpenCode2BackgroundJob[] = [shell()];
    const t = tracker(async () => server);
    expect((await t.jobs.list()).map((job) => job.status)).toEqual(["running"]);
    expect(t.jobs.current).toBe(true);
    t.jobs.observe(event(shell("completed")));
    expect((await t.jobs.list()).map((job) => job.status)).toEqual(["completed"]);
    expect(t.reads()).toBe(1);
    // A missed update: the report was admitted and the job left the list.
    server = [];
    t.jobs.invalidate();
    expect(await t.jobs.list()).toEqual([]);
    expect(t.reads()).toBe(2);
    // Its summary stays until it is forgotten; only pending work leaves.
    expect((await t.jobs.all()).map((job) => job.status)).toEqual(["completed"]);
  });

  test("an end for a job never seen running is foreground work and is not kept", async () => {
    const t = tracker(async () => []);
    await t.jobs.list();
    expect(t.jobs.observe(event(shell("completed", "shl_fg")))).toMatchObject({ id: "shl_fg" });
    expect(await t.jobs.all()).toEqual([]);
    t.jobs.observe(event(shell("running", "shl_bg")));
    t.jobs.observe(event(shell("completed", "shl_bg")));
    expect((await t.jobs.all()).map((job) => job.status)).toEqual(["completed"]);
  });

  test("without a connected stream every read goes to the server", async () => {
    const t = tracker(async () => [shell()]);
    t.setLive(false);
    await t.jobs.list();
    await t.jobs.list();
    expect(t.reads()).toBe(2);
    expect(t.jobs.current).toBe(false);
  });

  test("an event that arrives while the reconciling read is in flight wins over it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = tracker(async () => {
      await gate;
      return [shell("running")];
    });
    const read = t.jobs.list();
    t.jobs.observe(event(shell("completed")));
    release();
    expect((await read).map((job) => job.status)).toEqual(["completed"]);
  });

  test("an invalidation during a read forces both callers to wait for the current generation", async () => {
    const { promise: stale, resolve } = Promise.withResolvers<ReturnType<typeof shell>[]>();
    let calls = 0;
    const t = tracker(async () => (++calls === 1 ? stale : [shell()]));
    const before = t.jobs.list();
    t.jobs.invalidate();
    const after = t.jobs.all();
    resolve([]);
    const expected = [expect.objectContaining({ status: "running" })];
    await expect(before).resolves.toEqual(expected);
    await expect(after).resolves.toEqual(expected);
    expect(t.reads()).toBe(2);
  });

  test("ignores malformed and unrelated events, and rejects when the read fails", async () => {
    const t = tracker(async () => {
      throw new Error("offline");
    });
    expect(t.jobs.observe(event({ id: "x" }))).toBeUndefined();
    expect(t.jobs.observe({ type: "session.idle", data: {} })).toBeUndefined();
    await expect(t.jobs.list()).rejects.toThrow("offline");
  });
});
