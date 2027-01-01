import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  LEGACY_PREVIEW_SCRATCH_STALE_MS,
  PREVIEW_SCRATCH_PREFIX,
  PREVIEW_SCRATCH_STALE_MS,
  previewScratchRoot,
  previewScratchSearchRoots,
  runDocker,
  superviseWorker,
  sweepStalePreviewScratch,
} from "./preview-supervisor.js";
import type { WorkerEvent } from "./preview-worker-protocol.js";

const FAKE_WORKER = path.join(import.meta.dir, "fixtures/fake-preview-worker.ts");
/** The fake worker exits once this process, its launcher, is gone. */
const FAKE_WORKER_ARGS = [FAKE_WORKER, `--fake-launcher-pid=${process.pid}`];

for (const source of ["split-utf8", "malformed", "output-limit"]) {
  test(`stdout framing: ${source}`, async () => {
    const worker = superviseWorker(
      {
        isolation: "process",
        command: process.execPath,
        args: FAKE_WORKER_ARGS,
      },
      { job: { kind: "mermaid", source, theme: "light" } } as Parameters<typeof superviseWorker>[1],
      { workerWallMs: 5000, readinessHardMs: 3000, mermaidRenderMs: 3000, cleanupGraceMs: 100 },
    );
    try {
      const outcome = await worker.outcome;
      if (source === "split-utf8") {
        expect(outcome.type).toBe("result");
        if (outcome.type === "result") expect(outcome.result.effectiveHtml).toBe("<p>漢字 😀</p>");
      } else
        expect(outcome).toMatchObject({
          type: "crashed",
          reason: source === "malformed" ? "protocol" : "output-limit",
        });
    } finally {
      worker.cancel();
      expect((await worker.exited).verified).toBe(true);
    }
  }, 10000);
}

test("a line up to the output limit costs the backend little of its event loop", async () => {
  // The fake worker writes 50 MB without a newline. Copying and searching the
  // whole line again for every chunk took about 2 s of CPU (flake 10514);
  // reading each chunk once takes about 0.1 s. CPU time rather than elapsed
  // time, so other work on the host does not count.
  const before = process.cpuUsage();
  const worker = superviseWorker(
    { isolation: "process", command: process.execPath, args: FAKE_WORKER_ARGS },
    { job: { kind: "mermaid", source: "output-limit", theme: "light" } } as Parameters<
      typeof superviseWorker
    >[1],
    { workerWallMs: 30_000, readinessHardMs: 3000, mermaidRenderMs: 3000, cleanupGraceMs: 100 },
  );
  try {
    expect(await worker.outcome).toEqual({ type: "crashed", reason: "output-limit" });
    const { user, system } = process.cpuUsage(before);
    expect((user + system) / 1000).toBeLessThan(1_000);
  } finally {
    worker.cancel();
    await worker.exited;
  }
}, 40_000);

test.each([
  ["during the probes is reported with the step it was on", "probe-hang", 2],
  ["after the probes is not reported with the last of them", "capture-hang", undefined],
] as const)(
  "a worker ended by its whole limit %s",
  async (_name, source, probeIndex) => {
    const events: WorkerEvent[] = [];
    const worker = superviseWorker(
      { isolation: "process", command: process.execPath, args: FAKE_WORKER_ARGS },
      { job: { kind: "mermaid", source, theme: "light" } } as Parameters<typeof superviseWorker>[1],
      { workerWallMs: 4_000, readinessHardMs: 3_000, mermaidRenderMs: 3_000, cleanupGraceMs: 100 },
      { onEvent: (event) => events.push(event) },
    );
    try {
      expect(await worker.outcome).toEqual({ type: "timeout", phase: "wall", probeIndex });
      // The step was reported, so leaving it out is the supervisor's decision.
      expect(events).toContainEqual({ t: "phase", phase: "probe", index: 2 });
    } finally {
      worker.cancel();
      expect((await worker.exited).verified).toBe(true);
    }
  },
  20_000,
);

test("a process worker's scratch is named for its backend and removed after a verified exit", async () => {
  const worker = superviseWorker(
    {
      isolation: "process",
      command: process.execPath,
      args: FAKE_WORKER_ARGS,
    },
    { job: { kind: "mermaid", source: "split-utf8", theme: "light" } } as Parameters<
      typeof superviseWorker
    >[1],
    { workerWallMs: 5000, readinessHardMs: 3000, mermaidRenderMs: 3000, cleanupGraceMs: 100 },
  );
  const scratch = worker.scratchDir()!;
  expect(path.basename(scratch)).toMatch(
    new RegExp(`^${PREVIEW_SCRATCH_PREFIX}${process.pid}-[A-Za-z0-9]{6}$`),
  );
  await worker.outcome;
  expect((await worker.exited).verified).toBe(true);
  expect(existsSync(scratch)).toBe(false);
}, 10000);

test("scratch goes where Chromium's SingletonSocket path fits the platform's socket limit", () => {
  const exists = () => true;
  // The path from the crashes: a test runner's private TMPDIR made the socket path 113 bytes.
  const runnerTmpdir = "/tmp/ork-test-tmp-1337972-iznd8t";
  const linux = { platform: "linux" as const, pid: 1376237, exists };
  expect(previewScratchRoot("/tmp", linux)).toBe("/tmp");
  expect(previewScratchRoot(runnerTmpdir, linux)).toBe("/tmp");
  // 107 bytes is the longest Linux socket path; one more falls back.
  const fitting = `/${"a".repeat(25)}`;
  expect(previewScratchRoot(fitting, linux)).toBe(fitting);
  expect(previewScratchRoot(`${fitting}a`, linux)).toBe("/tmp");
  // macOS's per-user temp directory is too long for its 104-byte limit.
  const macTmpdir = "/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T";
  const mac = { platform: "darwin" as const, pid: 51234, exists };
  expect(previewScratchRoot(macTmpdir, mac)).toBe("/private/tmp");
  // Nothing shorter to use: keep the OS temp directory and let the launch name the cause.
  expect(previewScratchRoot(runnerTmpdir, { ...linux, exists: () => false })).toBe(runnerTmpdir);

  expect(previewScratchSearchRoots("/tmp", linux)).toEqual(["/tmp"]);
  expect(previewScratchSearchRoots(runnerTmpdir, linux)).toEqual([runnerTmpdir, "/tmp"]);
});

test("no-root recovery sweeps every supplied default root past an unreadable root", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ork-preview-multi-"));
  try {
    const roots = [path.join(root, "base"), path.join(root, "fallback")];
    const stale = roots.map((parent, index) => {
      const dir = path.join(parent, `${PREVIEW_SCRATCH_PREFIX}${4000001 + index}-aB3dE9`);
      mkdirSync(dir, { recursive: true });
      const old = new Date(Date.now() - PREVIEW_SCRATCH_STALE_MS - 60_000);
      utimesSync(dir, old, old);
      return dir;
    });
    // ENOTDIR is deterministic even when the tests run as root.
    const unreadable = path.join(root, "not-a-directory");
    writeFileSync(unreadable, "");
    const removed = await sweepStalePreviewScratch({
      searchRoots: () => [unreadable, ...roots],
      isProcessAlive: () => false,
    });
    expect(removed.sort()).toEqual(stale.sort());
    for (const dir of stale) expect(existsSync(dir)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a worker without an explicit scratch root uses the short fallback under a deep TMPDIR", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ork-preview-deep-default-"));
  const previous = process.env.TMPDIR;
  let worker: ReturnType<typeof superviseWorker> | undefined;
  try {
    process.env.TMPDIR = root;
    const expected = previewScratchRoot();
    expect(expected).not.toBe(root);
    worker = superviseWorker(
      { isolation: "process", command: process.execPath, args: FAKE_WORKER_ARGS },
      { job: { kind: "mermaid", source: "split-utf8", theme: "light" } } as Parameters<
        typeof superviseWorker
      >[1],
      { workerWallMs: 5000, readinessHardMs: 3000, mermaidRenderMs: 3000, cleanupGraceMs: 100 },
    );
    const scratch = worker.scratchDir()!;
    expect(path.dirname(scratch)).toBe(expected);
    expect((await worker.outcome).type).toBe("result");
    expect((await worker.exited).verified).toBe(true);
    expect(existsSync(scratch)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    worker?.cancel();
    if (worker) await worker.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);

test("startup recovery removes only stale scratch of backends that have exited", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ork-preview-scratch-sweep-"));
  try {
    const now = Date.now();
    const make = (name: string, ageMs: number, file = false) => {
      const target = path.join(root, name);
      if (file) writeFileSync(target, "");
      else mkdirSync(path.join(target, ".config"), { recursive: true });
      const time = (now - ageMs) / 1000;
      utimesSync(target, time, time);
      return target;
    };
    const old = PREVIEW_SCRATCH_STALE_MS + 60_000;
    const stale = make(`${PREVIEW_SCRATCH_PREFIX}4000001-aB3dE9`, old);
    const fresh = make(`${PREVIEW_SCRATCH_PREFIX}4000002-aB3dE9`, 1_000);
    const live = make(`${PREVIEW_SCRATCH_PREFIX}4000003-aB3dE9`, old);
    const own = make(`${PREVIEW_SCRATCH_PREFIX}${process.pid}-aB3dE9`, old);
    writeFileSync(path.join(live, ".ork-preview-owner"), "original-backend");
    writeFileSync(path.join(own, ".ork-preview-owner"), "original-backend");
    const legacy = make(`${PREVIEW_SCRATCH_PREFIX}aB3dE9`, old);
    const legacyStale = make(
      `${PREVIEW_SCRATCH_PREFIX}xY7zW2`,
      LEGACY_PREVIEW_SCRATCH_STALE_MS + old,
    );
    const file = make(`${PREVIEW_SCRATCH_PREFIX}4000004-aB3dE9`, old, true);
    const other = make("ork-artifact-preview-notes", old);

    const removed = await sweepStalePreviewScratch({
      root,
      now,
      isProcessAlive: (pid) => pid === 4000003 || pid === process.pid,
      processStartIdentity: () => "original-backend",
    });

    expect(removed.sort()).toEqual([stale, legacyStale].sort());
    for (const gone of [stale, legacyStale]) expect(existsSync(gone)).toBe(false);
    for (const kept of [fresh, live, own, legacy, file, other]) expect(existsSync(kept)).toBe(true);
    expect(await sweepStalePreviewScratch({ root: path.join(root, "missing") })).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup recovery distinguishes a recycled live PID from the original backend", async () => {
  const root = mkdtempSync(path.join(tmpdir(), `ork-preview-scratch-sweep-${process.pid}-`));
  try {
    const now = Date.now();
    const make = (suffix: string, recorded: string | null, age: number) => {
      const target = path.join(root, `${PREVIEW_SCRATCH_PREFIX}${process.pid}-${suffix}`);
      mkdirSync(target);
      if (recorded) writeFileSync(path.join(target, ".ork-preview-owner"), recorded);
      utimesSync(target, (now - age) / 1000, (now - age) / 1000);
      return target;
    };
    const old = PREVIEW_SCRATCH_STALE_MS + 60_000;
    const recycled = make("aB3dE1", "previous-process", old);
    const live = make("aB3dE2", "current-process", old);
    const fresh = make("aB3dE3", "previous-process", 1_000);
    const unknown = make("aB3dE4", null, old);
    const legacyStale = make("aB3dE5", null, LEGACY_PREVIEW_SCRATCH_STALE_MS + old);
    const inaccessible = make("aB3dE6", "unreadable-process", old);

    expect(
      await sweepStalePreviewScratch({
        root,
        now,
        processStartIdentity: () => null,
      }),
    ).toEqual([legacyStale]);
    // The test process is live but did not create the recorded old owner.
    expect(
      (
        await sweepStalePreviewScratch({
          root,
          now,
          processStartIdentity: () => "current-process",
        })
      ).sort(),
    ).toEqual([recycled, inaccessible].sort());
    for (const kept of [live, fresh, unknown]) expect(existsSync(kept)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup recovery checks real process identity and preserves the live backend's scratch", async () => {
  const root = mkdtempSync(path.join(tmpdir(), `ork-preview-scratch-owner-${process.pid}-`));
  const worker = superviseWorker(
    {
      isolation: "process",
      command: process.execPath,
      args: FAKE_WORKER_ARGS,
      scratchRoot: root,
    },
    { job: { kind: "mermaid", source: "hang", theme: "light" } } as Parameters<
      typeof superviseWorker
    >[1],
    { workerWallMs: 10000, readinessHardMs: 3000, mermaidRenderMs: 3000, cleanupGraceMs: 0 },
  );
  try {
    const scratch = worker.scratchDir()!;
    expect(readFileSync(path.join(scratch, ".ork-preview-owner"), "utf8")).not.toBe("");
    // The worker is a real live process, but is not the backend that owned
    // this old directory. Its PID must not protect the previous owner's data.
    const recycled = path.join(root, `${PREVIEW_SCRATCH_PREFIX}${worker.workerPid()}-aB3dE9`);
    mkdirSync(recycled);
    writeFileSync(path.join(recycled, ".ork-preview-owner"), "previous-process-start");
    const old = (Date.now() - PREVIEW_SCRATCH_STALE_MS - 60000) / 1000;
    for (const target of [scratch, recycled]) utimesSync(target, old, old);
    expect(await sweepStalePreviewScratch({ root })).toEqual([recycled]);
    expect(existsSync(scratch)).toBe(true);
  } finally {
    worker.cancel();
    expect((await worker.exited).verified).toBe(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);

function fakeDocker(body: string): { command: string; remove: () => void } {
  const directory = mkdtempSync(path.join(tmpdir(), "ork-preview-fake-docker-"));
  const command = path.join(directory, "docker");
  writeFileSync(command, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return { command, remove: () => rmSync(directory, { recursive: true, force: true }) };
}

const dockerCases: Array<{
  name: string;
  body: string;
  timeoutMs?: number;
  code: number | null;
  stdout: string;
}> = [
  { name: "a success returns stdout", body: `printf '%s' "$*"`, code: 0, stdout: "ps -a" },
  {
    name: "stderr stays out of stdout",
    body: "echo noise >&2; printf out",
    code: 0,
    stdout: "out",
  },
  {
    name: "a failure keeps its code and stdout",
    body: "printf out; exit 3",
    code: 3,
    stdout: "out",
  },
  {
    name: "a signal death has no code",
    body: "printf out; kill -KILL $$",
    code: null,
    stdout: "out",
  },
  {
    name: "a timeout has no code regardless of shell startup time",
    body: "printf out; exec sleep 30",
    timeoutMs: 100,
    code: null,
    stdout: "out",
  },
  {
    name: "a client ignoring SIGTERM still stops at its timeout",
    body: "trap '' TERM; printf out; sleep 30 & wait; sleep 30",
    timeoutMs: 100,
    code: null,
    stdout: "out",
  },
];

for (const { name, body, timeoutMs, code, stdout } of dockerCases) {
  test(`runDocker: ${name}`, async () => {
    const docker = fakeDocker(body);
    try {
      const result = await runDocker(docker.command, ["ps", "-a"], timeoutMs);
      expect(result.code).toBe(code);
      // Deadline tests must not require the shell to start before termination.
      if (timeoutMs === undefined) expect(result.stdout).toBe(stdout);
    } finally {
      docker.remove();
    }
  });
}

test("runDocker: a Docker client that cannot start has no code and no output", async () => {
  expect(await runDocker("ork-no-such-docker-6060", ["ps"])).toEqual({ code: null, stdout: "" });
});

test("runDocker: returns the start of a long stdout without failing the command", async () => {
  const docker = fakeDocker(`head -c ${256 * 1024} /dev/zero | tr '\\0' x`);
  try {
    expect(await runDocker(docker.command, ["ps"])).toEqual({
      code: 0,
      stdout: "x".repeat(64 * 1024),
    });
  } finally {
    docker.remove();
  }
});

for (const stream of ["stdout", "stderr"] as const) {
  test(`runDocker: accepts exactly the 50 MiB ${stream} bound`, async () => {
    const docker = fakeDocker(
      `head -c ${50 * 1024 * 1024} /dev/zero ${stream === "stderr" ? ">&2" : ""}`,
    );
    try {
      const result = await runDocker(docker.command, ["ps"], 5000);
      expect(result.code).toBe(0);
      expect(result.stdout.length).toBe(stream === "stdout" ? 64 * 1024 : 0);
    } finally {
      docker.remove();
    }
  });
  test(`runDocker: rejects successful exit beyond the 50 MiB ${stream} bound`, async () => {
    const docker = fakeDocker(
      `printf prefix; head -c ${50 * 1024 * 1024 + 1} /dev/zero ${stream === "stderr" ? ">&2" : ""}`,
    );
    try {
      const result = await runDocker(docker.command, ["ps"], 0);
      expect(result.code).toBeNull();
      expect(result.stdout.startsWith("prefix")).toBe(true);
      expect(result.stdout.length).toBe(stream === "stdout" ? 64 * 1024 : 6);
    } finally {
      docker.remove();
    }
  });
}

for (const stream of ["stdout", "stderr"] as const) {
  test(`runDocker: kills an overflowing ${stream} writer with no command deadline`, async () => {
    const docker = fakeDocker(
      `head -c ${50 * 1024 * 1024 + 1} /dev/zero ${stream === "stderr" ? ">&2" : ""}; exec sleep 30`,
    );
    try {
      // No command deadline: a null code must come from overflow termination,
      // rather than a timeout. The test watchdog catches a failure to terminate.
      expect((await runDocker(docker.command, ["ps"], 0)).code).toBeNull();
    } finally {
      docker.remove();
    }
  });
}

/** Whether `pid` is a running process (a zombie awaiting its reaper counts as gone). */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 5_000,
  }).stdout.trim();
  return stat !== "" && !stat.startsWith("Z");
}

test("a fake worker whose launcher has died exits with its grandchild (0248)", async () => {
  // A killed or timed-out test process never reaps the detached workers it
  // started; one `hang` worker outlived its test by 13 hours. The launcher
  // here is a shell that waits for the `launched` line, so the worker has
  // recorded it as its parent, and then exits as a killed test would.
  const dir = mkdtempSync(path.join(tmpdir(), "ork-fake-orphan-"));
  const pids: number[] = [];
  try {
    const job = path.join(dir, "job.json");
    const out = path.join(dir, "out.ndjson");
    writeFileSync(job, JSON.stringify({ job: { kind: "mermaid", source: "spawn-child" } }));
    const launcher = spawnSync(
      "sh",
      [
        "-c",
        '"$0" "$1" --fake-launcher-pid=$$ <"$2" >"$3" 2>/dev/null & echo $!; n=0; while [ ! -s "$3" ] && [ "$n" -lt 3600 ]; do n=$((n+1)); sleep 0.05; done',
        process.execPath,
        FAKE_WORKER,
        job,
        out,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    const worker = Number(launcher.stdout.trim());
    expect(worker).toBeGreaterThan(0);
    pids.push(worker);
    const launched = JSON.parse(readFileSync(out, "utf8").split("\n")[0]!) as {
      browserPid: number;
    };
    expect(launched.browserPid).toBeGreaterThan(0);
    pids.push(launched.browserPid);

    const deadline = Date.now() + 10_000;
    while (pids.some(isRunning) && Date.now() < deadline) await Bun.sleep(50);
    expect(pids.filter(isRunning)).toEqual([]);
  } finally {
    // Only processes this test started, by the PIDs it recorded.
    for (const pid of pids) if (isRunning(pid)) process.kill(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a fake worker whose launcher died before it started exits at once (0248)", async () => {
  // The launcher exits before the worker's module runs, so the worker is
  // already reparented when it starts. Its own `process.ppid` would then name
  // init, never change, and a `hang` job would run forever; the PID the
  // launcher passed is what tells it the launcher is gone. `$$` in the
  // subshell is still the outer shell's PID, and `exec` makes `$!` the worker.
  const dir = mkdtempSync(path.join(tmpdir(), "ork-fake-orphan-early-"));
  let worker = 0;
  try {
    const job = path.join(dir, "job.json");
    const out = path.join(dir, "out.ndjson");
    writeFileSync(job, JSON.stringify({ job: { kind: "mermaid", source: "hang" } }));
    const launcher = spawnSync(
      "sh",
      [
        "-c",
        '( sleep 0.3; exec "$0" "$1" --fake-launcher-pid=$$ <"$2" >"$3" 2>/dev/null ) >/dev/null 2>&1 & echo $!',
        process.execPath,
        FAKE_WORKER,
        job,
        out,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    worker = Number(launcher.stdout.trim());
    expect(worker).toBeGreaterThan(0);

    const deadline = Date.now() + 10_000;
    while (isRunning(worker) && Date.now() < deadline) await Bun.sleep(50);
    expect(isRunning(worker)).toBe(false);
    // It left before reading its job, so it never announced a launch.
    expect(existsSync(out) ? readFileSync(out, "utf8") : "").toBe("");
  } finally {
    // Only the process this test started, by the PID it recorded.
    if (worker > 0 && isRunning(worker)) process.kill(worker, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
