import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Runs the reset-socket `setTypeOfService` race inside Electron's own Node
// (tests/fixtures/socket-tos-guard-runtime.ts) and reports whether the
// main-process guard is needed there. Every run finishes: a runtime whose
// fetch no longer calls the setter, or a host where the race does not
// reproduce, is said so explicitly rather than left to time out.

const RUN_TIMEOUT_MS = 15_000;
const ELECTRON = path.join(import.meta.dir, "../node_modules/.bin/electron");

type RuntimeResult = {
  mode: string;
  electron?: string;
  undici?: string;
  [key: string]: unknown;
};

type Run = { status: number | null; stdout: string; stderr: string; result?: RuntimeResult };

let temporary = "";
let fixture = "";

function runtime(mode: "native" | "unguarded" | "guarded"): Run {
  const run = spawnSync(ELECTRON, [fixture, mode], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    encoding: "utf8",
    timeout: RUN_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
  });
  if (run.error) {
    const code = (run.error as NodeJS.ErrnoException).code;
    throw new Error(
      `Electron runtime (${mode}) did not finish within ${RUN_TIMEOUT_MS} ms (${code}); ` +
        `the fixture must always report an outcome. stderr: ${run.stderr.slice(-2_000)}`,
    );
  }
  const line = run.stdout.split("\n").find((candidate) => candidate.startsWith("RESULT "));
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr,
    result: line ? (JSON.parse(line.slice("RESULT ".length)) as RuntimeResult) : undefined,
  };
}

function describeRuntime(result: RuntimeResult | undefined): string {
  return `Electron ${result?.electron ?? "?"} (undici ${result?.undici ?? "?"})`;
}

function report(message: string): void {
  console.warn(`[socket-tos-guard] ${message}`);
}

function crashedOnSetter(run: Run): boolean {
  return (
    run.status === 1 &&
    run.stderr.includes("syscall: 'setTypeOfService'") &&
    run.stderr.includes("code: 'EINVAL'")
  );
}

// macOS is where setsockopt on a reset TCP socket returns EINVAL. Windows
// explicitly ignores native TOS failures, and Linux has different semantics.
describe.skipIf(process.platform !== "darwin")("socket TOS guard in Electron's runtime", () => {
  beforeAll(async () => {
    temporary = await mkdtemp(path.join(os.tmpdir(), "orkestrator-socket-tos-"));
    fixture = path.join(temporary, "runtime.mjs");
    const build = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "fixtures/socket-tos-guard-runtime.ts")],
      target: "node",
      format: "esm",
      outdir: temporary,
      naming: "runtime.mjs",
    });
    expect(build.success).toBe(true);
  });

  afterAll(async () => {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  });

  test("the guard absorbs the native errno of a reset socket", () => {
    const run = runtime("native");
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    const result = run.result!;
    expect(result.mode).toBe("native");

    const unguarded = result.unguarded as { outcome: string; code?: string; syscall?: string };
    const guarded = result.guarded as { outcome: string; returnedSocket?: boolean };
    // Whatever the native call does, the guarded setter returns the socket.
    expect(guarded).toEqual({ outcome: "returned", returnedSocket: true });

    if (unguarded.outcome === "threw") {
      // The same real race failed natively under the guard, and was absorbed.
      expect(unguarded).toEqual({ outcome: "threw", code: "EINVAL", syscall: "setTypeOfService" });
      expect(result.guardedNativeFailures).toBe(1);
    } else {
      expect(unguarded.outcome).toBe("returned");
      report(
        `${describeRuntime(result)}: setTypeOfService on a reset socket did not fail on this ` +
          "host, so the native errno the guard absorbs could not be reproduced here.",
      );
    }
  }, 30_000);

  test("reports whether fetch in Electron's main process still needs the guard", () => {
    const unguarded = runtime("unguarded");
    const guarded = runtime("guarded");

    // The guarded runtime never crashes, and its fetch rejects through the
    // socket's normal reset error whether or not the setter was reached.
    expect(guarded.stderr).toBe("");
    expect(guarded.status).toBe(0);
    expect(guarded.result).toMatchObject({ mode: "guarded", fetch: "rejected TypeError" });
    const label = describeRuntime(guarded.result);

    if (crashedOnSetter(unguarded)) {
      // Prove the same real race that crashed the unguarded runtime reached
      // the setter under the guard and was absorbed there.
      expect(guarded.result).toMatchObject({
        setterCalls: 1,
        nativeFailures: 1,
        nativeError: { code: "EINVAL", syscall: "setTypeOfService" },
      });
      report(
        `${label}: an unguarded fetch racing a reset connection crashes with ` +
          "setTypeOfService EINVAL; the guard is needed and absorbs it.",
      );
      return;
    }

    // Anything else must be a clean, reported run, never a crash of another kind.
    if (unguarded.status !== 0 || !unguarded.result) {
      throw new Error(
        `unguarded runtime exited ${unguarded.status} without the setTypeOfService crash or a ` +
          `result. stderr: ${unguarded.stderr.slice(-2_000)}`,
      );
    }
    const result = unguarded.result;
    expect(result).toMatchObject({ mode: "unguarded", fetch: "rejected TypeError" });
    if (result.setterCalls === 0) {
      report(
        `${label}: a default fetch does not call setTypeOfService, so the reset race cannot ` +
          "crash the main process; the guard is not needed for fetch on this runtime.",
      );
    } else if (result.nativeFailures === 0) {
      report(
        `${label}: fetch called setTypeOfService but the native call did not fail on this ` +
          "host, so the race could not be reproduced here.",
      );
    } else {
      report(
        `${label}: setTypeOfService failed natively under fetch but did not escape; the ` +
          "runtime's fetch handles it, so the guard is not needed for fetch on this runtime.",
      );
    }
  }, 40_000);
});
