import { expect, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Outcome } from "./fixtures/socket-tos-guard-runtime";

// Printed by tests/fixtures/socket-tos-guard-runtime.ts when a run settles.
const OUTCOME_PREFIX = "socket-tos-guard-outcome ";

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

function requireOutcome(
  run: SpawnSyncReturns<string>,
  mode: Outcome["mode"],
  settled: Outcome["settled"],
): Outcome {
  let outcome: Outcome | undefined;
  try {
    outcome = outcomeOf(run);
  } catch (cause) {
    throw new Error(describeRun(mode, run), { cause });
  }
  if (
    run.error ||
    run.status !== 0 ||
    run.stderr ||
    outcome?.mode !== mode ||
    outcome.settled !== settled ||
    outcome.peerReset !== true
  ) {
    throw new Error(describeRun(mode, run));
  }
  return outcome;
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
// Compare the default fetch with and without the guard, then exercise the
// guarded native setter on its own reset connection.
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
      const run = (mode: Outcome["mode"]) =>
        spawnSync(path.join(import.meta.dir, "../node_modules/.bin/electron"), [fixture, mode], {
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: "1",
            // Keep the fixture on the runtime's default dispatcher even when
            // the developer enables Node's environment proxy support.
            NODE_OPTIONS: "",
            NODE_USE_ENV_PROXY: "",
            NO_PROXY: "127.0.0.1",
            no_proxy: "127.0.0.1",
          },
          encoding: "utf8",
          // The fixture bounds its request and reset waits. This also covers startup.
          timeout: 15_000,
          maxBuffer: 64 * 1024,
        });

      // Run the same real race unguarded first. Merely checking a rejected
      // fetch could pass even if undici stopped calling the setter, so the
      // fixture reports whether the setter was reached and whether it failed.
      const unguarded = run("unguarded");
      if (unguarded.error) throw new Error(describeRun("unguarded", unguarded));
      const guardNeeded = crashedOnRace(unguarded);
      const unguardedOutcome = guardNeeded
        ? undefined
        : requireOutcome(unguarded, "unguarded", "rejected");

      const guarded = run("guarded");
      const guardedOutcome = requireOutcome(guarded, "guarded", "rejected");
      if (
        guardNeeded &&
        (guardedOutcome.setterCalls !== 1 || guardedOutcome.nativeFailures !== 1)
      ) {
        throw new Error(describeRun("guarded", guarded));
      }

      const native = run("guarded-native");
      const nativeOutcome = requireOutcome(native, "guarded-native", "returned");
      if (nativeOutcome.setterCalls !== 1 || nativeOutcome.nativeFailures !== 1) {
        throw new Error(describeRun("guarded-native", native));
      }

      const { electron, node, undici } = guardedOutcome;
      const verdict = !unguardedOutcome
        ? "The unguarded default fetch crashed with setTypeOfService EINVAL. The guard caught it."
        : unguardedOutcome.setterCalls === 0
          ? "This default fetch skipped setTypeOfService, so it did not need the guard."
          : unguardedOutcome.nativeFailures === 0
            ? "The setter ran without EINVAL. This trial did not reproduce the race."
            : "The unguarded default fetch contained the native setTypeOfService EINVAL.";
      process.stdout.write(
        `socket-tos-guard (Electron ${electron}, Node ${node}, Undici ${undici}): ${verdict}\n` +
          "The guarded fetch rejected after the peer reset, and the direct setter guard caught native EINVAL.\n",
      );
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  },
  50_000,
);
