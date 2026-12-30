import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeStateSignalConfig } from "../claude-state-signal.js";
import {
  WORKTREE_SIGNAL_INSTALL_TIMEOUT_MS,
  WORKTREE_SIGNAL_SCRIPT_PATH,
  worktreeSignalInstallCommand,
  createContainerWorktreeSignalInstaller,
} from "./worktree-signal-install.js";
import type { WorktreeSignalReason } from "../agent-tools.js";
import {
  ContainerWorktreeSignals,
  CONTAINER_WORKTREE_SIGNAL_MIN_HINT_GAP_MS,
} from "./worktree-signal.js";
import { CommandFailedError, runCommand } from "../shell.js";
import { ManualTime, deferred, flushMicrotasks } from "../recurring/test-support.js";

const SCRIPT = join(import.meta.dir, "../../../../../docker/orkestrator-worktree-signal.sh");
const credential = {
  url: "http://host.docker.internal:43123/worktree-signal",
  token: "B".repeat(43),
};

describe("worktree signal install", () => {
  test("hands the curl config over stdin, so the token never reaches argv", () => {
    const { command, args, options } = worktreeSignalInstallCommand("container-1", credential);
    expect(command).toBe("docker");
    expect(args).toEqual([
      "exec",
      "-i",
      "--user",
      "node",
      "container-1",
      WORKTREE_SIGNAL_SCRIPT_PATH,
      "start",
    ]);
    expect(options).toEqual({
      stdin: claudeStateSignalConfig(credential),
      timeoutMs: WORKTREE_SIGNAL_INSTALL_TIMEOUT_MS,
      redactValues: [credential.token],
    });
  });

  test("forwards the selected RootlessKit host address and cancellation signal", async () => {
    const calls: unknown[][] = [];
    const signal = new AbortController().signal;
    const installer = createContainerWorktreeSignalInstaller({
      ensureHost: async (...args) => {
        calls.push(args);
        return true;
      },
      ensurePorts: async () => undefined,
      exec: async () => ({ stdout: "", stderr: "" }),
    });
    const route = { status: "reachable", hostAddress: "10.0.2.2" };
    await installer.install(
      "container-1",
      { ...credential, revoke: () => undefined },
      { containerHostReachability: { snapshot: () => route } } as never,
      () => true,
      signal,
    );
    expect(calls).toEqual([["container-1", signal, route]]);
  });

  for (const stage of ["host", "ports", "exec"] as const) {
    for (const outcome of ["closed", "failed"] as const) {
      test(`${outcome} during ${stage} preparation stops installation and preserves lineage health`, async () => {
        const entered: string[] = [];
        const gate = deferred();
        let installSignal: AbortSignal | undefined;
        let revoked = false;
        const step = async (name: string, signal?: AbortSignal) => {
          entered.push(name);
          if (name !== stage) return;
          installSignal = signal;
          await new Promise<void>((resolve, reject) => {
            const abort = () => reject(new Error("installation aborted"));
            signal?.addEventListener("abort", abort, { once: true });
            gate.promise.then(() => {
              signal?.removeEventListener("abort", abort);
              if (outcome === "failed") reject(new Error(`${stage} failed`));
              else resolve();
            });
          });
        };
        const installer = createContainerWorktreeSignalInstaller({
          ensureHost: async (_id, signal) => {
            await step("host", signal);
            return true;
          },
          ensurePorts: (_id, _port, signal) => step("ports", signal),
          exec: async (_command, _args, options) => {
            await step("exec", options?.signal);
            return { stdout: "", stderr: "" };
          },
        });
        const signals = new ContainerWorktreeSignals({
          installer: { ...installer, support: async () => "supported" },
          context: () =>
            ({
              storage: {},
              agentTools: {
                issueWorktreeSignal: () => ({
                  ...credential,
                  revoke: () => {
                    revoked = true;
                  },
                }),
              },
            }) as never,
          onWarning: () => undefined,
        });
        const watcher = signals.start({ containerId: "container-1", onChange: () => undefined });
        await flushMicrotasks();
        expect(entered.at(-1)).toBe(stage);
        if (outcome === "closed") watcher.close();
        gate.resolve();
        await flushMicrotasks();
        expect(installSignal?.aborted).toBe(outcome === "closed");
        expect(entered).toEqual(
          ["host", "ports", "exec"].slice(0, ["host", "ports", "exec"].indexOf(stage) + 1),
        );
        expect(revoked).toBe(true);
        expect(signals.status().demotions).toEqual(outcome === "failed" ? { "arm-failed": 1 } : {});
        if (outcome === "failed") expect(signals.status().states.demoted).toBe(1);
        watcher.close();
      });
    }
  }
});

/** The script needs bash 5 (`EPOCHREALTIME`, fractional `read -t`), as in the image. */
function bash5(): string | null {
  const bash = Bun.which("bash");
  if (!bash) return null;
  const version = spawnSync(bash, ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" });
  return Number(version.stdout.trim()) >= 5 ? bash : null;
}
const bash = bash5();
// Every script test owns a temporary directory, a private PATH of fakes and its
// own process group, so they run concurrently.
const scriptTest = bash ? test.concurrent : test.skip;

/**
 * What the fake `inotifywait` can use. How long a ring takes to be sent depends
 * on how busy the machine is, so an event that has to follow a ring waits for
 * that ring instead of for a time. The wait ends by itself after 20 s, and the
 * test then fails for the ring that is missing.
 */
const EVENT_HELPERS = [
  'count() { local n=0 line; [ -e "$ORKESTRATOR_WORKTREE_SIGNAL_ROOT/rings" ] && while read -r line; do [ "$line" = "$1" ] && n=$((n+1)); done < "$ORKESTRATOR_WORKTREE_SIGNAL_ROOT/rings"; echo $n; }',
  // `rung <reason> <how many>`
  'rung() { local i=0; while [ "$(count "$1")" -lt "$2" ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done; }',
].join("\n");

describe("orkestrator-worktree-signal", () => {
  /** Fake `inotifywait`, `curl` and `setsid` in a private PATH; every ring is logged. */
  async function withFakes(
    events: string,
    body: (dir: string, run: (mode: string, stdin?: string) => Promise<number>) => Promise<void>,
    timeoutMs = 20_000,
    scriptEnv: Record<string, string> = {},
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "ork-worktree-signal-"));
    try {
      const write = (name: string, text: string) => {
        writeFileSync(join(dir, name), text);
        chmodSync(join(dir, name), 0o755);
      };
      write("inotifywait", `#!${bash}\n${EVENT_HELPERS}\n${events}\n`);
      write(
        "curl",
        `#!${bash}\nfor arg in "$@"; do case "$arg" in X-Orkestrator-Signal:*) echo "\${arg#*: }" >> ${JSON.stringify(join(dir, "rings"))} ;; esac; done\n`,
      );
      // macOS has no setsid; the real one detaches, this one runs in the
      // foreground, under the bash being tested rather than the shebang's.
      write("setsid", `#!/bin/sh\n[ "$1" = -f ] && shift\nexec ${JSON.stringify(bash)} "$@"\n`);
      for (const tool of ["tr", "grep", "mv", "rm", "cat", "sleep", "kill"]) {
        const found = Bun.which(tool);
        if (found) write(tool, `#!/bin/sh\nexec ${JSON.stringify(found)} "$@"\n`);
      }
      const run = async (mode: string, stdin = "") => {
        try {
          // runCommand owns a process group, so a timeout cannot signal the
          // Bun worker or leave the fake watcher running after this fixture.
          // Rings are detached curls, and those started inside the watcher's
          // pipeline outlive the script (its final `wait` only covers `lost`),
          // so wait for the whole group before the rings are read.
          // The script's own trace says when it decided to ring (`ringTimes`).
          const { stderr } = await runCommand(bash!, ["-x", SCRIPT, mode], {
            waitForDescendants: true,
            stdin,
            env: {
              PATH: dir,
              PS4: "+$EPOCHREALTIME ",
              ORKESTRATOR_WORKTREE_SIGNAL_ROOT: dir,
              ORKESTRATOR_WORKTREE_SIGNAL_CONFIG: join(dir, "config"),
              ...scriptEnv,
            },
            timeoutMs,
          });
          writeFileSync(join(dir, "trace"), stderr);
          return 0;
        } catch (error) {
          if (error instanceof CommandFailedError && error.exitCode !== null) return error.exitCode;
          throw error;
        }
      };
      await body(dir, run);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Rings are detached requests, so they are compared without their order. */
  const rings = (dir: string) => {
    try {
      return readFileSync(join(dir, "rings"), "utf8").trim().split("\n").sort();
    } catch {
      return [];
    }
  };

  scriptTest(
    "rings ready, one ring per burst, overflow, and lost when the watcher ends",
    async () => {
      await withFakes(
        [
          "echo 'Setting up watches.  Beware: since -r was given, this may take a while!' >&2",
          "echo 'Watches established.' >&2",
          "printf 'E CREATE\\nE CLOSE_WRITE,CLOSE\\nE CLOSE_WRITE,CLOSE\\n'",
          "rung change 1",
          "echo 'E Q_OVERFLOW'",
          "rung overflow 1",
          "exit 1",
        ].join("\n"),
        async (dir, run) => {
          writeFileSync(join(dir, "config"), 'url = "http://127.0.0.1:9/worktree-signal"\n');
          expect(await run("watch")).toBe(0);
          // Three events in one burst are one ring.
          expect(rings(dir)).toEqual(["change", "lost", "overflow", "ready"]);
        },
        20_000,
        // Time for a busy machine to read the three before the burst counts as over.
        { ORKESTRATOR_WORKTREE_SIGNAL_SETTLE: "1" },
      );
    },
    30_000,
  );

  scriptTest(
    "continuous writes ring before max wait and keep a trailing notification",
    async () => {
      await withFakes(
        [
          "echo 'Watches established.' >&2",
          // It writes until the stream has produced a ring, without a quiet window.
          "i=0; while [ $(count change) -eq 0 ] && [ $i -lt 300 ]; do echo 'E MODIFY'; sleep 0.05; i=$((i+1)); done",
          'cat "$ORKESTRATOR_WORKTREE_SIGNAL_ROOT/rings" > "$ORKESTRATOR_WORKTREE_SIGNAL_ROOT/during-writes"',
          "echo 'E MODIFY'",
          "rung change $(($(count change)+1))",
        ].join("\n"),
        async (dir, run) => {
          writeFileSync(join(dir, "config"), 'url = "http://127.0.0.1:9/worktree-signal"\n');
          expect(await run("watch")).toBe(0);
          expect(readFileSync(join(dir, "during-writes"), "utf8")).toContain("change");
          const during = readFileSync(join(dir, "during-writes"), "utf8").trim().split("\n");
          expect(rings(dir).filter((reason) => reason === "change").length).toBeGreaterThan(
            during.filter((reason) => reason === "change").length,
          );
          expect(rings(dir)).toContain("lost");
        },
        25_000,
        // Longer than the test, so only the maximum wait can have rung.
        { ORKESTRATOR_WORKTREE_SIGNAL_SETTLE: "60" },
      );
    },
    30_000,
  );

  /**
   * When the watcher decided on each ring (epoch ms), oldest first, from its own
   * trace. The clock reading that its minimum gap counts from is the exact time;
   * `ready`, `lost` and a last ring after the events ended have only the line's.
   */
  const ringTimes = (dir: string) => {
    const times: Array<{ at: number; reason: WorktreeSignalReason }> = [];
    for (const line of readFileSync(join(dir, "trace"), "utf8").split("\n")) {
      const rang = /^\++(\d+\.\d+) ring (\w+)$/.exec(line);
      if (rang)
        times.push({ at: Number(rang[1]) * 1_000, reason: rang[2] as WorktreeSignalReason });
      const clock = /^\++\d+\.\d+ last_ring_us=(\d{2,})$/.exec(line);
      if (clock) times.at(-1)!.at = Number(clock[1]) / 1_000;
    }
    return times;
  };

  scriptTest(
    "rings at most once a second by default, delaying a second burst to the gap",
    async () => {
      await withFakes(
        [
          "echo 'Watches established.' >&2",
          "echo 'E MODIFY'",
          // The second burst comes right after the first one's ring and is quiet
          // 0.3 s later, but must wait for the one-second gap after that ring.
          "rung change 1",
          "echo 'E MODIFY'",
          "rung change 2",
        ].join("\n"),
        async (dir, run) => {
          writeFileSync(join(dir, "config"), 'url = "http://127.0.0.1:9/worktree-signal"\n');
          expect(await run("watch")).toBe(0);
          const changes = ringTimes(dir).filter((event) => event.reason === "change");
          expect(changes).toHaveLength(2);
          expect(changes[1]!.at - changes[0]!.at).toBeGreaterThanOrEqual(1_000);
        },
      );
    },
    30_000,
  );

  // The minute-long soak is compressed: the script's quiet window, maximum wait
  // and minimum gap (all overridable) and the burst spacing shrink by this
  // factor, and the recorded ring times are stretched back before they reach the
  // receiver, so every assertion below is about the same 400 ms bursts over a
  // minute. The real one-second gap is the test above.
  const SOAK_SCALE = 4;

  scriptTest(
    "400 ms bursts over a minute stay qualified through the receiver and retain the tail",
    async () => {
      let recorded: Array<{ at: number; reason: WorktreeSignalReason }> = [];
      let writes = { from: 0, to: 0 };
      await withFakes(
        [
          "echo 'Watches established.' >&2",
          'echo "$EPOCHREALTIME" > "$ORKESTRATOR_WORKTREE_SIGNAL_ROOT/writes"',
          `i=0; while [ $i -lt 155 ]; do last="$EPOCHREALTIME"; echo 'E MODIFY'; sleep ${0.4 / SOAK_SCALE}; i=$((i+1)); done`,
          'echo "$last" >> "$ORKESTRATOR_WORKTREE_SIGNAL_ROOT/writes"',
          `sleep ${1.3 / SOAK_SCALE}`,
        ].join("\n"),
        async (dir, run) => {
          writeFileSync(join(dir, "config"), 'url = "http://127.0.0.1:9/worktree-signal"\n');
          expect(await run("watch")).toBe(0);
          // The times below are of decisions. Each one has to have sent its request.
          expect(rings(dir)).toEqual(
            ringTimes(dir)
              .map((event) => event.reason as string)
              .sort(),
          );
          // Without the end of the watcher: an intentional exit sends lost.
          const times = ringTimes(dir).filter((event) => event.reason !== "lost");
          const origin = times[0]!.at;
          const stretched = (at: number) => origin + (at - origin) * SOAK_SCALE;
          recorded = times.map((event) => ({ ...event, at: stretched(event.at) }));
          const [first, last] = readFileSync(join(dir, "writes"), "utf8").trim().split("\n");
          writes = {
            from: stretched(Number(first) * 1_000),
            to: stretched(Number(last) * 1_000),
          };
        },
        // 155 writes: 16 s when idle, and as much longer as the machine is busy.
        90_000,
        {
          ORKESTRATOR_WORKTREE_SIGNAL_SETTLE: String(0.3 / SOAK_SCALE),
          ORKESTRATOR_WORKTREE_SIGNAL_MAX_WAIT_US: String(1_000_000 / SOAK_SCALE),
          ORKESTRATOR_WORKTREE_SIGNAL_MIN_GAP_US: String(1_000_000 / SOAK_SCALE),
        },
      );
      const time = new ManualTime(recorded[0]!.at);
      let ring!: (reason: WorktreeSignalReason) => void;
      let hints = 0;
      const signals = new ContainerWorktreeSignals({
        installer: { support: async () => "supported", install: async () => undefined },
        context: () =>
          ({
            storage: {},
            agentTools: {
              issueWorktreeSignal: (callback: typeof ring) => {
                ring = callback;
                return { ...credential, revoke: () => undefined };
              },
            },
          }) as never,
        nowMs: time.now,
        delay: time.timerFactory.set,
        cancelDelay: time.timerFactory.clear,
        onWarning: () => undefined,
      });
      const watcher = signals.start({
        containerId: "container-1",
        onChange: () => {
          hints += 1;
        },
      });
      await flushMicrotasks();
      try {
        for (const event of recorded) {
          await time.advance(event.at - time.now());
          ring(event.reason);
        }
        await time.advance(CONTAINER_WORKTREE_SIGNAL_MIN_HINT_GAP_MS);
        const changes = recorded.filter((event) => event.reason === "change");
        const durationMs = recorded.at(-1)!.at - recorded[0]!.at;
        expect(writes.to - writes.from).toBeGreaterThan(60_000);
        expect(changes.length).toBeGreaterThan(55);
        expect(changes.length).toBeLessThanOrEqual(Math.ceil(durationMs / 1_000) + 1);
        // A tail after the last 400 ms burst, rather than a dropped pending change.
        expect(changes.at(-1)!.at).toBeGreaterThan(writes.to);
        expect(watcher.qualified).toBe(true);
        expect(signals.status().demotions).toEqual({});
        expect(hints).toBeLessThanOrEqual(
          Math.ceil(durationMs / CONTAINER_WORKTREE_SIGNAL_MIN_HINT_GAP_MS) + 1,
        );
      } finally {
        watcher.close();
      }
    },
    120_000,
  );

  scriptTest(
    "start writes a private config from stdin and launches the watcher",
    async () => {
      await withFakes("echo 'Watches established.' >&2; exit 1", async (dir, run) => {
        expect(await run("start", claudeStateSignalConfig(credential))).toBe(0);
        expect(readFileSync(join(dir, "config"), "utf8")).toBe(claudeStateSignalConfig(credential));
        expect(statSync(join(dir, "config")).mode & 0o777).toBe(0o600);
        // The fake setsid ran the watcher in the foreground: it rang and ended.
        expect(rings(dir)).toEqual(["lost", "ready"]);
        expect(await run("bogus")).toBe(2);
      });
    },
    30_000,
  );

  scriptTest(
    "without a readable config nothing rings",
    async () => {
      await withFakes(
        "echo 'Watches established.' >&2; echo 'E CREATE'; exit 1",
        async (dir, run) => {
          expect(await run("watch")).toBe(0);
          expect(rings(dir)).toEqual([]);
        },
      );
    },
    30_000,
  );
});
