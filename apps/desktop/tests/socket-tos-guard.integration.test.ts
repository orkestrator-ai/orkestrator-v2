import { expect, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Printed by tests/fixtures/socket-tos-guard-runtime.ts when a run settles.
const OUTCOME_PREFIX = "socket-tos-guard-outcome ";

type Outcome = {
  mode: "guarded" | "unguarded";
  settled: "rejected" | "resolved" | "timed-out";
  setterCalls: number;
  nativeFailures: number;
  electron?: string;
  node?: string;
  undici?: string;
};

function describeRun(label: string, run: SpawnSyncReturns<string>): string {
  return [
    `${label} run: status ${run.status}, signal ${run.signal}, error ${run.error?.message ?? "none"}`,
    `stdout:\n${run.stdout ?? ""}`,
    `stderr:\n${run.stderr ?? ""}`,
  ].join("\n");
}

function outcomeOf(run: SpawnSyncReturns<string>): Outcome | undefined {
  const line = (run.stdout ?? "").split("\n").find((entry) => entry.startsWith(OUTCOME_PREFIX));
  return line ? (JSON.parse(line.slice(OUTCOME_PREFIX.length)) as Outcome) : undefined;
}

function crashedOnRace(run: SpawnSyncReturns<string>): boolean {
  return (
    run.status === 1 &&
    run.stderr.includes("syscall: 'setTypeOfService'") &&
    run.stderr.includes("code: 'EINVAL'")
  );
}

// macOS is where setsockopt on a reset TCP socket returns EINVAL. Windows
// explicitly ignores native TOS failures, and Linux has different semantics.
//
// The test reports which of two answers this host gives. Either the unguarded
// runtime still crashes on the race, so the guard is needed and must catch it,
// or the runtime's own undici no longer reaches it (it skips or catches the
// setter), so the guard is not needed here; the guarded run must still settle
// normally either way. Anything else, a hang included, fails with the evidence.
test.skipIf(process.platform !== "darwin")(
  "Electron's native reset-socket errno is guarded and fetch rejects without an uncaught exception",
  async () => {
    const temporary = await mkdtemp(path.join(os.tmpdir(), "orkestrator-socket-tos-"));
    try {
      const fixture = path.join(temporary, "runtime.mjs");
      const build = await Bun.build({
        entrypoints: [path.join(import.meta.dir, "fixtures/socket-tos-guard-runtime.ts")],
        target: "node",
        format: "esm",
        outdir: temporary,
        naming: "runtime.mjs",
      });
      expect(build.success).toBe(true);
      const run = (mode: string) =>
        spawnSync(path.join(import.meta.dir, "../node_modules/.bin/electron"), [fixture, mode], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          encoding: "utf8",
          // The fixture bounds its own request at 5 s; this is only a backstop.
          timeout: 15_000,
          maxBuffer: 64 * 1024,
        });

      // Run the same real race unguarded first. Merely checking a rejected
      // fetch could pass even if undici stopped calling the setter, so the
      // fixture reports whether the setter was reached and whether it failed.
      const unguarded = run("unguarded");
      if (unguarded.error) throw new Error(describeRun("unguarded", unguarded));
      const unguardedOutcome = outcomeOf(unguarded);
      const guardNeeded = crashedOnRace(unguarded);
      if (!guardNeeded) {
        // No crash: the run must have settled on its own with a normal
        // rejection, not hung or crashed for another reason.
        if (unguarded.status !== 0 || unguardedOutcome?.settled !== "rejected") {
          throw new Error(describeRun("unguarded", unguarded));
        }
      }

      const guarded = run("guarded");
      if (guarded.error) throw new Error(describeRun("guarded", guarded));
      const guardedOutcome = outcomeOf(guarded);
      expect(guarded.stderr).toBe("");
      expect(guarded.status).toBe(0);
      expect(guardedOutcome?.settled).toBe("rejected");

      if (guardNeeded) {
        // The guard caught the very failure that crashed the unguarded run.
        expect(guardedOutcome?.setterCalls).toBe(1);
        expect(guardedOutcome?.nativeFailures).toBe(1);
        console.info(
          "socket-tos-guard: the unguarded Electron runtime crashes on the reset-socket " +
            "setTypeOfService race on this host; the guard is needed and caught it.",
        );
      } else {
        const runtime = `Electron ${unguardedOutcome?.electron}, Node ${unguardedOutcome?.node}, undici ${unguardedOutcome?.undici}`;
        const reason =
          unguardedOutcome?.setterCalls === 0
            ? "its undici did not call setTypeOfService for a default fetch"
            : unguardedOutcome?.nativeFailures === 0
              ? "setTypeOfService did not fail on the reset socket on this host"
              : "its undici caught the setTypeOfService failure itself";
        console.info(
          `socket-tos-guard: race not reproduced on this host (${runtime}): ${reason}; ` +
            "the guard is not needed by this runtime, and the guarded fetch still rejected normally.",
        );
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  },
  40_000,
);
