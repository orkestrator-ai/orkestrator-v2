import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { newChangeTestState } from "@orkestrator/protocol/change-tests";
import {
  newReviewValidationRun,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { recordTestGaps } from "../test-selection/index.js";
import { markRunStarted, requeueUnfinished, settleTestRun } from "../test-selection/settle.js";
import {
  BEFORE_INSTALL_REF,
  createPackageInstaller,
  describeDuration,
  INSTALLED_PACKAGES_FILE,
  isLockFile,
  isPackageManifest,
  KEPT_INSTALL_CHANGES_REFS,
  PACKAGES_NOT_INSTALLED,
  type PackageInstallerDependencies,
  type PackageInstallInput,
} from "./package-install.js";
import { validationPreparation } from "./validation-service.js";
import {
  cleanupReviewValidationFixtures,
  command,
  control,
  fixture,
  fixtures,
  observeUntil,
  workersDirectory,
} from "./validation-worker-test-support.js";

afterEach(cleanupReviewValidationFixtures);

const PATCH = "patches/left@1.0.0.patch";
/** Counts installs outside the tracked files and changes the lock file, as a real one may. */
const INSTALL = "echo run >> .orkestrator/installs; echo changed >> bun.lock";
const seesInstall = 'test "$(wc -l < .orkestrator/installs)" -eq 1';

type Git = Awaited<ReturnType<typeof fixture>>["git"];

/** A pipeline's branch with a commit of its own, and a target it can take commits in from. */
async function pipelineBranch() {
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

function newRun(root: string, git: Git, shell = "true"): ReviewValidationRun {
  const run = newReviewValidationRun(`review-validation-${randomUUID()}`, {
    headRef: git("rev-parse", "HEAD"),
    commands: [command("test-01", shell)],
    limitations: [],
  });
  fixtures.push({ root, run });
  return run;
}

async function runTests(
  root: string,
  run: ReviewValidationRun,
  install: PackageInstallInput | undefined,
  { targetRef = "main", env = {} }: { targetRef?: string; env?: Record<string, string> } = {},
): Promise<ReviewValidationRun> {
  await control(root, run, "start", env, undefined, undefined, targetRef, false, install);
  return observeUntil(root, run, (next) => !["planned", "running"].includes(next.status), 15_000);
}

/** The commit recorded as installed, or `unknown`. */
const recorded = async (root: string): Promise<string> =>
  (await readFile(path.join(root, ".git", INSTALLED_PACKAGES_FILE), "utf8")).trim();

/** The installer without a worker around it, so that a test can make Git or a step fail. */
function installerFor(
  root: string,
  headRef: string,
  install: PackageInstallInput,
  overrides: Partial<PackageInstallerDependencies> = {},
) {
  const reasons: string[] = [];
  const notes: string[] = [];
  // The folder's name becomes part of a ref, so it has the form of a run's id:
  // Git refuses a name that starts with a dot.
  const directory = path.join(root, ".orkestrator", "test-run");
  mkdirSync(directory, { recursive: true });
  const realGit: PackageInstallerDependencies["git"] = (args, index) => {
    const result = spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...(index ? { GIT_INDEX_FILE: index } : {}) },
    });
    return result.status === 0 ? result.stdout : null;
  };
  const make = (more: Partial<PackageInstallerDependencies> = {}) =>
    createPackageInstaller(
      createRequire(import.meta.url),
      {
        root,
        directory,
        headRef,
        targetRef: "main",
        install,
        isLockFile,
        isPackageFile: (file) => isLockFile(file) || isPackageManifest(file),
        git: realGit,
        announce: (reason) => reasons.push(reason),
        note: (text) => notes.push(text),
        // Really runs the script; its standard input is a file, as in the worker.
        execute: async (argv, env) => {
          const steps = path.join(root, ".orkestrator", "steps");
          const result = spawnSync("bash", ["-c", ': >"$0"; exec 0<>"$0"; "$@"', steps, ...argv], {
            cwd: root,
            env: { ...env, HOME: path.join(root, ".orkestrator") } as NodeJS.ProcessEnv,
          });
          const reported = (await readFile(steps, "utf8")).trim().split("\n").pop();
          return { code: result.status, step: Number(reported) || undefined };
        },
        ...overrides,
        ...more,
      },
      {
        notInstalled: PACKAGES_NOT_INSTALLED,
        markerFile: INSTALLED_PACKAGES_FILE,
        beforeRef: BEFORE_INSTALL_REF,
        keptRefs: KEPT_INSTALL_CHANGES_REFS,
      },
    );
  return { make, realGit, reasons, notes };
}

const installs = async (root: string): Promise<number> =>
  existsSync(path.join(root, ".orkestrator/installs"))
    ? (await readFile(path.join(root, ".orkestrator/installs"), "utf8")).trim().split("\n").length
    : 0;

test("a merge that brings in only a changed patch installs once, before the tests", async () => {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ [PATCH]: "patch 2\n" });
  git("merge", "main", "-m", "take in the target");

  const first = await runTests(root, newRun(root, git, seesInstall), install);
  expect(first.results[0]).toMatchObject({ status: "passed", exitCode: 0 });
  // What the install did to a tracked file is gone, and the branch did not move.
  expect(git("status", "--porcelain")).toBe("");
  expect(await readFile(path.join(root, "bun.lock"), "utf8")).toBe("lock 1\n");
  expect(first.environmentChanges ?? []).toEqual([]);

  const second = await runTests(root, newRun(root, git, seesInstall), install);
  expect(second.results[0]!.status).toBe("passed");
  expect(await installs(root)).toBe(1);
}, 40_000);

test("commits that change no package install nothing", async () => {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ "app.ts": "app 2\n", "docs/fixture.patch": "no package patch\n" });
  git("merge", "main", "-m", "take in the target");
  const run = await runTests(root, newRun(root, git), install);
  expect(run.results[0]!.status).toBe("passed");
  expect(await installs(root)).toBe(0);
}, 30_000);

test("the branch's own package change is not taken for the target's", async () => {
  const { root, git, commit, onTarget, install } = await pipelineBranch();
  await commit({ "package.json": '{"name":"app","version":"2.0.0"}\n' }, "own");
  await onTarget({ "app.ts": "app 2\n" });
  git("merge", "main", "-m", "take in the target");
  await runTests(root, newRun(root, git), install);
  expect(await installs(root)).toBe(0);
}, 30_000);

test("rewriting the branch's own commits is no commit from elsewhere", async () => {
  const { root, git, commit, install } = await pipelineBranch();
  const own = await commit({ "package.json": '{"name":"app","version":"2.0.0"}\n' }, "own");
  await commit({ "change.ts": "more\n" }, "later");
  git("rebase", "--force-rebase", own);
  expect(git("log", "-g", "--format=%gs", "HEAD")).toContain("(start): checkout");
  await runTests(root, newRun(root, git), install);
  expect(await installs(root)).toBe(0);
}, 30_000);

test.each(["merge", "rebase"])(
  "a %s is seen when the target's tracking ref was never updated",
  async (how) => {
    const { root, git, createdFrom, onTarget, install } = await pipelineBranch();
    git("update-ref", "refs/remotes/origin/main", createdFrom);
    const target = await onTarget({ "bun.lock": "lock 2\n" });
    if (how === "merge") git("merge", target, "-m", "take in the target");
    else git("rebase", target);
    const run = await runTests(root, newRun(root, git), install, { targetRef: "origin/main" });
    expect(run.results[0]!.status).toBe("passed");
    expect(await installs(root)).toBe(1);
  },
  30_000,
);

test.each(["merge", "reset"])(
  "a branch without commits of its own that moves forward by a %s installs, with a stale tracking ref",
  async (how) => {
    const { root, git, createdFrom, onTarget, install } = await pipelineBranch();
    git("update-ref", "refs/remotes/origin/main", createdFrom);
    const target = await onTarget({ [PATCH]: "patch 2\n" });
    git("reset", "--hard", createdFrom);
    // The target's commit was made in this checkout, which a fetched one is not.
    git("reflog", "expire", "--expire=all", "--all");
    git("reset", "--hard", createdFrom);
    if (how === "merge") git("merge", "--ff-only", target);
    else git("reset", "--hard", target);
    const run = await runTests(root, newRun(root, git), install, { targetRef: "origin/main" });
    expect(run.results[0]!.status).toBe("passed");
    expect(await installs(root)).toBe(1);
  },
  30_000,
);

test("a failed install the target then undoes is still repaired", async () => {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ [PATCH]: "patch 2\n" });
  git("merge", "main", "-m", "take in the target");
  const failed = await runTests(root, newRun(root, git), { ...install, steps: ["exit 1"] });
  expect(failed.results[0]!.status).toBe("incomplete");
  await onTarget({ [PATCH]: "patch 1\n" });
  git("merge", "main", "-m", "take in the undone change");
  // The packages are again those of the creation commit, but the install broke them.
  const run = await runTests(root, newRun(root, git, seesInstall), install);
  expect(run.results[0]!.status).toBe("passed");
  expect(await recorded(root)).toBe(git("rev-parse", "HEAD"));
}, 40_000);

test("a failed install is the reported cause, and the change gets no Fix for it", async () => {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ "package.json": '{"name":"app","version":"2.0.0"}\n' });
  git("merge", "main", "-m", "take in the target");
  const failing = {
    ...install,
    steps: ["true", "echo broken >> bun.lock; echo > report.txt; echo why; exit 3 # TOKEN=hunter2"],
  };

  const state = newChangeTestState("required");
  state.items = [
    {
      id: "t1",
      kind: "file",
      target: "change.test.ts",
      addedBy: "build",
      reason: "Covers it.",
      status: "pending",
    },
  ];
  for (let tries = 0; tries < 2; tries++) {
    const planned = newRun(root, git, "touch .orkestrator/ran");
    markRunStarted(state, planned, new Map([["test-01", ["t1"]]]));
    const run = await runTests(root, planned, failing);
    expect(run.status).toBe("completed");
    const { status, limitation, exitCode } = run.results[0]!;
    expect({ status, exitCode }).toEqual({ status: "incomplete", exitCode: null });
    expect(limitation).toStartWith(PACKAGES_NOT_INSTALLED);
    expect(limitation).toContain("setup command 2 of 2 ended with exit code 3");
    // A setup command may hold a token, and this text ends up in a pull request.
    expect(JSON.stringify([run, validationPreparation(run)])).not.toContain("hunter2");
    // The first try may have left half an install behind.
    expect(limitation).toContain(
      tries === 0 ? "changed package.json" : "it is not known which packages are installed",
    );
    const log = `.orkestrator/review-artifacts/${run.id}/package-install.txt`;
    expect(limitation).toContain(log);
    expect(await readFile(path.join(root, log), "utf8")).toContain("why");
    expect(git("status", "--porcelain")).toBe("");
    settleTestRun(state, run, new Map());
    expect(requeueUnfinished(state)).toBe(tries === 0 ? 1 : 0);
  }
  expect(existsSync(path.join(root, ".orkestrator/ran"))).toBe(false);
  recordTestGaps(state);
  expect(state.items[0]).toMatchObject({ status: "unfinished" });
  expect(state.items[0]!.gap).toStartWith(PACKAGES_NOT_INSTALLED);
  expect(state.items[0]!.gap).not.toContain("hunter2");
  expect(state.items[0]!.caused).toBeUndefined();

  // Nothing was recorded as installed, so a repaired setup installs.
  const run = await runTests(root, newRun(root, git, seesInstall), install);
  expect(run.results[0]!.status).toBe("passed");
}, 60_000);

test("setup commands without this machine's trust do not run, and the tests say so", async () => {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ [PATCH]: "patch 2\n" });
  git("merge", "main", "-m", "take in the target");
  const held = { ...install, steps: [], held: "they are not approved" };
  const run = await runTests(root, newRun(root, git), held);
  expect(run.results[0]!.status).toBe("incomplete");
  expect(run.results[0]!.limitation).toContain("they are not approved");
  expect(await installs(root)).toBe(0);
}, 30_000);

test("a project without an install step runs its tests as before", async () => {
  const { root, git, onTarget, createdFrom } = await pipelineBranch();
  await onTarget({ "package.json": "{}\n" });
  git("merge", "main", "-m", "take in the target");
  // The container form reads the workspace's own file, which this project lacks.
  const run = await runTests(root, newRun(root, git), { createdFrom, steps: [], container: true });
  expect(run.results[0]!.status).toBe("passed");
}, 30_000);

test("a stop ends a running install, which counts as not done", async () => {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ [PATCH]: "patch 2\n" });
  git("merge", "main", "-m", "take in the target");
  const run = newRun(root, git);
  const slow = { ...install, steps: ["echo half >> bun.lock; sleep 60"] };
  await control(root, run, "start", {}, undefined, undefined, "main", false, slow);
  await observeUntil(
    root,
    run,
    (next) => next.queueReason?.startsWith("Installing packages") === true,
    10_000,
  );
  expect((await control(root, run, "cancel")).status).toBe("cancelled");
  expect(git("status", "--porcelain")).toBe("");
  expect(await recorded(root)).toBe("unknown");
}, 30_000);

test("an install that takes too long is ended and named", async () => {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ [PATCH]: "patch 2\n" });
  git("merge", "main", "-m", "take in the target");
  const run = await runTests(
    root,
    newRun(root, git),
    { ...install, steps: ["sleep 60"] },
    { env: { ORKESTRATOR_PACKAGE_INSTALL_TIMEOUT_MS: "1000" } },
  );
  expect(run.results[0]!.limitation).toContain(
    "setup command 1 of 1 did not finish within 1 second.",
  );
}, 30_000);

// A login shell may close or keep other descriptors than the next one does.
for (const shell of ["/bin/bash", "/bin/zsh", "/bin/sh", "/bin/dash", "/bin/ksh"]) {
  test.skipIf(!existsSync(shell))(
    `${shell} names the setup command that failed or took too long, whatever the commands print`,
    async () => {
      const { root, git, onTarget, install } = await pipelineBranch();
      await onTarget({ [PATCH]: "patch 2\n" });
      git("merge", "main", "-m", "take in the target");
      // Without the start-up files of whoever runs the tests.
      const home = path.join(root, ".orkestrator/home");
      await mkdir(home, { recursive: true });
      const env = { HOME: home, ZDOTDIR: home, ORKESTRATOR_PACKAGE_INSTALL_TIMEOUT_MS: "3000" };
      // Writes a number to every descriptor it can, itself and from a program it
      // starts, and leaves its own input changed.
      const write = "for fd in 0 1 2 3 4 5 6 7 8 9; do echo 1 >&$fd; done";
      const noisy = `(${write}) 2>&1; /bin/sh -c '${write}' 2>&1; cat; exec </dev/null`;
      const reason = async (last: string) => {
        const steps = [noisy, noisy, `${noisy}; ${last}`, "true"];
        const run = await runTests(root, newRun(root, git), { ...install, shell, steps }, { env });
        return run.results[0]!.limitation;
      };
      expect(await reason("exit 3")).toContain("setup command 3 of 4 ended with exit code 3");
      expect(await reason("sleep 60")).toContain(
        "setup command 3 of 4 did not finish within 3 seconds.",
      );
    },
    60_000,
  );
}

test("the checkout is left as it was, with what the user had open", async () => {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ [PATCH]: "patch 2\n" });
  git("merge", "main", "-m", "take in the target");
  await writeFile(path.join(root, "app.ts"), "being edited\n");
  await writeFile(path.join(root, "yarn.lock"), "mine\n");
  // Staged and changed again: both versions are the user's.
  await writeFile(path.join(root, "bun.lock"), "staged\n");
  git("add", "bun.lock");
  await writeFile(path.join(root, "bun.lock"), "edited\n");
  const before = git("status", "--porcelain");
  const steps = [
    "echo {} > package-lock.json; echo x > built.txt; git add built.txt; mkdir out; echo x > 'out/a report.txt'",
    "echo install > bun.lock; git add bun.lock; echo again > bun.lock; echo install > yarn.lock; rm change.ts",
  ];
  const run = await runTests(root, newRun(root, git), { ...install, steps });
  expect(run.results[0]!.status).toBe("passed");
  expect(git("status", "--porcelain")).toBe(before);
  expect(git("show", ":bun.lock")).toBe("staged");
  expect(await readFile(path.join(root, "bun.lock"), "utf8")).toBe("edited\n");
  expect(await readFile(path.join(root, "yarn.lock"), "utf8")).toBe("mine\n");
  expect(await readFile(path.join(root, "app.ts"), "utf8")).toBe("being edited\n");
  expect(await readFile(path.join(root, "change.ts"), "utf8")).toBe("change\n");
}, 30_000);

test("an edit saved while the install runs is kept, and the run says where", async () => {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ [PATCH]: "patch 2\n" });
  git("merge", "main", "-m", "take in the target");
  const run = newRun(root, git);
  const waits = "touch .orkestrator/waits; until [ -e .orkestrator/go ]; do sleep 0.05; done";
  await control(root, run, "start", {}, undefined, undefined, "main", false, {
    ...install,
    steps: [waits],
  });
  const deadline = Date.now() + 10_000;
  while (!existsSync(path.join(root, ".orkestrator/waits")) && Date.now() < deadline) {
    await Bun.sleep(20);
  }
  await writeFile(path.join(root, "app.ts"), "staged by a person\n");
  git("add", "app.ts");
  await writeFile(path.join(root, "app.ts"), "saved by a person\n");
  await writeFile(path.join(root, ".orkestrator/go"), "");
  const done = await observeUntil(root, run, (next) => next.status === "completed", 15_000);
  expect(done.results[0]!.status).toBe("passed");
  expect(git("status", "--porcelain")).toBe("");

  const [limitation] = validationPreparation(done).limitations;
  expect(limitation).toContain("put back as they were: app.ts.");
  const ref = /refs\/orkestrator\/\S+?(?=,)/.exec(limitation!)![0];
  expect(git("show", `${ref}:app.ts`)).toBe("saved by a person");
  expect(git("show", `${ref}^2:app.ts`)).toBe("staged by a person");
}, 30_000);

test("the run after a worker that was killed during an install cleans up after it", async () => {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ [PATCH]: "patch 2\n" });
  git("merge", "main", "-m", "take in the target");
  const half = "echo half >> bun.lock; echo x > report.txt; touch .orkestrator/half; sleep 60";
  const run = newRun(root, git);
  await control(root, run, "start", {}, undefined, undefined, "main", false, {
    ...install,
    steps: [half],
  });
  const deadline = Date.now() + 10_000;
  while (!existsSync(path.join(root, ".orkestrator/half")) && Date.now() < deadline) {
    await Bun.sleep(20);
  }
  const record = (await readdir(workersDirectory(root))).find((name) => name.endsWith(".json"));
  const { pid, directory } = JSON.parse(
    await readFile(path.join(workersDirectory(root), record!), "utf8"),
  ) as { pid: number; directory: string };
  // Only ever the worker this test started.
  expect(path.basename(directory)).toBe(run.id);
  process.kill(pid, "SIGKILL");
  expect(git("status", "--porcelain")).toContain("bun.lock");

  const next = newRun(root, git, seesInstall);
  await control(root, next, "start", {}, undefined, undefined, "main", false, install);
  const done = await observeUntil(root, next, (now) => now.status === "completed", 30_000);
  expect(done.results[0]!.status).toBe("passed");
  expect(git("status", "--porcelain")).toBe("");
  expect(await readFile(path.join(root, "bun.lock"), "utf8")).toBe("lock 1\n");
}, 60_000);

test.each(["package-install.txt", "package-install.txt.step"])(
  "a link at %s is not written through",
  async (name) => {
    const { root, git, onTarget, install } = await pipelineBranch();
    await onTarget({ [PATCH]: "patch 2\n" });
    git("merge", "main", "-m", "take in the target");
    const run = newRun(root, git);
    const directory = path.join(root, ".orkestrator/review-artifacts", run.id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const victim = path.join(root, ".orkestrator/victim");
    await writeFile(victim, "untouched\n");
    await symlink(victim, path.join(directory, name));
    const done = await runTests(root, run, install);
    expect(done.results[0]!.limitation).toContain("its output file could not be created");
    expect(await readFile(victim, "utf8")).toBe("untouched\n");
    expect(await installs(root)).toBe(0);
  },
  30_000,
);

test.each([
  [
    "a file cannot be restored",
    (args: string[]) => args.includes("restore"),
    "could not be put back",
  ],
  ["the checkout cannot be read", (args: string[]) => args[0] === "add", "could not be put back"],
])(
  "an install is not recorded when %s, and the next run finishes the cleanup",
  async (_name, breaks, reason) => {
    const { root, git, onTarget, install } = await pipelineBranch();
    await onTarget({ [PATCH]: "patch 2\n" });
    git("merge", "main", "-m", "take in the target");
    let ran = false;
    const { make, realGit } = installerFor(root, git("rev-parse", "HEAD"), {
      ...install,
      steps: ["echo changed >> bun.lock"],
    });
    await mkdir(path.join(root, ".orkestrator"), { recursive: true });
    const broken = make({
      git: (args, index) => (ran && breaks(args) ? null : realGit(args, index)),
      execute: async () => {
        await writeFile(path.join(root, "bun.lock"), "changed\n");
        ran = true;
        return { code: 0, step: 1 };
      },
    });
    expect(await broken.ensure()).toContain(reason);
    expect(await recorded(root)).toBe("unknown");
    expect(git("status", "--porcelain")).toContain("bun.lock");

    expect(await make().ensure()).toBeUndefined();
    expect(git("status", "--porcelain")).toBe("");
    expect(await recorded(root)).toBe(git("rev-parse", "HEAD"));
    expect(git("for-each-ref", BEFORE_INSTALL_REF)).toBe("");
    expect(git("show", `${KEPT_INSTALL_CHANGES_REFS}/test-run-1:bun.lock`)).toBe("changed");
  },
  30_000,
);

test("commits made while the install runs are not undone", async () => {
  const { root, git, commit, onTarget, install } = await pipelineBranch();
  await onTarget({ [PATCH]: "patch 2\n" });
  git("merge", "main", "-m", "take in the target");
  await mkdir(path.join(root, ".orkestrator"), { recursive: true });
  const { make } = installerFor(root, git("rev-parse", "HEAD"), install);
  const installer = make({
    execute: async () => {
      await commit({ "app.ts": "committed meanwhile\n" }, "meanwhile");
      return { code: 0, step: 1 };
    },
  });
  expect(await installer.ensure()).toContain("the branch moved to another commit");
  expect(git("status", "--porcelain")).toBe("");
  expect(await readFile(path.join(root, "app.ts"), "utf8")).toBe("committed meanwhile\n");
  expect(await recorded(root)).toBe("unknown");
}, 30_000);

/** A container's branch that took in a target with these setup steps. */
async function containerBranch(config: string) {
  const branch = await pipelineBranch();
  const { root, git, onTarget, createdFrom } = branch;
  await onTarget({
    "custom/a.patch": "2\n",
    "package.json": '{"patchedDependencies":{"a@1.0.0":"custom/a.patch"}}\n',
    "sub/marker.txt": "x\n",
    "orkestrator-ai.json": config,
  });
  git("merge", "main", "-m", "take in the target");
  await mkdir(path.join(root, ".orkestrator"), { recursive: true });
  // bash stands in for the container's zsh, which a test machine may lack.
  const install = { createdFrom, steps: [], container: true, shell: "/bin/bash" };
  return { ...branch, installer: installerFor(root, git("rev-parse", "HEAD"), install) };
}

test("a container's setup steps really run, each in a shell of its own as at creation", async () => {
  const setupContainer = [
    `cd sub && test -f marker.txt && export LEAKED=1 && echo "it's one" >> ../.orkestrator/order`,
    "",
    `test -d sub && echo "two \${LEAKED:-clean} $(basename "$PWD")" >> .orkestrator/order`,
  ];
  const { root, installer } = await containerBranch(JSON.stringify({ setupContainer }));
  expect(await installer.make().ensure()).toBeUndefined();
  const order = () => readFile(path.join(root, ".orkestrator/order"), "utf8");
  expect(await order()).toBe(`it's one\ntwo clean ${path.basename(root)}\n`);
  // A patch outside `patches/` counts because a manifest names it.
  expect(installer.reasons).toEqual([
    "Installing packages, because commits this branch took in changed custom/a.patch, package.json",
  ]);
  expect(await installer.make().ensure()).toBeUndefined();
  expect((await order()).split("\n")).toHaveLength(3);
}, 30_000);

test("a container's setup ends at the first step that fails, and says which", async () => {
  const setupContainer = ["true", "(exit 4)", "touch .orkestrator/after"];
  const { root, installer } = await containerBranch(JSON.stringify({ setupContainer }));
  expect(await installer.make().ensure()).toContain("setup command 2 of 3 ended with exit code 4");
  expect(existsSync(path.join(root, ".orkestrator/after"))).toBe(false);
}, 30_000);

test("a container uses zsh for its steps", async () => {
  const { root, git, createdFrom } = await containerBranch('{"setupContainer":"npm ci"}');
  const argv: string[][] = [];
  const { make } = installerFor(root, git("rev-parse", "HEAD"), {
    createdFrom,
    steps: [],
    container: true,
  });
  const execute = async (args: string[]) => {
    argv.push(args);
    return { code: 0 };
  };
  expect(await make({ execute }).ensure()).toBeUndefined();
  expect(argv[0]!.slice(0, 2)).toEqual(["bash", "-c"]);
  expect(argv[0]![2]).toContain("/bin/zsh");
}, 30_000);

test("setup commands of a container that cannot be read are the reported cause", async () => {
  const { root, installer } = await containerBranch("{");
  expect(await installer.make().ensure()).toContain("orkestrator-ai.json could not be read");
  await rm(path.join(root, "orkestrator-ai.json"));
  expect(await installer.make().ensure()).toBeUndefined();
}, 30_000);

test("a submodule the install moves to the branch's commit stays there", async () => {
  const { root, git, createdFrom, install } = await pipelineBranch();
  const library = await fixture();
  const first = library.git("rev-parse", "HEAD");
  library.git("commit", "--allow-empty", "-m", "second");
  const allow = ["-c", "protocol.file.allow=always"];
  git("switch", "main");
  git(...allow, "submodule", "add", library.root, "library");
  await writeFile(path.join(root, PATCH), "patch 2\n");
  git("add", ".");
  git("commit", "-m", "another change");
  git("switch", "work");
  git("merge", "main", "-m", "take in the target");
  git(...allow, "submodule", "update", "--init");
  git("-C", "library", "checkout", first);
  expect(git("status", "--porcelain")).toContain("library");
  const steps = ["git -c protocol.file.allow=always submodule update --init"];
  await mkdir(path.join(root, ".orkestrator"), { recursive: true });
  const { make } = installerFor(root, git("rev-parse", "HEAD"), { ...install, createdFrom, steps });
  expect(await make().ensure()).toBeUndefined();
  expect(git("status", "--porcelain")).toBe("");
}, 30_000);

test.each([
  [1_000, "1 second"],
  [1_500, "1.5 seconds"],
  [60_000, "1 minute"],
  [90_000, "90 seconds"],
  [1_800_000, "30 minutes"],
])("a limit of %p ms reads %s", (ms, text) => {
  expect(describeDuration(ms)).toBe(text);
});

test.each([
  ["packages/web/package.json", true],
  ["pnpm-lock.yaml", true],
  ["yarn.lock", true],
  [".yarn/patches/left-npm-1.0.0.patch", true],
  ["uv.lock", true],
  ["requirements/dev.txt", true],
  ["requirements-test.txt", true],
  ["crates/core/Cargo.toml", true],
  ["go.sum", true],
  ["Gemfile.lock", true],
  ["src/App/App.csproj", true],
  ["src/patches/apply.ts", false],
  ["docs/fix.patch", false],
  ["src/package.json.ts", false],
  ["tsconfig.json", false],
  ["README.md", false],
])("%s concerns packages: %p", (file, expected) => {
  expect(isLockFile(file) || isPackageManifest(file)).toBe(expected);
});
