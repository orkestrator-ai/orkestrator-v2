import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ARCH_WORKFLOW,
  DEFAULT_NOTARY_KEYCHAIN_PROFILE,
  archWorkflowRunName,
  assertTaggedCheckout,
  builtArchPackage,
  ensureReleaseTag,
  npmWorkflowRunName,
  releaseChannel,
  runDesktopRelease,
  type ReleaseRuntime,
} from "../../../scripts/release-desktop";
import type { ArchPackageCheck } from "../../../scripts/arch-package-check";

const head = "a".repeat(40);
const other = "b".repeat(40);
const tag = "v2.19.9";
/** A complete draft for a release whose updater feeds are `<feed>-*.yml`. */
function assetsFor(feed: "latest" | "beta" | "alpha"): string[] {
  return [
    "app.dmg",
    "app.zip",
    `${feed}-mac.yml`,
    "app.AppImage",
    "app.pacman",
    `${feed}-linux.yml`,
    "toolchain-pins.json",
  ];
}
const assets = assetsFor("latest");

type FakeRelease = { id: number; draft: boolean; assets: string[] };

const isReleaseList = (command: string[]) => command[1] === "api" && command.includes("--paginate");

/** A release for another tag, so the repository never lists as empty. */
const UNRELATED_RELEASE = { id: 1, tag: "v2.0.0", draft: false, assets: [] };

/**
 * Every release the GitHub API lists, as `gh api --jq` prints it: `releases`
 * for `releaseTag`, the `published` releases of other tags, and one unrelated
 * release, because this repository always has some.
 */
function listing(
  releases: FakeRelease[],
  releaseTag: string = tag,
  published: Array<{ id: number; tag: string }> = [],
): string {
  return [
    ...releases.map((release) => ({ ...release, tag: releaseTag })),
    ...published.map((release) => ({ ...release, draft: false, assets: [] })),
    UNRELATED_RELEASE,
  ]
    .map((release) => JSON.stringify(release))
    .join("\n");
}

/** One run of the publish workflow, as `gh run list --json` prints it. */
type FakeNpmRun = {
  databaseId: number;
  displayTitle: string;
  status: string;
  conclusion: string | null;
  url: string;
};

const isNpmRunList = (command: string[]) => command[1] === "run" && command[2] === "list";
const isNpmDispatch = (command: string[]) => command[1] === "workflow" && command[2] === "run";

/** The uploaded Arch package, as GitHub lists it. */
const PACKAGE_SHA256 = "c".repeat(64);
const pacmanAsset = (name = "app.pacman", id = 700, sha256 = PACKAGE_SHA256) => ({
  id,
  name,
  digest: `sha256:${sha256}`,
});

/** The statuses a dispatched run passes through, one per wait, ending in success. */
const SUCCEEDING_RUN: Array<[string, string | null]> = [
  ["in_progress", null],
  ["completed", "success"],
];

function npmRun(
  releaseTag: string,
  id: number,
  status: string,
  conclusion: string | null = null,
): FakeNpmRun {
  return {
    databaseId: id,
    displayTitle: npmWorkflowRunName(releaseTag),
    status,
    conclusion,
    url: `https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/${id}`,
  };
}

function harness(
  overrides: Partial<ReleaseRuntime> = {},
  releases: FakeRelease[] = [{ id: 100, draft: true, assets: [...assets] }],
  /** Every public release, as the listing of published releases prints them. */
  published: Array<{ id: number; tag: string }> = [],
  /** Runs of the publish workflow that exist before the release is published. */
  npmRuns: FakeNpmRun[] = [],
  /** What a run dispatched by the release goes through, one step per wait. */
  dispatchedRun: Array<[string, string | null]> = SUCCEEDING_RUN,
  /**
   * The Arch package check on GitHub: the packages on the draft, the runs that
   * exist before the release is published (newest first), how a dispatched run
   * ends, and its log. By default a run for the package is in flight and has
   * passed by the next look, so tests about something else see no dispatch.
   */
  arch: {
    assets?: Array<{ id: number; name: string; digest: string | null }>;
    runs?: Array<{ sha256: string; conclusion: string | null }>;
    ends?: string;
    log?: string;
  } = {},
) {
  let nextId = Math.max(100, ...releases.map((release) => release.id)) + 1;
  const releaseTag = overrides.releaseTag?.() ?? tag;
  /** The index into `dispatchedRun` the newest dispatched run has reached; -1 before it exists. */
  let dispatchedStep = -1;
  let dispatched: FakeNpmRun | undefined;
  const archRun = (id: number, sha256: string, conclusion: string | null): FakeNpmRun => ({
    ...npmRun(releaseTag, id, conclusion ? "completed" : "in_progress", conclusion),
    displayTitle: archWorkflowRunName(releaseTag, sha256),
  });
  const archRuns = (arch.runs ?? [{ sha256: PACKAGE_SHA256, conclusion: null }]).map(
    ({ sha256, conclusion }, index) => archRun(500 - index, sha256, conclusion),
  );
  const run = mock((command: string[], _env?: NodeJS.ProcessEnv) => {
    if (command[0] === "gh" && isNpmDispatch(command) && command.includes(ARCH_WORKFLOW)) {
      const sha256 = command.at(-1)!.replace("sha256=", "");
      archRuns.unshift(archRun(600 + archRuns.length, sha256, arch.ends ?? "success"));
      return;
    }
    if (command[0] === "gh" && isNpmDispatch(command)) {
      dispatched = npmRun(releaseTag, 900 + npmRuns.length, "queued");
      npmRuns.unshift(dispatched);
      dispatchedStep = -1;
      return;
    }
    if (command[1] === "api" && command.includes("DELETE")) {
      const id = Number(command.at(-1)?.split("/").at(-1));
      releases.splice(
        releases.findIndex((release) => release.id === id),
        1,
      );
    }
  });
  const capture = mock((command: string[]) => {
    if (command[0] === "gh" && command[2] === "download") return "minimumSystemVersion: '22.0.0'\n";
    if (command[0] === "gh" && isReleaseList(command)) {
      return listing(releases, releaseTag, published);
    }
    if (command[0] === "gh" && isNpmRunList(command)) {
      if (!command.includes(ARCH_WORKFLOW)) return JSON.stringify(npmRuns);
      const listed = JSON.stringify(archRuns);
      for (const started of archRuns.filter((each) => each.status !== "completed")) {
        Object.assign(started, { status: "completed", conclusion: "success" });
      }
      return listed;
    }
    if (command[0] === "gh" && command.includes("--log-failed")) return arch.log ?? "";
    if (command[0] === "gh" && command[2]?.includes("/assets")) {
      return (arch.assets ?? [pacmanAsset()]).map((asset) => JSON.stringify(asset)).join("\n");
    }
    if (command[0] === "gh" && command.includes("POST")) {
      const id = nextId++;
      releases.push({ id, draft: true, assets: [] });
      return String(id);
    }
    if (command[1] === "status") return "";
    if (command[1] === "rev-parse") return head;
    // Origin has whichever tag is asked for, on HEAD.
    if (command[1] === "ls-remote") return `${head}\t${command[3]}`;
    throw new Error(`Unexpected command: ${command.join(" ")}`);
  });
  const runtime: ReleaseRuntime = {
    platform: "darwin",
    arch: "arm64",
    env: { GH_TOKEN: "test-only" },
    which: () => "/usr/bin/bsdtar",
    run,
    capture,
    releaseTag: () => tag,
    // The first package is a leftover that no build of this version writes.
    artifacts: () => [
      "app.dmg",
      "mac-arm64-unpacked",
      "app-x64.pacman",
      "orkestrator-v2-linux-aarch64.pacman",
      "orkestrator-v2-linux-x64.pacman",
    ],
    discardArtifact: mock((_name: string) => {}),
    checkArchPackage: mock((_name: string) => ({ status: "passed" as const })),
    checkReleasedArchPackage: mock((_released: unknown) => ({ status: "passed" as const })),
    prepareMacUpdateFeeds: () => ["release/latest-mac.yml"],
    writeToolchainPins: () => "release/toolchain-pins.json",
    npmHasVersion: () => false,
    alertApproval: mock((_link: unknown) => {}),
    // Waiting is what moves a dispatched run along.
    sleep: mock((_ms: number) => {
      if (!dispatched || dispatchedStep >= dispatchedRun.length - 1) return;
      const [status, conclusion] = dispatchedRun[++dispatchedStep]!;
      dispatched.status = status;
      dispatched.conclusion = conclusion;
    }),
    ...overrides,
  };
  return { runtime, run, capture, releases, npmRuns };
}

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gitFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desktop-release-git-"));
  directories.push(dir);
  const capture = (command: string[]) => {
    const result = Bun.spawnSync(command, {
      cwd: dir,
      env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  capture(["git", "init", "--initial-branch=release"]);
  capture(["git", "config", "user.name", "Release Test"]);
  capture(["git", "config", "user.email", "release@example.invalid"]);
  capture(["git", "init", "--bare", path.join(dir, "origin.git")]);
  capture(["git", "remote", "add", "origin", path.join(dir, "origin.git")]);
  writeFileSync(path.join(dir, ".gitignore"), "origin.git/\n");
  capture(["git", "add", ".gitignore"]);
  capture(["git", "commit", "-m", "fixture"]);
  return { dir, capture, run: (command: string[]) => void capture(command) };
}

describe("release checkout guards", () => {
  test.each(["lightweight", "annotated"])("accepts a matching %s tag on a real remote", (kind) => {
    const { capture } = gitFixture();
    capture(
      kind === "annotated" ? ["git", "tag", "-a", tag, "-m", "release"] : ["git", "tag", tag],
    );
    capture(["git", "push", "origin", tag]);
    expect(() => assertTaggedCheckout(tag, capture)).not.toThrow();
  });

  test.each(["lightweight", "annotated"])(
    "rejects a mismatching remote %s tag despite a matching local tag",
    (kind) => {
      const { capture } = gitFixture();
      capture(
        kind === "annotated" ? ["git", "tag", "-a", tag, "-m", "release"] : ["git", "tag", tag],
      );
      capture(["git", "push", "origin", tag]);
      capture(["git", "commit", "--allow-empty", "-m", "later"]);
      capture(["git", "tag", "-f", tag]);
      expect(() => assertTaggedCheckout(tag, capture)).toThrow("on origin does not point at HEAD");
    },
  );

  test("rejects missing local and remote tags, a dirty checkout, and a local tag on another commit", () => {
    const { dir, capture } = gitFixture();
    expect(() => assertTaggedCheckout(tag, capture)).toThrow("does not exist locally");
    capture(["git", "tag", tag]);
    expect(() => assertTaggedCheckout(tag, capture)).toThrow("is not on origin");
    writeFileSync(path.join(dir, "dirty"), "fixture");
    expect(() => assertTaggedCheckout(tag, capture)).toThrow("uncommitted changes");
    rmSync(path.join(dir, "dirty"));
    capture(["git", "commit", "--allow-empty", "-m", "later"]);
    expect(() => assertTaggedCheckout(tag, capture)).toThrow("does not point at HEAD");
  });

  test("uses exact ref names and gives peeled annotated commits precedence over direct SHA", () => {
    const { capture } = harness();
    capture.mockImplementation((command) =>
      command[1] === "status"
        ? ""
        : command[1] === "ls-remote"
          ? `${head}\trefs/tags/${tag}\n${other}\trefs/tags/${tag}^{}`
          : head,
    );
    expect(() => assertTaggedCheckout(tag, capture)).toThrow("on origin does not point at HEAD");
    capture.mockImplementation((command) =>
      command[1] === "status"
        ? ""
        : command[1] === "ls-remote"
          ? `${head}\trefs/tags/${tag}-other`
          : head,
    );
    expect(() => assertTaggedCheckout(tag, capture)).toThrow("is not on origin");
  });
});

describe("release tagging", () => {
  test("the first machine tags the merged commit and pushes the tag; the second reuses it", () => {
    const first = gitFixture();
    first.capture(["git", "push", "origin", "HEAD:main"]);
    ensureReleaseTag(tag, first.capture, first.run);
    const head = first.capture(["git", "rev-parse", "HEAD"]);
    expect(first.capture(["git", "ls-remote", "origin", `refs/tags/${tag}`])).toStartWith(head);
    expect(() => assertTaggedCheckout(tag, first.capture)).not.toThrow();

    // The other machine: the same origin and commit, without the local tag.
    const second = gitFixture();
    second.capture(["git", "remote", "set-url", "origin", path.join(first.dir, "origin.git")]);
    second.capture(["git", "fetch", "--quiet", "origin", "main"]);
    second.capture(["git", "reset", "--hard", "FETCH_HEAD"]);
    expect(() => ensureReleaseTag(tag, second.capture, second.run)).not.toThrow();
  });

  test.each(["lightweight", "annotated"])(
    "a second machine builds and publishes with only a remote %s tag",
    (kind) => {
      const git = gitFixture();
      git.capture(
        kind === "annotated"
          ? ["git", "tag", "-a", tag, "-m", "annotated release"]
          : ["git", "tag", tag],
      );
      git.capture(["git", "push", "origin", tag]);
      const object = git.capture(["git", "rev-parse", `refs/tags/${tag}`]);
      git.capture(["git", "tag", "-d", tag]);
      const { runtime, run, capture } = harness();
      const original = capture.getMockImplementation()!;
      runtime.capture = (command) =>
        command[0] === "git" ? git.capture(command) : original(command);
      const running = run.getMockImplementation()!;
      run.mockImplementation((command, env) => {
        if (command[0] === "git") git.run(command);
        else running(command, env);
      });
      runDesktopRelease(["build"], runtime);
      expect(git.capture(["git", "rev-parse", `refs/tags/${tag}`])).toBe(object);
      runDesktopRelease(["publish", "--npm-local"], runtime);
      expect(run).toHaveBeenCalledWith(["mise", "run", "publish:cli"]);
    },
  );

  test("refuses to tag a commit that is not on origin/main", () => {
    const { capture, run } = gitFixture();
    capture(["git", "push", "origin", "HEAD:main"]);
    capture(["git", "commit", "--allow-empty", "-m", "unmerged"]);
    expect(() => ensureReleaseTag(tag, capture, run)).toThrow("is not on origin/main");
    expect(capture(["git", "tag", "--list", tag])).toBe("");
  });

  test("refuses when the tag already names another commit, locally or on origin", () => {
    const { capture, run } = gitFixture();
    capture(["git", "push", "origin", "HEAD:main"]);
    ensureReleaseTag(tag, capture, run);
    capture(["git", "commit", "--allow-empty", "-m", "later"]);
    capture(["git", "push", "origin", "HEAD:main"]);
    expect(() => ensureReleaseTag(tag, capture, run)).toThrow("already exists locally");
    capture(["git", "tag", "-d", tag]);
    expect(() => ensureReleaseTag(tag, capture, run)).toThrow("on origin is on");
  });

  test("a build pushes a missing tag before it touches GitHub releases or packages", () => {
    const { runtime, run, capture } = harness({}, []);
    const original = capture.getMockImplementation()!;
    capture.mockImplementation((command) => {
      if (command[1] === "ls-remote" || command[1] === "fetch" || command[1] === "merge-base") {
        return "";
      }
      if (command.includes("--verify")) throw new Error("no such tag");
      return original(command);
    });
    runDesktopRelease(["build"], runtime);
    expect(run.mock.calls.slice(0, 3).map(([command]) => command.join(" "))).toEqual([
      `git tag ${tag}`,
      `git push origin refs/tags/${tag}`,
      "bun install --frozen-lockfile",
    ]);
    const tagged = capture.mock.calls.findIndex(([command]) => command[1] === "merge-base");
    const drafted = capture.mock.calls.findIndex(([command]) => command.includes("POST"));
    expect(tagged).toBeGreaterThan(-1);
    expect(drafted).toBeGreaterThan(tagged);
  });

  test("refuses a dirty checkout before tagging", () => {
    const { dir, capture, run } = gitFixture();
    writeFileSync(path.join(dir, "dirty"), "fixture");
    expect(() => ensureReleaseTag(tag, capture, run)).toThrow("uncommitted changes");
  });
});

describe("release channels", () => {
  test.each([
    ["v2.23.0", "stable"],
    ["v2.23.0-beta", "beta"],
    ["v2.23.0-beta.2", "beta"],
    ["v2.24.0-alpha", "unstable"],
  ] as const)("%s ships to %s", (releaseTag, channel) => {
    expect(releaseChannel(releaseTag)).toBe(channel);
  });

  test.each<[string[]]>([[["build"]], [["build", "--no-publish"]], [["publish"]]])(
    "%j refuses a suffix no channel ships before any side effect",
    (args) => {
      const { runtime, run, capture } = harness({ releaseTag: () => "v2.23.0-rc.1" });
      expect(() => runDesktopRelease(args, runtime)).toThrow("no update channel ships");
      expect(run).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["v2.23.0-beta", "beta"],
    ["v2.24.0-alpha.1", "alpha"],
  ] as const)("publishes %s once its %s feeds are uploaded", (releaseTag, feed) => {
    const { runtime, run } = harness({ releaseTag: () => releaseTag }, [
      { id: 100, draft: true, assets: assetsFor(feed) },
    ]);
    runDesktopRelease(["publish"], runtime);
    expect(run).toHaveBeenLastCalledWith([
      "gh",
      "release",
      "edit",
      releaseTag,
      "--repo",
      "orkestrator-ai/orkestrator-v2",
      "--draft=false",
      "--prerelease=true",
      "--latest=false",
    ]);
  });

  test("publishing an alpha turns every older published alpha back into a draft", () => {
    const { runtime, run } = harness(
      { releaseTag: () => "v2.24.0-alpha.3" },
      [{ id: 100, draft: true, assets: assetsFor("alpha") }],
      [
        { id: 90, tag: "v2.24.0-alpha.2" },
        { id: 80, tag: "v2.24.0-alpha" },
        { id: 70, tag: "v2.23.0-beta" },
        { id: 60, tag: "v2.22.0" },
        // A newer alpha line is left alone.
        { id: 95, tag: "v2.25.0-alpha" },
      ],
    );
    runDesktopRelease(["publish", "--skip-npm"], runtime);
    const commands = run.mock.calls.map(([command]) => command);
    expect(commands[0]?.[2]).toBe("edit");
    expect(commands.slice(1)).toEqual(
      [90, 80].map((id) => [
        "gh",
        "api",
        "--method",
        "PATCH",
        `repos/orkestrator-ai/orkestrator-v2/releases/${id}`,
        "-F",
        "draft=true",
        "--silent",
      ]),
    );
  });

  test.each(["v2.23.0", "v2.23.0-beta"])("publishing %s hides no alpha", (releaseTag) => {
    const { runtime, run, capture } = harness(
      { releaseTag: () => releaseTag },
      [
        {
          id: 100,
          draft: true,
          assets: assetsFor(releaseTag.includes("beta") ? "beta" : "latest"),
        },
      ],
      [{ id: 90, tag: "v2.22.0-alpha" }],
    );
    runDesktopRelease(["publish", "--skip-npm"], runtime);
    expect(run.mock.calls.map(([command]) => command[2])).toEqual(["edit"]);
    // Only the checks that the draft is complete, and still the one checked, list releases.
    expect(capture.mock.calls.filter(([command]) => isReleaseList(command))).toHaveLength(2);
  });

  test("an alpha that cannot be hidden only warns: the new alpha is already public", () => {
    const { runtime, run } = harness(
      { releaseTag: () => "v2.24.0-alpha.2" },
      [{ id: 100, draft: true, assets: assetsFor("alpha") }],
      [{ id: 90, tag: "v2.24.0-alpha" }],
    );
    run.mockImplementation((command) => {
      if (command.includes("PATCH")) throw new Error("HTTP 403");
    });
    expect(() => runDesktopRelease(["publish", "--skip-npm"], runtime)).not.toThrow();
  });

  test("refuses a beta whose drafts carry only the stable feeds", () => {
    const { runtime, run } = harness({ releaseTag: () => "v2.23.0-beta" });
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow(
      "is missing beta-mac.yml, beta-linux.yml or beta-linux-arm64.yml",
    );
    expect(run).not.toHaveBeenCalled();
  });

  test("a prerelease is published to npm too", () => {
    const { runtime, run } = harness({ releaseTag: () => "v2.20.0-beta.1" }, [
      { id: 100, draft: true, assets: assetsFor("beta") },
    ]);
    runDesktopRelease(["publish"], runtime);
    expect(publishSteps(run)).toEqual(["dispatch npm workflow", "edit"]);
  });
});

describe("desktop release commands", () => {
  test.each(["version: 2.19.15\n", "minimumSystemVersion: '21.0.0'\n"])(
    "refuses to publish an uploaded macOS feed without the required floor: %s",
    (feed) => {
      const { runtime, run, capture } = harness();
      const original = capture.getMockImplementation()!;
      capture.mockImplementation((command) =>
        command[2] === "download" ? feed : original(command),
      );
      expect(() => runDesktopRelease(["publish"], runtime)).toThrow("Darwin 22");
      expect(run).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["darwin", "arm64", "--mac", "electron-builder.release.config.ts"],
    ["linux", "x64", "--linux", "electron-builder.release.linux.config.ts"],
    ["linux", "arm64", "--linux", "electron-builder.release.linux.config.ts"],
  ] as const)(
    "builds %s %s with explicit publication and the correct config",
    (platform, arch, flag, config) => {
      const { runtime, run, capture } = harness({ platform, arch });
      runDesktopRelease(["build"], runtime);
      expect(capture).toHaveBeenCalledWith([
        "git",
        "ls-remote",
        "origin",
        `refs/tags/${tag}`,
        `refs/tags/${tag}^{}`,
      ]);
      expect(run.mock.calls.map(([command]) => command)).toEqual([
        ["bun", "install", "--frozen-lockfile"],
        ["mise", "run", "download:bun"],
        ["mise", "run", "build:all"],
        ["bunx", "electron-builder", flag, `--${arch}`, "--config", config, "--publish", "always"],
        ...(platform === "darwin"
          ? [
              [
                "gh",
                "release",
                "upload",
                tag,
                "--repo",
                "orkestrator-ai/orkestrator-v2",
                "--clobber",
                "release/latest-mac.yml",
              ],
            ]
          : []),
        [
          "gh",
          "release",
          "upload",
          tag,
          "--repo",
          "orkestrator-ai/orkestrator-v2",
          "--clobber",
          "release/toolchain-pins.json",
        ],
      ]);
      expect(run.mock.calls[2]?.[1]).toMatchObject({
        GH_TOKEN: "test-only",
        NODE_OPTIONS: "--max-old-space-size=4096",
      });
    },
  );

  test("no-publish never checks git or GitHub and disables publishing even with a token present", () => {
    const { runtime, run, capture } = harness();
    runDesktopRelease(["build", "--no-publish"], runtime);
    expect(capture).not.toHaveBeenCalled();
    expect(run.mock.calls[3]?.[0].slice(-2)).toEqual(["--publish", "never"]);
  });

  test("macOS packaging defaults to the release keychain profile for notarization", () => {
    const { runtime, run } = harness();
    runDesktopRelease(["build", "--no-publish"], runtime);
    expect(run.mock.calls[3]?.[1]).toMatchObject({
      APPLE_KEYCHAIN_PROFILE: DEFAULT_NOTARY_KEYCHAIN_PROFILE,
    });
  });

  test.each([
    [{ APPLE_KEYCHAIN_PROFILE: "other-profile" }],
    [{ APPLE_API_KEY: "key.p8", APPLE_API_KEY_ID: "id", APPLE_API_ISSUER: "issuer" }],
  ])("explicit notarization credentials are left untouched: %o", (credentials) => {
    const { runtime, run } = harness({ env: { GH_TOKEN: "test-only", ...credentials } });
    runDesktopRelease(["build", "--no-publish"], runtime);
    const env = run.mock.calls[3]?.[1];
    expect(env).toMatchObject(credentials);
    if (!("APPLE_KEYCHAIN_PROFILE" in credentials)) {
      expect(env?.APPLE_KEYCHAIN_PROFILE).toBeUndefined();
    }
  });

  test("Linux packaging gets no Apple keychain profile", () => {
    const { runtime, run } = harness({ platform: "linux", arch: "x64" });
    runDesktopRelease(["build", "--no-publish"], runtime);
    expect(run.mock.calls[3]?.[1]?.APPLE_KEYCHAIN_PROFILE).toBeUndefined();
  });

  test.each([
    ["darwin", "x64", "Apple Silicon"],
    ["linux", "ia32", "unsupported Linux architecture"],
    ["win32", "x64", "unsupported platform"],
  ] as const)("refuses unsupported %s %s before side effects", (platform, arch, message) => {
    const { runtime, run, capture } = harness({ platform, arch });
    expect(() => runDesktopRelease(["build"], runtime)).toThrow(message);
    expect(run).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  test("refuses Linux packaging without bsdtar", () => {
    const { runtime, run } = harness({ platform: "linux", which: () => null });
    expect(() => runDesktopRelease(["build", "--no-publish"], runtime)).toThrow(
      "bsdtar is required",
    );
    expect(run).not.toHaveBeenCalled();
  });

  test("refuses publication before building when remote commit differs", () => {
    const { runtime, run, capture } = harness();
    capture.mockImplementation((command) =>
      command[1] === "status"
        ? ""
        : command[1] === "ls-remote"
          ? `${other}\trefs/tags/${tag}`
          : head,
    );
    expect(() => runDesktopRelease(["build"], runtime)).toThrow("on origin is on");
    expect(run).not.toHaveBeenCalled();
  });

  test.each(assets)("refuses to publish a draft missing required %s", (missing) => {
    const { runtime, run } = harness({}, [
      { id: 100, draft: true, assets: assets.filter((name) => name !== missing) },
    ]);
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow("is missing");
    expect(run).not.toHaveBeenCalled();
  });

  test.each([
    ["v2.19.9", false, "latest"],
    ["v2.20.0-beta.1", true, "beta"],
  ] as const)("derives prerelease/latest flags from %s", (releaseTag, prerelease, feed) => {
    const { runtime, run } = harness({ releaseTag: () => releaseTag }, [
      { id: 100, draft: true, assets: assetsFor(feed) },
    ]);
    runDesktopRelease(["publish"], runtime);
    expect(run).toHaveBeenCalledWith([
      "gh",
      "release",
      "edit",
      releaseTag,
      "--repo",
      "orkestrator-ai/orkestrator-v2",
      "--draft=false",
      `--prerelease=${prerelease}`,
      `--latest=${!prerelease}`,
    ]);
  });

  test("accepts the architecture-specific arm64 Linux updater feed", () => {
    const { runtime, run } = harness({}, [
      {
        id: 100,
        draft: true,
        assets: assets.map((name) =>
          name === "latest-linux.yml" ? "latest-linux-arm64.yml" : name,
        ),
      },
    ]);
    runDesktopRelease(["publish"], runtime);
    // The npm workflow dispatch, then the release edit.
    expect(run).toHaveBeenCalledTimes(2);
  });

  test("publishes the npm package before making the release public, once", () => {
    const { runtime, run } = harness();
    runDesktopRelease(["publish"], runtime);
    expect(publishSteps(run)).toEqual(["dispatch npm workflow", "edit"]);

    const local = harness();
    runDesktopRelease(["publish", "--npm-local"], local.runtime);
    expect(publishSteps(local.run)).toEqual(["mise run publish:cli", "edit"]);

    const already = harness({ npmHasVersion: () => true });
    runDesktopRelease(["publish"], already.runtime);
    expect(publishSteps(already.run)).toEqual(["edit"]);

    const skipped = harness();
    runDesktopRelease(["publish", "--skip-npm"], skipped.runtime);
    expect(publishSteps(skipped.run)).toEqual(["edit"]);
  });

  test("refuses an already-public release", () => {
    const { runtime, run } = harness({}, [{ id: 100, draft: false, assets: [] }]);
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow("already published");
    expect(run).not.toHaveBeenCalled();
  });

  test("refuses to publish when the tag's assets are split across two drafts", () => {
    // The v2.22.2 shape: each platform's files landed in a different draft.
    const { runtime, run } = harness({}, [
      {
        id: 100,
        draft: true,
        assets: ["app.dmg", "app.zip", "latest-mac.yml", "toolchain-pins.json"],
      },
      { id: 102, draft: true, assets: ["app.AppImage", "app.pacman", "latest-linux.yml"] },
    ]);
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow("has 2 releases");
    expect(run).not.toHaveBeenCalled();
  });

  test("refuses to publish a tag with no release", () => {
    const { runtime, run } = harness({}, []);
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow("does not exist");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("draft release ownership", () => {
  const buildRuns = (run: ReturnType<typeof harness>["run"]) =>
    run.mock.calls.map(([command]) => command.slice(0, 3).join(" "));

  test("the first build creates the one draft before electron-builder runs", () => {
    const { runtime, run, capture, releases } = harness({}, []);
    runDesktopRelease(["build"], runtime);
    const created = capture.mock.calls.findIndex(([command]) => command.includes("POST"));
    expect(capture.mock.calls[created]?.[0]).toEqual([
      "gh",
      "api",
      "--method",
      "POST",
      "repos/orkestrator-ai/orkestrator-v2/releases",
      "-f",
      `tag_name=${tag}`,
      "-f",
      "name=2.19.9",
      "-F",
      "draft=true",
      "--jq",
      ".id",
    ]);
    expect(releases).toEqual([{ id: 101, draft: true, assets: [] }]);
    expect(buildRuns(run)[0]).toBe("bun install --frozen-lockfile");
  });

  test("a listing that lags the create never deletes the new draft", () => {
    // v2.22.3: the list right after the create omitted the new draft.
    const { runtime, run, capture, releases } = harness({}, []);
    const original = capture.getMockImplementation()!;
    let listings = 0;
    capture.mockImplementation((command) =>
      isReleaseList(command) && ++listings === 2 ? listing([]) : original(command),
    );
    runDesktopRelease(["build"], runtime);
    expect(run.mock.calls.some(([command]) => command.includes("DELETE"))).toBe(false);
    expect(releases.map((release) => release.id)).toEqual([101]);
  });

  test("a lagging listing that shows only an older draft keeps ours and stops before packaging", () => {
    const { runtime, run, capture, releases } = harness({}, []);
    const original = capture.getMockImplementation()!;
    let listings = 0;
    capture.mockImplementation((command) => {
      const output = original(command);
      if (command.includes("POST")) releases.unshift({ id: 50, draft: true, assets: [] });
      // The second listing has the other machine's draft but not yet ours.
      if (isReleaseList(command) && ++listings === 2) return listing([releases[0]!]);
      return output;
    });
    expect(() => runDesktopRelease(["build"], runtime)).toThrow("has 2 releases");
    expect(run.mock.calls.some(([command]) => command.includes("DELETE"))).toBe(false);
    expect(run.mock.calls.some(([command]) => command[1] === "electron-builder")).toBe(false);
    expect(releases.map((release) => release.id)).toEqual([50, 101]);
  });

  test("a later build reuses the existing draft", () => {
    const { runtime, capture, releases } = harness({ platform: "linux", arch: "x64" }, [
      { id: 100, draft: true, assets: ["app.dmg"] },
    ]);
    runDesktopRelease(["build"], runtime);
    expect(capture.mock.calls.some(([command]) => command.includes("POST"))).toBe(false);
    expect(releases.map((release) => release.id)).toEqual([100]);
  });

  test("a build that loses a creation race deletes only its own empty draft", () => {
    const { runtime, run, capture, releases } = harness({}, []);
    const original = capture.getMockImplementation()!;
    capture.mockImplementation((command) => {
      const output = original(command);
      // Another machine created its draft first, between our list and our create.
      if (command.includes("POST")) releases.unshift({ id: 50, draft: true, assets: [] });
      return output;
    });
    runDesktopRelease(["build"], runtime);
    expect(run.mock.calls[0]?.[0]).toEqual([
      "gh",
      "api",
      "--method",
      "DELETE",
      "repos/orkestrator-ai/orkestrator-v2/releases/101",
    ]);
    expect(releases.map((release) => release.id)).toEqual([50]);
  });

  test.each([
    ["deletes its draft", true],
    ["leaves its draft behind", false],
  ])(
    "the race winner keeps its draft and packages only once the loser %s",
    (_name, loserCleansUp) => {
      const { runtime, run, capture, releases } = harness({}, []);
      const capturing = capture.getMockImplementation()!;
      capture.mockImplementation((command) => {
        const output = capturing(command);
        // The other machine creates just after us, so its draft is the newer one.
        if (command.includes("POST")) releases.push({ id: 200, draft: true, assets: [] });
        return output;
      });
      const running = run.getMockImplementation()!;
      run.mockImplementation((command, env) => {
        running(command, env);
        // The loser removes its own draft while this machine installs and builds.
        if (
          loserCleansUp &&
          command[0] === "bun" &&
          releases.some((release) => release.id === 200)
        ) {
          releases.splice(
            releases.findIndex((release) => release.id === 200),
            1,
          );
        }
      });

      const build = () => runDesktopRelease(["build"], runtime);
      if (loserCleansUp) {
        expect(build).not.toThrow();
        expect(releases.map((release) => release.id)).toEqual([101]);
      } else {
        expect(build).toThrow("has 2 releases");
        expect(run.mock.calls.some(([command]) => command[1] === "electron-builder")).toBe(false);
      }
      expect(run.mock.calls.some(([command]) => command.includes("DELETE"))).toBe(false);
    },
  );

  test.each([
    [
      "already split",
      [
        { id: 100, draft: true, assets: ["app.dmg"] },
        { id: 102, draft: true, assets: ["app.AppImage"] },
      ],
      "has 2 releases",
    ],
    ["already published", [{ id: 100, draft: false, assets: [] }], "already published"],
  ] as const)(
    "refuses to build into a tag that is %s, before packaging",
    (_name, existing, message) => {
      const { runtime, run } = harness(
        {},
        existing.map((release) => ({ ...release, assets: [...release.assets] })),
      );
      expect(() => runDesktopRelease(["build"], runtime)).toThrow(message);
      expect(run).not.toHaveBeenCalled();
    },
  );

  test("refuses to upload pins and feeds if electron-builder split the release", () => {
    const { runtime, run, releases } = harness();
    const original = run.getMockImplementation()!;
    run.mockImplementation((command, env) => {
      original(command, env);
      if (command[1] === "electron-builder")
        releases.push({ id: 300, draft: true, assets: ["app.dmg.blockmap"] });
    });
    expect(() => runDesktopRelease(["build"], runtime)).toThrow("has 2 releases");
    expect(run.mock.calls.some(([command]) => command[1] === "release")).toBe(false);
  });

  test.each([[], ["publish", "--no-publish"], ["build", "--pubish"], ["unknown"]])(
    "refuses invalid arguments %j",
    (...args) => {
      const { runtime, run } = harness();
      expect(() => runDesktopRelease(args, runtime)).toThrow("usage:");
      expect(run).not.toHaveBeenCalled();
    },
  );
});

describe("empty release listings", () => {
  /** Makes the first `count` release listings come back empty, as GitHub's API intermittently does. */
  function emptyListings(capture: ReturnType<typeof harness>["capture"], count: number) {
    const original = capture.getMockImplementation()!;
    let listings = 0;
    capture.mockImplementation((command) =>
      isReleaseList(command) && ++listings <= count ? "" : original(command),
    );
  }

  test("a build retries an empty listing instead of creating a second draft", () => {
    // v2.26.2-beta: an empty listing made a later build create a duplicate draft.
    const { runtime, capture, releases } = harness();
    emptyListings(capture, 2);
    runDesktopRelease(["build"], runtime);
    expect(capture.mock.calls.some(([command]) => command.includes("POST"))).toBe(false);
    expect(releases.map((release) => release.id)).toEqual([100]);
    expect(runtime.sleep).toHaveBeenCalledTimes(2);
  });

  test("a finished build retries an empty listing before uploading pins and feeds", () => {
    // v2.26.2-beta: Linux uploaded everything, then reported its draft missing.
    const { runtime, run, capture } = harness();
    const original = capture.getMockImplementation()!;
    let built = false;
    capture.mockImplementation((command) => {
      if (isReleaseList(command) && built) {
        built = false;
        return "";
      }
      return original(command);
    });
    const running = run.getMockImplementation()!;
    run.mockImplementation((command, env) => {
      running(command, env);
      if (command[1] === "electron-builder") built = true;
    });
    runDesktopRelease(["build"], runtime);
    expect(run.mock.calls.at(-1)?.[0].at(-1)).toBe("release/toolchain-pins.json");
  });

  test("publish retries an empty listing", () => {
    const { runtime, run, capture } = harness();
    emptyListings(capture, 1);
    runDesktopRelease(["publish", "--skip-npm"], runtime);
    expect(run.mock.calls.map(([command]) => command[2])).toEqual(["edit"]);
  });

  test("gives up on a listing that stays empty, before any side effect", () => {
    const { runtime, run, capture } = harness({}, []);
    emptyListings(capture, Number.POSITIVE_INFINITY);
    expect(() => runDesktopRelease(["build"], runtime)).toThrow("listed no releases at all");
    expect(runtime.sleep).toHaveBeenCalledTimes(4);
    expect(capture.mock.calls.some(([command]) => command.includes("POST"))).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

test.each(["dirty", "wrong-head"])(
  "a local npm publication refuses %s checkout before building",
  (mode) => {
    const { runtime, run, capture } = harness();
    const original = capture.getMockImplementation()!;
    capture.mockImplementation((command) => {
      if (mode === "dirty" && command[1] === "status") return " M source.ts";
      if (mode === "wrong-head" && command[2] === `${tag}^{commit}`) return other;
      return original(command);
    });
    expect(() => runDesktopRelease(["publish", "--npm-local"], runtime)).toThrow(
      mode === "dirty" ? "uncommitted changes" : "does not point at HEAD",
    );
    expect(run).not.toHaveBeenCalled();
  },
);

/** The commands `publish` ran, named for what they do. */
function publishSteps(run: { mock: { calls: Array<[string[], ...unknown[]]> } }): string[] {
  return run.mock.calls.map(([command]) => {
    if (command[0] === "mise") return command.join(" ");
    if (command.includes(ARCH_WORKFLOW)) return "dispatch Arch check";
    if (isNpmDispatch(command)) return "dispatch npm workflow";
    return command[2]!;
  });
}

describe("npm publication through GitHub", () => {
  const url = (id: number) => `https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/${id}`;

  test("dispatches the workflow for the tag on main and waits for it before the release goes public", () => {
    const { runtime, run } = harness();
    runDesktopRelease(["publish"], runtime);
    expect(run.mock.calls[0]?.[0]).toEqual([
      "gh",
      "workflow",
      "run",
      "publish-npm.yml",
      "--repo",
      "orkestrator-ai/orkestrator-v2",
      "--ref",
      "main",
      "-f",
      `tag=${tag}`,
    ]);
    // The run was still in flight when it was first listed, so the release
    // could only be made public after waiting for it to complete.
    expect(runtime.sleep).toHaveBeenCalled();
    expect(publishSteps(run)).toEqual(["dispatch npm workflow", "edit"]);
  });

  test("a run that fails leaves the release a draft", () => {
    const { runtime, run } = harness(
      {},
      undefined,
      undefined,
      [],
      [
        ["in_progress", null],
        ["completed", "failure"],
      ],
    );
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow(
      "the npm publish workflow ended failure",
    );
    expect(publishSteps(run)).toEqual(["dispatch npm workflow"]);
  });

  test("a cancelled or rejected deployment is not a publish either", () => {
    const { runtime, run } = harness({}, undefined, undefined, [], [["completed", "cancelled"]]);
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow("ended cancelled");
    expect(publishSteps(run)).toEqual(["dispatch npm workflow"]);
  });

  test("tells the person once when the run waits for the deployment review", () => {
    const { runtime } = harness(
      {},
      undefined,
      undefined,
      [],
      [
        ["waiting", null],
        ["waiting", null],
        ["in_progress", null],
        ["completed", "success"],
      ],
    );
    runDesktopRelease(["publish"], runtime);
    expect(runtime.alertApproval).toHaveBeenCalledTimes(1);
    expect(runtime.alertApproval).toHaveBeenCalledWith({ kind: "github", url: url(900) });
  });

  test("joins a run already in flight instead of dispatching another", () => {
    const { runtime, run, npmRuns } = harness({}, undefined, undefined, [
      npmRun(tag, 777, "in_progress"),
    ]);
    // It finishes while the release waits.
    (runtime.sleep as ReturnType<typeof mock>).mockImplementation(() => {
      npmRuns[0]!.status = "completed";
      npmRuns[0]!.conclusion = "success";
    });
    runDesktopRelease(["publish"], runtime);
    expect(publishSteps(run)).toEqual(["edit"]);
  });

  test("a run that already succeeded counts as published, however slow the registry is", () => {
    const { runtime, run } = harness({}, undefined, undefined, [
      npmRun(tag, 777, "completed", "success"),
    ]);
    runDesktopRelease(["publish"], runtime);
    expect(publishSteps(run)).toEqual(["edit"]);
  });

  test("dispatches again after a run that failed or belonged to another tag", () => {
    const { runtime, run } = harness({}, undefined, undefined, [
      npmRun(tag, 777, "completed", "failure"),
      npmRun("v2.0.1", 778, "in_progress"),
      npmRun("v2.0.1", 779, "completed", "success"),
    ]);
    runDesktopRelease(["publish"], runtime);
    expect(publishSteps(run)).toEqual(["dispatch npm workflow", "edit"]);
  });

  test("refuses when the tag is not on origin, before dispatching anything", () => {
    const { runtime, run, capture } = harness();
    const original = capture.getMockImplementation()!;
    capture.mockImplementation((command) => (command[1] === "ls-remote" ? "" : original(command)));
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow("is not on origin");
    expect(run).not.toHaveBeenCalled();
  });

  test("fails when GitHub never lists the dispatched run", () => {
    const { runtime, run, capture } = harness();
    const original = capture.getMockImplementation()!;
    capture.mockImplementation((command) =>
      isNpmRunList(command) && command.includes("publish-npm.yml") ? "[]" : original(command),
    );
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow("did not list");
    expect(publishSteps(run)).toEqual(["dispatch npm workflow"]);
  });

  test("gives up on a run that stays pending, and leaves it running", () => {
    const { runtime, run } = harness({}, undefined, undefined, [], [["waiting", null]]);
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow("is still waiting after 120");
    expect(publishSteps(run)).toEqual(["dispatch npm workflow"]);
  });

  test("a registry that has not listed the version yet does not stop the release", () => {
    const { runtime, run } = harness({ npmHasVersion: () => false });
    runDesktopRelease(["publish"], runtime);
    expect(publishSteps(run).at(-1)).toBe("edit");
  });

  test.each([
    [["publish", "--skip-npm", "--npm-local"]],
    [["publish", "--npm"]],
    [["publish", "--skip-arch-check"]],
    [["publish", "--npm-local", "--skip-npm"]],
  ])("%j is not a publish command", (args) => {
    const { runtime, run } = harness();
    expect(() => runDesktopRelease(args, runtime)).toThrow("usage:");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("the Arch package install check", () => {
  const linux = { platform: "linux", arch: "x64" } as const;
  const uploads = (run: { mock: { calls: Array<[string[], ...unknown[]]> } }) =>
    run.mock.calls.filter(([command]) => command[2] === "upload").length;

  /** What `body` printed as warnings. */
  function warnings(body: () => void): string {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      body();
      return warn.mock.calls.flat().join("\n");
    } finally {
      warn.mockRestore();
    }
  }

  test("a Linux build installs the x64 package it just built; a Mac build does not", () => {
    const { runtime } = harness(linux);
    expect(warnings(() => runDesktopRelease(["build"], runtime))).toBe("");
    expect(runtime.checkArchPackage).toHaveBeenCalledTimes(1);
    expect(runtime.checkArchPackage).toHaveBeenCalledWith("orkestrator-v2-linux-x64.pacman");

    const mac = harness();
    runDesktopRelease(["build"], mac.runtime);
    expect(mac.runtime.checkArchPackage).not.toHaveBeenCalled();
  });

  test("a package left by an earlier build never stands in for the new one", () => {
    const name = "orkestrator-v2-linux-x64.pacman";
    const files = new Set(["app-x64.pacman", name]);
    const { runtime, run } = harness({
      ...linux,
      artifacts: () => [...files],
      discardArtifact: (discarded) => void files.delete(discarded),
    });
    // electron-builder writes nothing here.
    expect(() => runDesktopRelease(["build"], runtime)).toThrow(`left no ${name}`);
    expect(run.mock.calls.some(([command]) => command[1] === "electron-builder")).toBe(true);
    expect(runtime.checkArchPackage).not.toHaveBeenCalled();
  });

  test("looks for the package under the name electron-builder gives it", () => {
    const { build } = JSON.parse(
      readFileSync(path.resolve(import.meta.dir, "../../../package.json"), "utf8"),
    ) as { build: { artifactName: string } };
    const named = (arch: string) =>
      build.artifactName
        .replace("${os}", "linux")
        .replace("${arch}", arch)
        .replace("${ext}", "pacman");
    expect(builtArchPackage("x64")).toBe(named("x64"));
    expect(builtArchPackage("arm64")).toBe(named("aarch64"));
  });

  test.each(["build", "build --no-publish"])(
    "a package that cannot be installed fails `%s` and is named",
    (args) => {
      const problem = 'orkestrator-ai depends on "http-parser", which is not in the repositories';
      const { runtime, run } = harness({
        ...linux,
        checkArchPackage: () => ({ status: "failed", problems: [problem] }),
      });
      expect(() => runDesktopRelease(args.split(" "), runtime)).toThrow(problem);
      expect(uploads(run)).toBe(0);
    },
  );

  test("a build that cannot run the check says so and does not fail", () => {
    const { runtime, run } = harness({
      ...linux,
      checkArchPackage: () => ({ status: "not-run", reason: "this machine has no Docker" }),
    });
    const said = warnings(() => runDesktopRelease(["build"], runtime));
    expect(said).toContain("ARCH PACKAGE INSTALL CHECK NOT RUN: this machine has no Docker");
    expect(said).toContain("release:publish");
    expect(uploads(run)).toBe(1);
  });

  test("an arm64 build says that its package was not checked", () => {
    const { runtime } = harness({ platform: "linux", arch: "arm64" });
    expect(warnings(() => runDesktopRelease(["build"], runtime))).toContain(
      "NOT RUN: orkestrator-v2-linux-aarch64.pacman is for arm64",
    );
    expect(runtime.checkArchPackage).not.toHaveBeenCalled();
  });

  test("a build that leaves no package is refused", () => {
    const { runtime } = harness({ ...linux, artifacts: () => ["app.AppImage"] });
    expect(() => runDesktopRelease(["build"], runtime)).toThrow(
      "left no orkestrator-v2-linux-x64.pacman",
    );
  });

  test("publish has GitHub check the uploaded file before npm or the release", () => {
    const { runtime, run } = harness({}, undefined, undefined, [], undefined, { runs: [] });
    runDesktopRelease(["publish"], runtime);
    expect(publishSteps(run)).toEqual(["dispatch Arch check", "dispatch npm workflow", "edit"]);
    expect(run.mock.calls[0]?.[0].slice(3)).toEqual([
      ARCH_WORKFLOW,
      "--repo",
      "orkestrator-ai/orkestrator-v2",
      "--ref",
      "main",
      "-f",
      `tag=${tag}`,
      "-f",
      "asset_id=700",
      "-f",
      `sha256=${PACKAGE_SHA256}`,
    ]);
  });

  test("a package that cannot be installed is never published, and the error names it", () => {
    const { runtime, run } = harness({}, undefined, undefined, [], undefined, {
      runs: [],
      ends: "failure",
      log: [
        "Uploaded package\tInstall it\t2027-01-01T00:00:00Z resolving dependencies...",
        'Uploaded package\tInstall it\t2027-01-01T00:00:00Z arch-package-check: FAILED: orkestrator-ai depends on "http-parser"',
      ].join("\n"),
    });
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow(
      /the Arch package check ended failure: .*\n {2}FAILED: orkestrator-ai depends on "http-parser"$/,
    );
    expect(publishSteps(run)).toEqual(["dispatch Arch check"]);
  });

  test.each([
    ["passed", ["success"]],
    ["failed after an older pass", ["failure", "success"]],
  ])("a check of the same file that %s is run again, and must pass now", (_name, conclusions) => {
    const runs = conclusions.map((conclusion) => ({ sha256: PACKAGE_SHA256, conclusion }));
    const passes = harness({}, undefined, undefined, [], undefined, { runs });
    runDesktopRelease(["publish"], passes.runtime);
    expect(publishSteps(passes.run)[0]).toBe("dispatch Arch check");

    const fails = harness({}, undefined, undefined, [], undefined, { runs, ends: "failure" });
    expect(() => runDesktopRelease(["publish"], fails.runtime)).toThrow("ended failure");
    expect(publishSteps(fails.run)).toEqual(["dispatch Arch check"]);
  });

  test("joins a check of the same file that is in flight, not one of an earlier build", () => {
    const same = harness();
    runDesktopRelease(["publish"], same.runtime);
    expect(publishSteps(same.run)).not.toContain("dispatch Arch check");

    const earlier = harness({}, undefined, undefined, [], undefined, {
      runs: [{ sha256: "d".repeat(64), conclusion: null }],
    });
    runDesktopRelease(["publish"], earlier.runtime);
    expect(publishSteps(earlier.run)[0]).toBe("dispatch Arch check");
  });

  test.each<[string, (draft: FakeRelease, packages: ReturnType<typeof pacmanAsset>[]) => void]>([
    [
      "package has other bytes",
      (_, packages) => (packages[0]!.digest = `sha256:${"d".repeat(64)}`),
    ],
    ["package was uploaded again", (_, packages) => (packages[0]!.id = 701)],
    [
      "packages have a new one beside them",
      (_, packages) => packages.push(pacmanAsset("b.pacman", 702)),
    ],
    ["place was taken by another draft", (draft) => (draft.id = 101)],
    ["release is already public", (draft) => (draft.draft = false)],
  ])("refuses a draft whose %s after the npm approval", (_name, change) => {
    const packages = [pacmanAsset()];
    const { runtime, run, releases } = harness({}, undefined, undefined, [], undefined, {
      assets: packages,
    });
    const original = run.getMockImplementation()!;
    run.mockImplementation((command, env) => {
      original(command, env);
      if (isNpmDispatch(command)) change(releases[0]!, packages);
    });
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow(
      "changed after its Arch package was checked",
    );
    expect(publishSteps(run)).toEqual(["dispatch npm workflow"]);
  });

  test("refuses a file GitHub gives no checksum for", () => {
    const { runtime, run } = harness({}, undefined, undefined, [], undefined, {
      assets: [{ id: 700, name: "app.pacman", digest: null }],
    });
    expect(() => runDesktopRelease(["publish"], runtime)).toThrow("no SHA-256 for app.pacman");
    expect(run).not.toHaveBeenCalled();
  });

  test("an arm64 package is reported as not checked beside a checked x64 one", () => {
    const { runtime, run } = harness({}, undefined, undefined, [], undefined, {
      assets: [pacmanAsset("app-aarch64.pacman", 701, "e".repeat(64)), pacmanAsset()],
      runs: [],
    });
    expect(warnings(() => runDesktopRelease(["publish"], runtime))).toContain(
      "NOT RUN: app-aarch64.pacman is for arm64",
    );
    expect(publishSteps(run).filter((step) => step === "dispatch Arch check")).toHaveLength(1);
  });

  test("--arch-check-local checks the uploaded file here instead of on GitHub", () => {
    const { runtime, run } = harness({}, undefined, undefined, [], undefined, { runs: [] });
    runDesktopRelease(["publish", "--arch-check-local"], runtime);
    expect(runtime.checkReleasedArchPackage).toHaveBeenCalledWith({
      repository: "orkestrator-ai/orkestrator-v2",
      tag,
      name: "app.pacman",
      sha256: PACKAGE_SHA256,
    });
    expect(publishSteps(run)).toEqual(["dispatch npm workflow", "edit"]);
  });

  test.each<[string, ArchPackageCheck]>([
    ["app.pacman cannot be released", { status: "failed", problems: ["no http-parser"] }],
    ["app.pacman was not checked: no Docker", { status: "not-run", reason: "no Docker" }],
  ])("--arch-check-local publishes nothing when %s", (message, result) => {
    const { runtime, run } = harness({ checkReleasedArchPackage: () => result });
    expect(() => runDesktopRelease(["publish", "--arch-check-local"], runtime)).toThrow(message);
    expect(run).not.toHaveBeenCalled();
  });
});
