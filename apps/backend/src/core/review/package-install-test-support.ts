import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  newReviewValidationRun,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import type { PackageInstallInput } from "./package-install.js";
import {
  command,
  control,
  fixture,
  fixtures,
  observeUntil,
} from "./validation-worker-test-support.js";

// Shared by package-install.test.ts and validation-worker.install-limit.test.ts.
// Each registers cleanupReviewValidationFixtures with its own afterEach.

export const PATCH = "patches/left@1.0.0.patch";
/** Counts installs outside the tracked files and changes the lock file, as a real one may. */
export const INSTALL = "echo run >> .orkestrator/installs; echo changed >> bun.lock";
export const seesInstall = 'test "$(wc -l < .orkestrator/installs)" -eq 1';

type Git = Awaited<ReturnType<typeof fixture>>["git"];

/** A pipeline's branch with a commit of its own, and a target it can take commits in from. */
export async function pipelineBranch() {
  const { root, git } = await fixture();
  const commit = async (files: Record<string, string>, message: string) => {
    for (const [file, contents] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), contents);
    }
    git("add", ".");
    git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const createdFrom = await commit(
    {
      "package.json": '{"name":"app"}\n',
      "bun.lock": "lock 1\n",
      [PATCH]: "patch 1\n",
      "app.ts": "app 1\n",
    },
    "packages",
  );
  git("switch", "-c", "work");
  await commit({ "change.ts": "change\n" }, "the change under test");
  /** Commits to the target, as another pull request would. */
  const onTarget = async (files: Record<string, string>) => {
    git("switch", "main");
    const target = await commit(files, "another change");
    git("switch", "work");
    return target;
  };
  const install: PackageInstallInput = { createdFrom, steps: [INSTALL], shell: "/bin/bash" };
  return { root, git, commit, createdFrom, onTarget, install };
}

export function newRun(root: string, git: Git, shell = "true"): ReviewValidationRun {
  const run = newReviewValidationRun(`review-validation-${randomUUID()}`, {
    headRef: git("rev-parse", "HEAD"),
    commands: [command("test-01", shell)],
    limitations: [],
  });
  fixtures.push({ root, run });
  return run;
}

export async function runTests(
  root: string,
  run: ReviewValidationRun,
  install: PackageInstallInput | undefined,
  {
    targetRef = "main",
    env = {},
    observeMs = 15_000,
  }: { targetRef?: string; env?: Record<string, string>; observeMs?: number } = {},
): Promise<ReviewValidationRun> {
  await control(root, run, "start", env, undefined, undefined, targetRef, false, install);
  return observeUntil(
    root,
    run,
    (next) => !["planned", "running"].includes(next.status),
    observeMs,
  );
}

/** The login shells a machine may have; a test skips those this one lacks. */
export const SYSTEM_SHELLS = ["/bin/bash", "/bin/zsh", "/bin/sh", "/bin/dash", "/bin/ksh"];

const WRITE_NUMBERS = "for fd in 0 1 2 3 4 5 6 7 8 9; do echo 1 >&$fd; done";
/**
 * Writes a number to every descriptor it can, itself and from a program it
 * starts, and leaves its own input changed. It ends with `:` because an
 * interactive zsh without a terminal reports status 1 for a working
 * `exec </dev/null`, which would end a chain of setup commands at the first one.
 */
export const NOISY_STEP = `(${WRITE_NUMBERS}) 2>&1; /bin/sh -c '${WRITE_NUMBERS}' 2>&1; cat; exec </dev/null; :`;

/**
 * What the report says about an install with these setup commands in this login
 * shell. The install has its usual long time limit unless `limitMs` is given.
 */
export async function installReport(
  shell: string,
  steps: string[],
  limitMs?: number,
): Promise<string | undefined> {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ [PATCH]: "patch 2\n" });
  git("merge", "main", "-m", "take in the target");
  // Without the start-up files of whoever runs the tests.
  const home = path.join(root, ".orkestrator/home");
  await mkdir(home, { recursive: true });
  const env = {
    HOME: home,
    ZDOTDIR: home,
    ...(limitMs ? { ORKESTRATOR_PACKAGE_INSTALL_TIMEOUT_MS: String(limitMs) } : {}),
  };
  const options = { env, observeMs: 50_000 };
  const run = await runTests(root, newRun(root, git), { ...install, shell, steps }, options);
  return run.results[0]!.limitation ?? undefined;
}
