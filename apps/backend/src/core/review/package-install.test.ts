import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
  createPackageInstaller,
  INSTALLED_PACKAGES_FILE,
  isLockFile,
  isPackageManifest,
  PACKAGES_NOT_INSTALLED,
  type PackageInstallInput,
} from "./package-install.js";
import {
  cleanupReviewValidationFixtures,
  command,
  control,
  fixture,
  fixtures,
  observeUntil,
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

test("a failed install is the reported cause, and the change gets no Fix for it", async () => {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ "package.json": '{"name":"app","version":"2.0.0"}\n' });
  git("merge", "main", "-m", "take in the target");
  const failing = { ...install, steps: ["true", "echo broken >> bun.lock; echo why; exit 3"] };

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
    expect(limitation).toContain(
      "`echo broken >> bun.lock; echo why; exit 3` ended with exit code 3",
    );
    expect(limitation).toContain("changed package.json");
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
  expect(existsSync(path.join(root, ".git", INSTALLED_PACKAGES_FILE))).toBe(false);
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
  expect(run.results[0]!.limitation).toContain("`sleep 60` did not finish within");
}, 30_000);

test("files the user had open are kept, and a new lock file is not left behind", async () => {
  const { root, git, onTarget, install } = await pipelineBranch();
  await onTarget({ [PATCH]: "patch 2\n" });
  git("merge", "main", "-m", "take in the target");
  await writeFile(path.join(root, "app.ts"), "being edited\n");
  await writeFile(path.join(root, "yarn.lock"), "mine\n");
  const steps = [
    "echo {} > package-lock.json; echo x > needed.txt; git add needed.txt; rm bun.lock",
  ];
  await runTests(root, newRun(root, git), { ...install, steps });
  expect(
    git("status", "--porcelain")
      .split("\n")
      .map((line) => line.trim()),
  ).toEqual(["M app.ts", "?? yarn.lock"]);
  expect(await readFile(path.join(root, "app.ts"), "utf8")).toBe("being edited\n");
}, 30_000);

test("a container runs its own setup steps in the shell its setup uses", async () => {
  const { root, git, onTarget, createdFrom } = await pipelineBranch();
  await onTarget({
    "custom/a.patch": "2\n",
    "package.json": '{"patchedDependencies":{"a@1.0.0":"custom/a.patch"}}\n',
    "orkestrator-ai.json": JSON.stringify({ setupContainer: ["npm ci", "", "npm run build"] }),
  });
  git("merge", "main", "-m", "take in the target");
  const headRef = git("rev-parse", "HEAD");
  const argv: string[][] = [];
  const reasons: string[] = [];
  const installer = createPackageInstaller(
    createRequire(import.meta.url),
    {
      root,
      directory: path.join(root, ".orkestrator"),
      headRef,
      targetRef: "main",
      install: { createdFrom, steps: [], container: true },
      isLockFile,
      isPackageFile: (file) => isLockFile(file) || isPackageManifest(file),
      git: (args) => {
        try {
          return git(...args);
        } catch {
          return null;
        }
      },
      worktree: () => [],
      announce: (reason) => reasons.push(reason),
      execute: async (args) => {
        argv.push(args);
        return { code: 0 };
      },
    },
    { notInstalled: PACKAGES_NOT_INSTALLED, markerFile: INSTALLED_PACKAGES_FILE },
  );
  expect(await installer.ensure()).toBeUndefined();
  expect(argv).toHaveLength(1);
  expect(argv[0]!.slice(0, 2)).toEqual(["bash", "-c"]);
  expect(argv[0]![2]).toContain("/bin/zsh -lc");
  expect(argv[0]![2]).toContain("npm ci");
  expect(argv[0]![2]).toContain("npm run build");
  // A patch outside `patches/` counts because a manifest names it.
  expect(reasons).toEqual([
    "Installing packages, because commits this branch took in changed custom/a.patch, package.json",
  ]);
  expect(await installer.ensure()).toBeUndefined();
  expect(argv).toHaveLength(1);
}, 30_000);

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
