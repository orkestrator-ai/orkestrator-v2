/**
 * Runs the real `release-linux-remote.sh` as the builder does (`bash -s`, the
 * script on stdin), with a local bare repository as `origin` and as GitHub,
 * stub `mise` and `gh`, and stub packaging tools. Slow tier: real Git and a polling follow loop.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { UNMAPPED_PID } from "@orkestrator/protocol/testing/fake-pids";
import {
  DEFAULT_LINUX_BUILDER_CHECKOUT,
  notReadyReasons,
  parseBuilderState,
} from "../../../scripts/release-linux-builders";
import { REMOTE_SCRIPT_PATH } from "../../../scripts/release-linux-remote";
import { shellWord, waitForFileScript } from "../../helpers/fake-script-wait";

const VERSION = "9.9.9-beta";
const OTHER_VERSION = "9.9.10-beta";
const CHECKOUT = "~/project/apps/orkestrator-v2";
const SCRIPT = readFileSync(REMOTE_SCRIPT_PATH);
const STARTED = "started the Linux release build";

let dir: string;
let home: string;
let seed: string;
let checkout: string;
let gate: string;
const followers: Bun.Subprocess[] = [];

function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    ORKESTRATOR_RELEASE_POLL_SECONDS: "0.1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    ...extra,
  };
}

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: baseEnv(),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

function stub(name: string, body: string): void {
  const file = path.join(home, ".local/bin", name);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(file, 0o755);
}

/** Runs the script the way ssh delivers it: `bash -s -- <args>` with the script on stdin. */
function runScript(args: string[], extra: Record<string, string> = {}) {
  const result = Bun.spawnSync(["bash", "-s", "--", ...args], {
    cwd: home,
    env: baseEnv(extra),
    stdin: SCRIPT,
  });
  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
  };
}

/** Starts the script in the background, its output going to files the test can poll. */
function startScript(args: string[], extra: Record<string, string> = {}) {
  const name = `run-${followers.length}`;
  const stdout = path.join(dir, `${name}.out`);
  const stderr = path.join(dir, `${name}.err`);
  const child = Bun.spawn(["bash", "-s", "--", ...args], {
    cwd: home,
    env: baseEnv(extra),
    stdin: SCRIPT,
    stdout: Bun.file(stdout),
    stderr: Bun.file(stderr),
  });
  followers.push(child);
  const output = () =>
    (existsSync(stdout) ? readFileSync(stdout, "utf8") : "") +
    (existsSync(stderr) ? readFileSync(stderr, "utf8") : "");
  return { child, output };
}

async function waitFor(what: string, done: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function commit(message: string): string {
  writeFileSync(path.join(seed, "file.txt"), `${message}\n`);
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", message);
  git(seed, "push", "--quiet", "origin", "HEAD:main");
  return git(seed, "rev-parse", "HEAD");
}

/** The builder's state directory for a checkout, as the script names it. */
function stateDir(forCheckout: string = checkout): string {
  const key = realpathSync(forCheckout).replace(/[^A-Za-z0-9._-]/g, "_");
  return path.join(home, ".cache/orkestrator-release", key);
}

/** A file of the attempt `attach` would follow for `version` (`log`, `exit` or `pid`). */
function attemptFile(kind: "log" | "exit" | "pid", version: string = VERSION): string {
  const attempts = path.join(stateDir(), `release-desktop-${version}`);
  const attempt = readFileSync(path.join(attempts, "current"), "utf8").trim();
  return path.join(attempts, `${attempt}.${kind}`);
}

/** The claims on origin, each of which holds a version for one checkout. */
function claims(): string {
  return git(checkout, "ls-remote", "origin", "refs/orkestrator/*");
}

/** A second builder: another home, with its own checkout of the same origin. */
function otherBuilder(): Record<string, string> {
  const other = path.join(dir, "other-home");
  mkdirSync(path.join(other, "project/apps"), { recursive: true });
  symlinkSync(path.join(home, ".local"), path.join(other, ".local"));
  symlinkSync(path.join(home, ".gitconfig"), path.join(other, ".gitconfig"));
  git(
    dir,
    "clone",
    "--quiet",
    path.join(dir, "origin.git"),
    path.join(other, "project/apps/orkestrator-v2"),
  );
  return { HOME: other };
}

/** The current attempt's recorded result, or null before one is published. */
function recordedResult(): string | null {
  try {
    return readFileSync(attemptFile("exit"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

function lockExists(): boolean {
  try {
    lstatSync(path.join(stateDir(), "lock"));
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ork-release-linux-")));
  home = path.join(dir, "home");
  gate = path.join(dir, "gate");
  mkdirSync(path.join(home, ".local/bin"), { recursive: true });
  const origin = path.join(dir, "origin.git");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  seed = path.join(dir, "seed");
  git(dir, "clone", "--quiet", origin, seed);
  commit("first");
  checkout = path.join(home, "project/apps/orkestrator-v2");
  mkdirSync(path.dirname(checkout), { recursive: true });
  git(dir, "clone", "--quiet", origin, checkout);
  // gh as git's credential helper answers with a token unless told not to.
  stub(
    "gh",
    [
      'if [ "$1 $2" = "auth git-credential" ]; then',
      "  cat >/dev/null",
      '  [ -n "${FAKE_GH_NO_TOKEN:-}" ] || printf "username=x-access-token\\npassword=stub-secret-token\\n"',
      "fi",
      "exit 0",
    ].join("\n"),
  );
  // GitHub's address leads to the local origin, as a real clone would.
  writeFileSync(
    path.join(home, ".gitconfig"),
    `[url "${origin}"]\n\tinsteadOf = https://github.com/orkestrator-ai/orkestrator-v2.git\n`,
  );
  for (const name of ["unzip", "xz"]) stub(name, "exit 0");
  stub("shasum", '[ "$1" = --version ] || [ -z "${FAKE_BAD_CHECKSUM:-}" ]');
  stub("curl", 'while [ $# -gt 1 ]; do [ "$1" = -o ] && : >"$2"; shift; done');
  // Unpacking puts stub packaging tools where the real archives have them.
  // With FAKE_FPM_LACKS set, fpm fails as its Ruby does without that library.
  stub(
    "bsdtar",
    [
      '[ "$1" = --version ] && exit 0',
      'echo unpacked >>"$HOME/unpacked"',
      'while [ $# -gt 1 ]; do [ "$1" = -C ] && to="$2"; shift; done',
      'mkdir -p "$to/7zip/bin"',
      'tool() { printf "#!/usr/bin/env bash\\n%s\\n" "$2" >"$to/$1"; chmod +x "$to/$1"; }',
      "tool mksquashfs 'exit 0'",
      "tool 7zip/bin/7za 'exit 0'",
      `tool fpm '[ -z "\${FAKE_FPM_LACKS:-}" ] || { echo "ruby: error while loading shared libraries: $FAKE_FPM_LACKS: cannot open shared object file: No such file or directory" >&2; exit 127; }'`,
    ].join("\n"),
  );
  // The build: record what release-desktop would have been asked to do, and
  // with FAKE_BUILD_GATE set keep running until that file appears.
  stub(
    "mise",
    [
      '[ "$1" = --version ] && exit 0',
      'echo "build-called: $*"',
      'echo "built in $(pwd)"',
      'if [ -n "${FAKE_BUILD_GATE:-}" ]; then',
      waitForFileScript('"$FAKE_BUILD_GATE"'),
      "fi",
      'echo "final build line"',
      'exit "${FAKE_BUILD_EXIT:-0}"',
    ].join("\n"),
  );
});

afterEach(async () => {
  // Let any held build finish so no process outlives the test.
  writeFileSync(gate, "");
  await Promise.all(followers.splice(0).map((child) => child.exited));
  for (const owner of [home, path.join(dir, "other-home")]) {
    const state = path.join(owner, ".cache/orkestrator-release");
    if (!existsSync(state)) continue;
    for (const entry of Array.from(new Bun.Glob("*/*/*.pid").scanSync({ cwd: state }))) {
      const pid = Number(readFileSync(path.join(state, entry), "utf8").trim());
      if (pid > 0) await waitFor(`build ${pid} to exit`, () => !alive(pid), 10_000);
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("release-linux-remote.sh", () => {
  test("check reports a ready builder, GitHub rewritten to HTTPS with gh's credential", () => {
    const result = runScript(["check", CHECKOUT, "unused", VERSION]);
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain("ok: gh is signed in");
    expect(result.output).toContain("ok: git@github.com: URLs go over HTTPS");
    expect(result.output).toContain("ok: git gets GitHub credentials from gh");
    expect(result.output).toContain(`ok: checkout ${checkout}`);
    expect(result.output).toContain("ok: GitHub over HTTPS");
    expect(result.output).not.toContain("stub-secret-token");
  }, 20_000);

  test("check fails when gh hands git no credential", () => {
    const result = runScript(["check", CHECKOUT, "unused", VERSION], { FAKE_GH_NO_TOKEN: "1" });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("git gets no GitHub credentials");
  }, 20_000);

  test("check names a missing checkout", () => {
    const result = runScript(["check", "~/elsewhere", "unused", VERSION]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("gh repo clone orkestrator-ai/orkestrator-v2");
  }, 20_000);

  test("check fails without a library the pacman packaging needs, and names its package", () => {
    const lacking = { FAKE_FPM_LACKS: "libcrypt.so.1" };
    const checked = runScript(["check", CHECKOUT, "unused", VERSION], lacking);
    expect(checked.exitCode).toBe(1);
    expect(notReadyReasons(checked.output)).toEqual([
      "the pacman packaging (fpm's Ruby) needs libcrypt.so.1; install libxcrypt-compat (sudo pacman -S libxcrypt-compat)",
    ]);

    const built = runScript(["build", CHECKOUT, commit("second"), VERSION], lacking);
    expect(built.exitCode).toBe(3);
    expect(built.output).toContain("install libxcrypt-compat");
    expect(built.output).not.toContain("build-called");
    expect(lockExists()).toBe(false);

    const unknown = runScript(["check", CHECKOUT, "unused", VERSION], {
      FAKE_FPM_LACKS: "libodd.so.9",
    });
    expect(notReadyReasons(unknown.output).join()).toContain("pacman -F libodd.so.9");
  }, 30_000);

  test("check fails for a command that is there but does not start", () => {
    stub("unzip", "echo broken >&2; exit 127");
    const result = runScript(["check", CHECKOUT, "unused", VERSION]);
    expect(result.exitCode).toBe(1);
    expect(notReadyReasons(result.output)).toEqual([
      "unzip does not start (broken); reinstall unzip or what it needs",
    ]);
  }, 20_000);

  test("check reports the load and that no build is known", () => {
    const state = parseBuilderState(runScript(["check", CHECKOUT, "unused", VERSION]).output);
    expect(state).toMatchObject({ build: "none", attempt: "" });
    expect(state?.load).toBeGreaterThanOrEqual(0);
  }, 20_000);

  test("a builder without a checkout gets a clean one from build, not from check", () => {
    const own = path.join(home, "release-builds/orkestrator-v2");
    const checked = runScript(["check", DEFAULT_LINUX_BUILDER_CHECKOUT, "unused", VERSION]);
    expect(checked.exitCode, checked.output).toBe(0);
    expect(existsSync(path.dirname(own))).toBe(false);

    const head = commit("second");
    const built = runScript(["build", DEFAULT_LINUX_BUILDER_CHECKOUT, head, VERSION]);
    expect(built.exitCode, built.output).toBe(0);
    expect(built.output).toContain(`built in ${own}`);
    expect(git(own, "rev-parse", "HEAD")).toBe(head);
    // The checkout people work in was not touched.
    expect(git(checkout, "rev-parse", "HEAD")).not.toBe(head);

    const attached = runScript(["attach", DEFAULT_LINUX_BUILDER_CHECKOUT, head, VERSION]);
    expect(attached.exitCode, attached.output).toBe(0);
    expect(parseBuilderState(attached.output)?.build).toBe("succeeded");
  }, 30_000);

  test("a packaging tool without its pinned checksum is neither unpacked nor run", () => {
    const corrupted = { FAKE_BAD_CHECKSUM: "1" };
    // One in electron-builder's cache is not trusted either.
    const cached = path.join(home, ".cache/electron-builder/appimage@1.0.3");
    mkdirSync(cached, { recursive: true });
    writeFileSync(path.join(cached, "appimage-tools-runtime-20251108.tar.gz"), "corrupted");

    const checked = runScript(["check", CHECKOUT, "unused", VERSION], corrupted);
    expect(checked.exitCode).toBe(1);
    const reasons = notReadyReasons(checked.output);
    expect(reasons).toHaveLength(3);
    for (const reason of reasons) expect(reason).toContain("does not have its pinned checksum");

    const built = runScript(["build", CHECKOUT, commit("second"), VERSION], corrupted);
    expect(built.exitCode).toBe(3);
    expect(built.output).not.toContain("build-called");
    expect(existsSync(path.join(home, "unpacked"))).toBe(false);
  }, 30_000);

  test("cleanup leaves alone what this run did not make", () => {
    const mine = path.join(home, "mine");
    mkdirSync(mine);
    writeFileSync(path.join(mine, "notes.txt"), "mine\n");
    // Names the script uses, set by the environment it starts in.
    const inherited = { partial: mine, lock: path.join(mine, "notes.txt"), claim: "f".repeat(40) };
    for (const mode of ["check", "attach"]) {
      runScript([mode, CHECKOUT, "unused", VERSION], inherited);
      expect(readFileSync(path.join(mine, "notes.txt"), "utf8")).toBe("mine\n");
    }

    // A clone that fails beside what an earlier run with this PID left.
    const own = path.join(home, "release-builds");
    stub(
      "git",
      [
        'if [ "$1" = clone ]; then',
        `  left=${JSON.stringify(own)}/orkestrator-v2.partial.$PPID`,
        '  mkdir -p "$left"; echo mine >"$left/notes.txt"; exit 128',
        "fi",
        `exec ${JSON.stringify(Bun.which("git"))} "$@"`,
      ].join("\n"),
    );
    const built = runScript(["build", DEFAULT_LINUX_BUILDER_CHECKOUT, "unused", VERSION]);
    expect(built.exitCode).toBe(1);
    expect(built.output).toContain("could not clone");
    const left = readdirSync(own);
    expect(left).toHaveLength(1);
    expect(readFileSync(path.join(own, left[0]!, "notes.txt"), "utf8")).toBe("mine\n");
  }, 30_000);

  test("anything else at the releases' checkout path is left alone", () => {
    const own = path.join(home, "release-builds/orkestrator-v2");
    mkdirSync(own, { recursive: true });
    writeFileSync(path.join(own, "notes.txt"), "mine\n");
    const built = runScript(["build", DEFAULT_LINUX_BUILDER_CHECKOUT, commit("second"), VERSION]);
    expect(built.exitCode).toBe(3);
    expect(built.output).toContain("something else is there");
    expect(readFileSync(path.join(own, "notes.txt"), "utf8")).toBe("mine\n");
  }, 20_000);

  test("a subdirectory of a checkout is not a checkout", () => {
    mkdirSync(path.join(checkout, "sub"));
    const result = runScript(["check", `${CHECKOUT}/sub`, "unused", VERSION]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("no checkout at");
  }, 20_000);

  test("build checks out the commit, runs the release build and reports its exit", () => {
    const head = commit("second");
    const result = runScript(["build", CHECKOUT, head, VERSION, "--no-publish"]);
    expect(result.exitCode, result.output).toBe(0);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
    expect(result.output).toContain(
      "build-called: exec -- bun scripts/release-desktop.ts build --no-publish",
    );
    expect(result.output).toContain(`built in ${checkout}`);
    expect(result.output).toContain("release-desktop build exited with 0");
    expect(readFileSync(attemptFile("exit"), "utf8").trim()).toBe("0");
    expect(lockExists()).toBe(false);

    // attach replays the finished build and its result.
    const attached = runScript(["attach", CHECKOUT, head, VERSION]);
    expect(attached.exitCode).toBe(0);
    expect(attached.output).toContain("build-called:");
  }, 30_000);

  test("build passes a failed release build's exit code back", () => {
    const head = commit("second");
    const result = runScript(["build", CHECKOUT, head, VERSION], { FAKE_BUILD_EXIT: "3" });
    expect(result.exitCode, result.output).toBe(3);
    expect(result.output).toContain("build-called: exec -- bun scripts/release-desktop.ts build");
    expect(result.output).toContain("release-desktop build exited with 3");
  }, 30_000);

  test("build refuses a dirty checkout and a commit origin does not have", () => {
    writeFileSync(path.join(checkout, "stray.txt"), "dirty\n");
    const dirty = runScript(["build", CHECKOUT, git(seed, "rev-parse", "HEAD"), VERSION]);
    expect(dirty.exitCode).toBe(3);
    expect(dirty.output).toContain("uncommitted changes");
    // Somebody's work stays exactly as it was.
    expect(git(checkout, "status", "--porcelain")).toBe("?? stray.txt");
    rmSync(path.join(checkout, "stray.txt"));

    const missing = runScript(["build", CHECKOUT, "f".repeat(40), VERSION]);
    expect(missing.exitCode).toBe(1);
    expect(missing.output).toContain("is not on origin");
    expect(missing.output).not.toContain("build-called");
    expect(lockExists()).toBe(false);
  }, 30_000);

  test("a build refused before it started leaves no earlier result for attach to replay", () => {
    const head = commit("second");
    const first = runScript(["build", CHECKOUT, head, VERSION], { FAKE_BUILD_EXIT: "0" });
    expect(first.exitCode, first.output).toBe(0);

    writeFileSync(path.join(checkout, "stray.txt"), "dirty\n");
    const refused = runScript(["build", CHECKOUT, head, VERSION]);
    expect(refused.exitCode).toBe(3);
    expect(refused.output).toContain("uncommitted changes");

    const attached = runScript(["attach", CHECKOUT, head, VERSION]);
    expect(attached.exitCode).toBe(1);
    expect(attached.output).toContain("no build log");
    expect(attached.output).not.toContain("build-called");
    expect(attached.output).not.toContain("exited with 0");
  }, 30_000);

  test("attach without a build says so", () => {
    const result = runScript(["attach", CHECKOUT, "unused", VERSION]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("no build log");
  }, 20_000);

  test("a linked Git worktree is a valid checkout for check and build", () => {
    const head = commit("second");
    const worktree = path.join(home, "project/worktree");
    git(checkout, "worktree", "add", "--quiet", "--detach", worktree);
    expect(lstatSync(path.join(worktree, ".git")).isFile()).toBe(true);

    const checked = runScript(["check", "~/project/worktree", "unused", VERSION]);
    expect(checked.exitCode, checked.output).toBe(0);
    expect(checked.output).toContain(`ok: checkout ${worktree}`);

    const built = runScript(["build", "~/project/worktree", head, VERSION, "--no-publish"]);
    expect(built.exitCode, built.output).toBe(0);
    expect(built.output).toContain(`built in ${worktree}`);
    expect(git(worktree, "rev-parse", "HEAD")).toBe(head);
  }, 30_000);

  test("a second build cannot touch the checkout while one is running", async () => {
    const first = commit("second");
    const running = startScript(["build", CHECKOUT, first, VERSION], { FAKE_BUILD_GATE: gate });
    await waitFor("the first build to start", () => running.output().includes("build-called"));
    const log = attemptFile("log");

    // The same version again.
    const same = runScript(["build", CHECKOUT, first, VERSION]);
    expect(same.exitCode).toBe(4);
    expect(same.output).toContain("another release build holds");
    expect(same.output).not.toContain(STARTED);

    // Another version at another commit.
    const second = commit("third");
    const other = runScript(["build", CHECKOUT, second, OTHER_VERSION]);
    expect(other.exitCode).toBe(4);
    expect(other.output).toContain("another release build holds");
    expect(existsSync(path.join(stateDir(), `release-desktop-${OTHER_VERSION}`))).toBe(false);

    // Asked meanwhile, the machine says which version it is building.
    const busy = runScript(["check", CHECKOUT, first, VERSION]);
    expect(busy.exitCode, busy.output).toBe(0);
    expect(parseBuilderState(busy.output)?.build).toBe("running");
    const taken = runScript(["check", CHECKOUT, second, OTHER_VERSION]);
    expect(taken.exitCode).toBe(1);
    expect(parseBuilderState(taken.output)?.build).toBe("busy");
    expect(notReadyReasons(taken.output).join()).toContain("another release build holds");

    // Neither moved the checkout or touched the running build's record.
    expect(git(checkout, "rev-parse", "HEAD")).toBe(first);
    expect(readFileSync(log, "utf8")).toContain("build-called");
    expect(existsSync(attemptFile("exit"))).toBe(false);

    writeFileSync(gate, "");
    expect(await running.child.exited).toBe(0);
    expect(running.output()).toContain("release-desktop build exited with 0");
    expect(lockExists()).toBe(false);

    // With the first build done, the other version builds.
    const after = runScript(["build", CHECKOUT, second, OTHER_VERSION]);
    expect(after.exitCode, after.output).toBe(0);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(second);
  }, 60_000);

  test("another builder does not build a version while one does, even started at once", async () => {
    const other = otherBuilder();
    const head = commit("second");
    const gated = { FAKE_BUILD_GATE: gate };
    const starts = [
      startScript(["build", CHECKOUT, head, VERSION], gated),
      startScript(["build", CHECKOUT, head, VERSION], { ...gated, ...other }),
    ];
    await waitFor("one start to be refused", () =>
      starts.some((start) => start.child.exitCode !== null),
    );
    const refused = starts.find((start) => start.child.exitCode !== null)!;
    const running = starts.find((start) => start !== refused)!;
    expect(refused.child.exitCode, refused.output()).toBe(5);
    expect(refused.output()).toContain(
      `another machine or account claimed ${VERSION}: Linux release build since`,
    );
    expect(refused.output()).not.toContain(STARTED);
    await waitFor("the other build to start", () => running.output().includes("build-called"));
    const [claim, ref] = claims().split(/\s+/);
    expect(ref).toBe(`refs/orkestrator/linux-release/${VERSION}`);
    // Origin is public: the claim must not say which machine, account or path it is.
    git(checkout, "fetch", "--quiet", "origin", ref!);
    expect(git(checkout, "log", "-1", "--format=%an %ae %cn %ce %B", claim!)).toMatch(
      /^release release@localhost release release@localhost Linux release build since [\dTZ:-]+ \(\d+\)$/,
    );
    expect(refused.output()).toContain(claim!);

    // The claim outlasts the connection that started the build.
    running.child.kill("SIGHUP");
    expect(await running.child.exited).toBe(129);
    const refusedHome = refused === starts[1] ? other : {};
    const again = runScript(["build", CHECKOUT, head, VERSION], refusedHome);
    expect(again.exitCode, again.output).toBe(5);
    // A rehearsal uploads nothing, so it may run beside the build.
    const rehearsal = runScript(["build", CHECKOUT, head, VERSION, "--no-publish"], refusedHome);
    expect(rehearsal.exitCode, rehearsal.output).toBe(0);

    writeFileSync(gate, "");
    await waitFor("the build to give up its claim", () => claims() === "");
    const after = runScript(["build", CHECKOUT, head, VERSION], refusedHome);
    expect(after.exitCode, after.output).toBe(0);
    expect(claims()).toBe("");
  }, 60_000);

  test("two builders that claim in the same second with the same $RANDOM do not both build", async () => {
    const other = otherBuilder();
    const head = commit("second");
    // Everything a claim is made from is the same for both: the second, and
    // $RANDOM, which bash can seed alike in two scripts started together.
    const sameNumbers = path.join(dir, "same-numbers.sh");
    writeFileSync(sameNumbers, "unset RANDOM\nRANDOM=7\n");
    stub("date", "echo 20270101T000000Z");
    // Neither makes its claim before both have seen that there is none.
    const both = [home, other.HOME!].map((owner) => path.join(owner, "claiming"));
    stub(
      "git",
      [
        'if [ "$1" = commit-tree ]; then',
        '  : >"$HOME/claiming"',
        ...both.map((file) => waitForFileScript(shellWord(file))),
        "fi",
        `exec ${shellWord(Bun.which("git")!)} "$@"`,
      ].join("\n"),
    );
    const same = {
      BASH_ENV: sameNumbers,
      GIT_AUTHOR_DATE: "2027-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2027-01-01T00:00:00Z",
      FAKE_BUILD_GATE: gate,
    };
    const starts = [same, { ...same, ...other }].map((env) =>
      startScript(["build", CHECKOUT, head, VERSION], env),
    );
    const settled = (start: (typeof starts)[number]) =>
      start.child.exitCode !== null || start.output().includes(STARTED);
    await waitFor("both starts to build or be refused", () => starts.every(settled));
    const building = starts.filter((start) => start.output().includes(STARTED));
    expect(building.length, starts.map((start) => start.output()).join("\n")).toBe(1);
    const refused = starts.find((start) => start !== building[0])!;
    expect(refused.child.exitCode, refused.output()).toBe(5);
    expect(refused.output()).toContain(`another machine or account claimed ${VERSION}`);
  }, 60_000);

  test("a claim left by a build that died is taken up by its own checkout only", async () => {
    const other = otherBuilder();
    const head = commit("second");
    const running = startScript(["build", CHECKOUT, head, VERSION], { FAKE_BUILD_GATE: gate });
    await waitFor("the build to start", () => running.output().includes("build-called"));
    process.kill(Number(readFileSync(attemptFile("pid"), "utf8").trim()), "SIGKILL");
    expect(await running.child.exited).toBe(1);
    expect(claims()).not.toBe("");

    const elsewhere = runScript(["build", CHECKOUT, head, VERSION], other);
    expect(elsewhere.exitCode, elsewhere.output).toBe(5);
    expect(elsewhere.output).toContain("git push origin :refs/orkestrator/linux-release/");
    const retried = runScript(["build", CHECKOUT, head, VERSION]);
    expect(retried.exitCode, retried.output).toBe(0);
    expect(claims()).toBe("");
  }, 60_000);

  test("a lock left by a build that died is taken over", () => {
    const head = commit("second");
    mkdirSync(stateDir(), { recursive: true });
    symlinkSync(`pid:${UNMAPPED_PID}`, path.join(stateDir(), "lock"));
    const result = runScript(["build", CHECKOUT, head, VERSION]);
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain(`removed a stale lock left by pid ${UNMAPPED_PID}`);
    expect(lockExists()).toBe(false);
  }, 30_000);

  test("the build survives a dropped connection and attach returns its result", async () => {
    const head = commit("second");
    const follower = startScript(["build", CHECKOUT, head, VERSION], { FAKE_BUILD_GATE: gate });
    await waitFor("the build to start", () => follower.output().includes("build-called"));
    const pid = Number(readFileSync(attemptFile("pid"), "utf8").trim());

    // ssh hanging up on the session.
    follower.child.kill("SIGHUP");
    expect(await follower.child.exited).toBe(129);
    expect(alive(pid)).toBe(true);
    expect(existsSync(attemptFile("exit"))).toBe(false);
    expect(lockExists()).toBe(true);

    const attached = startScript(["attach", CHECKOUT, head, VERSION]);
    await waitFor("attach to follow", () => attached.output().includes("build-called"));
    writeFileSync(gate, "");
    expect(await attached.child.exited).toBe(0);
    // The last line was written after attach started and before the exit file.
    expect(attached.output().match(/final build line/g)).toHaveLength(1);
    expect(attached.output().match(/build-called:/g)).toHaveLength(1);
    expect(attached.output()).toContain("release-desktop build exited with 0");
    expect(lockExists()).toBe(false);
  }, 60_000);

  test("a follower resumed after a same-version retry reports its own attempt", async () => {
    const head = commit("second");
    const first = startScript(["build", CHECKOUT, head, VERSION], {
      FAKE_BUILD_GATE: gate,
      FAKE_BUILD_EXIT: "3",
    });
    await waitFor("the first build to start", () => first.output().includes("build-called"));
    const attached = startScript(["attach", CHECKOUT, head, VERSION]);
    await waitFor("attach to follow", () => attached.output().includes("build-called"));
    // The follower stalls with the first attempt's log open.
    attached.child.kill("SIGSTOP");
    try {
      writeFileSync(gate, "");
      expect(await first.child.exited).toBe(3);
      const retry = runScript(["build", CHECKOUT, head, VERSION]);
      expect(retry.exitCode, retry.output).toBe(0);
    } finally {
      attached.child.kill("SIGCONT");
    }
    // The follower pairs the first attempt's log with the first attempt's result.
    expect(await attached.child.exited).toBe(3);
    expect(attached.output()).toContain("release-desktop build exited with 3");
    expect(attached.output().match(/build-called:/g)).toHaveLength(1);
    expect(attached.output().match(/final build line/g)).toHaveLength(1);
    // A fresh attach follows the retry.
    const latest = runScript(["attach", CHECKOUT, head, VERSION]);
    expect(latest.exitCode, latest.output).toBe(0);
    expect(latest.output).toContain("release-desktop build exited with 0");
  }, 60_000);

  // Holds the build's removal of the checkout lock (the last thing it does,
  // after recording its result) until `gate` appears or the build dies. While
  // it is held, every read of the lock (the follower's poll) is logged, so a
  // test can await polls rather than sleep through them.
  function gateLockRemoval(): { lockPolls: () => number } {
    const held = `${gate}.held`;
    const pollLog = path.join(dir, "lock-polls");
    stub(
      "rm",
      [
        'if [ -n "${FAKE_UNLOCK_GATE:-}" ]; then',
        '  for arg in "$@"; do',
        '    case "$arg" in */lock)',
        '      if [ -n "${FAKE_UNLOCK_REACHED:-}" ]; then : > "$FAKE_UNLOCK_REACHED"; fi',
        '      : > "$FAKE_UNLOCK_GATE.held"',
        '      : > "$FAKE_UNLOCK_GATE.waiting.$PPID"',
        // A build killed meanwhile never gets to remove the lock; say so
        // rather than exiting silently, so the test can wait for it. Should the
        // test end first, both end with its folder or after three minutes.
        "      looks=0",
        '      while [ ! -e "$FAKE_UNLOCK_GATE" ]; do',
        '        if [ ! -f "$0" ] || [ "$looks" -ge 3600 ]; then exit 1; fi',
        "        looks=$((looks + 1))",
        '        if ! kill -0 "$PPID" 2>/dev/null; then',
        '          : > "$FAKE_UNLOCK_GATE.abandoned"',
        "          exit 1",
        "        fi",
        "        sleep 0.05",
        "      done ;;",
        "    esac",
        "  done",
        "fi",
        'exec /bin/rm "$@"',
      ].join("\n"),
    );
    // Resolved before the stub exists, so it is the system's readlink.
    const readlink = Bun.which("readlink");
    if (!readlink) throw new Error("readlink is needed to observe lock polls");
    stub(
      "readlink",
      [
        `if [ -e ${JSON.stringify(held)} ] && [ ! -e ${JSON.stringify(gate)} ]; then`,
        `  echo poll >> ${JSON.stringify(pollLog)}`,
        "fi",
        `exec ${JSON.stringify(readlink)} "$@"`,
      ].join("\n"),
    );
    const lockPolls = () =>
      existsSync(pollLog) ? readFileSync(pollLog, "utf8").split("\n").length - 1 : 0;
    return { lockPolls };
  }

  test("build returns only once the finished build has released the checkout lock", async () => {
    const { lockPolls } = gateLockRemoval();
    const head = commit("second");
    const running = startScript(["build", CHECKOUT, head, VERSION], { FAKE_UNLOCK_GATE: gate });
    await waitFor("the result to be recorded", () => recordedResult() === "0");
    // Several polls pass with the result recorded and the lock still held.
    await waitFor("the follower to poll the held lock", () => lockPolls() >= 3);
    expect(running.child.exitCode).toBeNull();
    expect(lockExists()).toBe(true);

    writeFileSync(gate, "");
    expect(await running.child.exited).toBe(0);
    expect(lockExists()).toBe(false);
    // A build started straight away is not refused.
    const next = runScript(["build", CHECKOUT, head, VERSION]);
    expect(next.exitCode, next.output).toBe(0);
  }, 60_000);

  test("a build that dies before releasing the lock is reported, and its result kept", async () => {
    gateLockRemoval();
    const head = commit("second");
    const running = startScript(["build", CHECKOUT, head, VERSION], {
      FAKE_UNLOCK_GATE: gate,
      FAKE_BUILD_EXIT: "4",
    });
    await waitFor("the result to be recorded", () => recordedResult() === "4");
    const pid = Number(readFileSync(attemptFile("pid"), "utf8").trim());
    // Ensure rm started with the build as its parent before orphaning it.
    await waitFor("the build to reach rm", () => existsSync(`${gate}.waiting.${pid}`));
    process.kill(pid, "SIGKILL");
    expect(await running.child.exited).toBe(4);
    expect(running.output()).toContain(
      `the build process ${pid} exited without releasing the lock`,
    );
    expect(running.output()).toContain("release-desktop build exited with 4");
    // The follower can finish before rm notices the death. Opening the gate
    // then would let the orphan remove the lock ahead of the next build.
    await waitFor("rm to abandon the lock", () => existsSync(`${gate}.abandoned`));
    expect(lockExists()).toBe(true);
    const next = runScript(["build", CHECKOUT, head, VERSION]);
    expect(next.exitCode, next.output).toBe(0);
    expect(next.output).toContain(`removed a stale lock left by pid ${pid}`);
  }, 60_000);

  test("older attempts are pruned once ended, keeping the newest few", () => {
    const head = commit("second");
    for (let run = 0; run < 5; run += 1) {
      const built = runScript(["build", CHECKOUT, head, VERSION]);
      expect(built.exitCode, built.output).toBe(0);
    }
    const attempts = path.join(stateDir(), `release-desktop-${VERSION}`);
    const logs = Array.from(new Bun.Glob("*.log").scanSync({ cwd: attempts }));
    expect(logs.length).toBeLessThanOrEqual(3);
    expect(existsSync(attemptFile("log"))).toBe(true);
  }, 60_000);
});
