import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CHECK_UNFINISHED,
  PACKAGE_AT_FAULT,
  archCheckLines,
  checkArchPackage,
  checkReleasedArchPackage,
  type CommandResult,
} from "../../../scripts/arch-package-check";
import { ARCH_DEPENDENCIES, ARCH_DEPENDS } from "../../../scripts/arch-package-dependencies";
import { ARCH_WORKFLOW, archWorkflowRunName } from "../../../scripts/release-desktop";

const root = path.resolve(import.meta.dir, "../../..");
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temporaryDirectory(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "arch-package-"));
  directories.push(dir);
  return dir;
}

function executable(file: string, source: string): string {
  writeFileSync(file, source);
  chmodSync(file, 0o755);
  return file;
}

describe("the Arch package's dependencies", () => {
  // Every name was found in the Arch repositories, and every library in the
  // built package or the Electron binary, on 2026-12-31. A new name needs the
  // same: run `mise run release:check-arch` on a package that declares it.
  test("are exactly the ones we chose", () => {
    expect(ARCH_DEPENDS).toEqual([
      "alsa-lib",
      "at-spi2-core",
      "cairo",
      "git",
      "gtk3",
      "libcups",
      "libnotify",
      "libsecret",
      "libx11",
      "libxcb",
      "libxcomposite",
      "libxdamage",
      "libxext",
      "libxfixes",
      "libxkbcommon",
      "libxrandr",
      "mesa",
      "nspr",
      "nss",
      "openssh",
      "pango",
      "xdg-utils",
    ]);
  });

  test("each say what in the app needs them", () => {
    for (const { package: name, links, opens, starts } of ARCH_DEPENDENCIES) {
      const reasons = [...(links ?? []), ...(opens ?? []), ...(starts ?? [])];
      expect(reasons.length, name).toBeGreaterThan(0);
    }
  });

  test("are all explained in the release guide", () => {
    const guide = readFileSync(path.join(root, "docs/development/releasing.md"), "utf8");
    const section = guide.split("\n## The Arch package\n")[1]!.split("\n## ")[0]!;
    const documented = [...section.matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1]!);
    expect(documented).toEqual(ARCH_DEPENDS);
  });

  // On a Mac, electron-builder first downloads Linux tools.
  test.skipIf(process.platform !== "linux")(
    "are what the installed electron-builder puts in the package",
    () => {
      // Runs the real packager with a stand-in for `fpm`, the program that writes
      // the package, so an upgrade that ignores or adds to the list fails here.
      const dir = temporaryDirectory();
      const app = path.join(dir, "app");
      mkdirSync(path.join(app, "resources"), { recursive: true });
      writeFileSync(path.join(app, "orkestrator-v2"), "");
      const args = path.join(dir, "fpm-args");
      const fpm = executable(
        path.join(dir, "fpm"),
        `#!/usr/bin/env bash
printf '%s\\n' "$@" >'${args}'
while [ $# -gt 0 ]; do [ "$1" = --package ] && : >"$2"; shift; done
`,
      );
      const result = Bun.spawnSync(
        [
          process.execPath,
          "x",
          "electron-builder",
          "--linux",
          "pacman",
          "--x64",
          "--prepackaged",
          app,
          "--config",
          "electron-builder.release.linux.config.ts",
          "--publish",
          "never",
          `-c.directories.output=${path.join(dir, "out")}`,
        ],
        {
          cwd: root,
          env: { ...process.env, CUSTOM_FPM_PATH: fpm },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
      const passed = readFileSync(args, "utf8").split("\n");
      const declared = passed.flatMap((arg, index) => (arg === "-d" ? [passed[index + 1]!] : []));
      expect(declared).toEqual(ARCH_DEPENDS);
      // By this file the installed app knows that it may restart itself when asked.
      expect(readFileSync(path.join(app, "resources/package-type"), "utf8").trim()).toBe("pacman");
    },
    60_000,
  );
});

describe("checkArchPackage", () => {
  /** A Docker whose `run` ends with `ran`. */
  function docker(ran: CommandResult, version: CommandResult = { exitCode: 0, output: "amd64\n" }) {
    const exec = mock((command: string[], _timeoutMs: number) =>
      command[1] === "version" ? version : command[1] === "run" ? ran : { exitCode: 0, output: "" },
    );
    return { exec, log: () => {} };
  }

  test("passes only when the check inside the container ended well", () => {
    const runtime = docker({ exitCode: 0, output: "arch-package-check: PASSED: x\n" });
    expect(checkArchPackage("release/app.pacman", runtime)).toEqual({ status: "passed" });
    const command = runtime.exec.mock.calls[1]![0];
    expect(command).toContain(
      `type=bind,src=${path.resolve("release/app.pacman")},dst=/check/orkestrator.pacman,readonly`,
    );
    expect(command).toContain("--rm");
    expect(command).toContain("ARCH_CHECK_LIBRARIES=libnotify.so.4 libsecret-1.so.0");
    expect(command).toContain("ARCH_CHECK_PROGRAMS=git ssh ssh-keygen xdg-open");
  });

  test("a path with a comma or a quote stays one field of the mount", () => {
    const runtime = docker({ exitCode: 0, output: "" });
    checkArchPackage('/tmp/a,b "c"/app.pacman', runtime);
    expect(runtime.exec.mock.calls[1]![0]).toContain(
      'type=bind,"src=/tmp/a,b ""c""/app.pacman",dst=/check/orkestrator.pacman,readonly',
    );
  });

  test("names every problem of a package at fault", () => {
    const output =
      "arch-package-check: checking x\nnoise\narch-package-check: FAILED: one\narch-package-check: FAILED: two\n";
    expect(checkArchPackage("app.pacman", docker({ exitCode: PACKAGE_AT_FAULT, output }))).toEqual({
      status: "failed",
      problems: ["one", "two"],
    });
  });

  test.each([
    ["no Docker", { exitCode: null, output: "ENOENT" }, "no Docker"],
    ["a stopped Docker", { exitCode: 1, output: "" }, "no Docker"],
    ["an arm64 Docker", { exitCode: 0, output: "arm64\n" }, "x86-64 only"],
  ])("does not run, and says so, with %s", (_name, version, reason) => {
    const runtime = docker({ exitCode: 0, output: "" }, version);
    const result = checkArchPackage("app.pacman", runtime);
    expect(result).toEqual({ status: "not-run", reason: expect.stringContaining(reason) });
    expect(runtime.exec).toHaveBeenCalledTimes(1);
  });

  test.each([
    [
      "a lost network",
      20,
      "arch-package-check: could not update the Arch system\nlatest: Pulling from library/archlinux\nStatus: Downloaded newer image for archlinux:latest\n",
      "could not update the Arch system",
    ],
    [
      "an image that cannot be pulled",
      125,
      "Unable to find image 'archlinux:latest' locally\ndocker: no such host\n\nRun 'docker run --help' for more information\n",
      "docker: no such host",
    ],
    [
      "a check that hangs",
      null,
      "arch-package-check: checking app 1-1\n",
      "the check did not finish in 15 minutes",
    ],
    [
      "a container that is killed",
      137,
      "arch-package-check: checking app 1-1\n",
      "the container ended with exit status 137",
    ],
  ])("%s is neither a pass nor a fault of the package", (_name, exitCode, output, reason) => {
    const runtime = docker({ exitCode, output });
    expect(checkArchPackage("app.pacman", runtime)).toEqual({ status: "not-run", reason });
    // Only the container this check named is removed.
    const started = runtime.exec.mock.calls[1]![0];
    const removed = runtime.exec.mock.calls[2]![0];
    expect(removed.slice(0, 3)).toEqual(["docker", "rm", "--force"]);
    expect(removed.at(-1)).toBe(started[started.indexOf("--name") + 1]);
  });

  test("reads its lines out of a GitHub job log", () => {
    expect(archCheckLines("job\tstep\t2027Z arch-package-check: FAILED: one\nother\n")).toEqual([
      "FAILED: one",
    ]);
  });
});

describe("checkReleasedArchPackage", () => {
  const bytes = "the package";
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const released = { repository: "owner/repo", tag: "v1.0.0", name: "app.pacman", sha256 };

  /** A `gh` that downloads `content`, and a Docker that says what file it was given. */
  function downloads(content: string | null) {
    const checked: string[] = [];
    const exec = mock((command: string[], _timeoutMs: number): CommandResult => {
      if (command[0] === "gh") {
        if (content !== null) writeFileSync(command.at(-1)!, content);
        return { exitCode: content === null ? 1 : 0, output: "" };
      }
      if (command[1] === "version") return { exitCode: 0, output: "amd64\n" };
      const source = /src=([^,]+),dst=\/check\/orkestrator\.pacman/.exec(command.join(" "))![1]!;
      checked.push(readFileSync(source, "utf8"));
      return { exitCode: 0, output: "" };
    });
    return { checked, exec, log: () => {} };
  }

  test("checks the file it downloaded, and leaves no copy", () => {
    const runtime = downloads(bytes);
    expect(checkReleasedArchPackage(released, runtime)).toEqual({ status: "passed" });
    expect(runtime.checked).toEqual([bytes]);
    const download = runtime.exec.mock.calls[0]![0];
    expect(download.slice(0, -1)).toEqual(
      "gh release download v1.0.0 --repo owner/repo --pattern app.pacman --output".split(" "),
    );
    expect(existsSync(path.dirname(download.at(-1)!))).toBe(false);
  });

  test.each([
    ["a failed download", null, "could not download"],
    ["another file", "other bytes", "does not have SHA-256"],
  ])("%s is not a pass", (_name, content, reason) => {
    const runtime = downloads(content);
    expect(checkReleasedArchPackage(released, runtime)).toEqual({
      status: "not-run",
      reason: expect.stringContaining(reason),
    });
    expect(runtime.checked).toEqual([]);
  });
});

describe("the check inside the container", () => {
  /** Runs the real script on stand-ins for the Arch programs it calls. */
  function check(options: {
    missing?: string;
    install?: string;
    listing?: string;
    ldd?: string;
    ldconfig?: string;
    programs?: string;
    /** What `resources/package-type` says; null leaves the file out. */
    packageType?: string | null;
  }) {
    const bin = temporaryDirectory();
    const marker = path.join(bin, "resources", "package-type");
    mkdirSync(path.dirname(marker));
    const { packageType = "pacman" } = options;
    if (packageType !== null) writeFileSync(marker, packageType);
    const library = path.join(bin, "app.node");
    // An x86-64 ELF header, as far as the script reads it.
    writeFileSync(library, Buffer.from("7f454c46020101000000000000000000" + "03003e00", "hex"));
    const foreign = path.join(bin, "arm.node");
    writeFileSync(foreign, Buffer.from("7f454c46020101000000000000000000" + "0300b700", "hex"));
    const stub = (name: string, source: string) =>
      executable(path.join(bin, name), `#!/usr/bin/env bash\n${source}\n`);
    stub("sleep", ":");
    stub(
      "bsdtar",
      "printf 'pkgname = app\\npkgver = 1-1\\ndepend = gtk3\\ndepend = http-parser\\n'",
    );
    stub(
      "pacman",
      `case "$1" in
  -Syu) exit 0 ;;
  -Sp) [ "\${@: -1}" != "${options.missing ?? ""}" ] ;;
  -U) ${options.install ?? "exit 0"} ;;
  -Qlq) printf '%s\\n' '${library}' '${foreign}' ${packageType === null ? "" : `'${marker}'`}; ${options.listing ?? ":"} ;;
esac`,
    );
    stub("ldd", `[ "$1" = '${library}' ] || echo 'foreign => not found'; ${options.ldd ?? ":"}`);
    stub(
      "ldconfig",
      `printf '\\t%s (libc6,x86-64) => /usr/lib/x\\n' ${options.ldconfig ?? "libnotify.so.4"}`,
    );
    const result = Bun.spawnSync(
      ["bash", path.join(root, "scripts/arch-package-check.sh"), "app.pacman"],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          ARCH_CHECK_LIBRARIES: "libnotify.so.4",
          ARCH_CHECK_PROGRAMS: options.programs ?? "bash",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return { exitCode: result.exitCode, lines: archCheckLines(result.stdout.toString()) };
  }

  test("passes a package that installs and misses nothing, leaving out other machines' files", () => {
    const { exitCode, lines } = check({});
    expect(lines).toContain(
      "looked up the libraries of 1 files (skipped: 1 for other machines, 0 static)",
    );
    expect(lines.at(-1)).toStartWith("PASSED: app 1-1");
    expect(exitCode).toBe(0);
  });

  test("names a dependency the repositories do not have", () => {
    const { exitCode, lines } = check({ missing: "http-parser", install: "exit 1" });
    expect(lines).toContain(
      'FAILED: app depends on "http-parser", which is not in the current Arch repositories',
    );
    expect(exitCode).toBe(PACKAGE_AT_FAULT);
  });

  test("names a missing library and the file that wants it", () => {
    const { exitCode, lines } = check({ ldd: "printf '\\tlibgtk-3.so.0 => not found\\n'" });
    const failures = lines.filter((line) => line.startsWith("FAILED"));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toEndWith("app.node: libgtk-3.so.0 => not found");
    expect(exitCode).toBe(PACKAGE_AT_FAULT);
  });

  test("names a missing library that ldd cannot show", () => {
    const { exitCode, lines } = check({ ldconfig: "libnotify.so.40" });
    expect(lines).toContain("FAILED: the library libnotify.so.4 is not installed");
    expect(exitCode).toBe(PACKAGE_AT_FAULT);
  });

  test.each([
    ["has no", null, /^FAILED: app has no resources\/package-type file/],
    ["has another", "deb", /^FAILED: .*\/resources\/package-type does not say "pacman"$/],
  ])("blames a package that %s package type", (_name, packageType, problem) => {
    const { exitCode, lines } = check({ packageType });
    const failures = lines.filter((line) => line.startsWith("FAILED"));
    expect(failures).toEqual([expect.stringMatching(problem)]);
    expect(exitCode).toBe(PACKAGE_AT_FAULT);
  });

  test("names a program that is not installed", () => {
    const { exitCode, lines } = check({ programs: "bash no-such-program" });
    expect(lines.filter((line) => line.startsWith("FAILED"))).toEqual([
      "FAILED: the program no-such-program is not installed",
    ]);
    expect(exitCode).toBe(PACKAGE_AT_FAULT);
  });

  test("blames a package whose install script fails, though pacman installs it", () => {
    const { exitCode, lines } = check({
      install: "echo 'error: command failed to execute correctly'; exit 0",
    });
    expect(lines).toContain("FAILED: the install script of app 1-1 failed");
    expect(exitCode).toBe(PACKAGE_AT_FAULT);
  });

  test.each([
    [
      "a file whose libraries cannot be read",
      { ldd: "echo 'ldd: exited with unknown exit code (135)' >&2; exit 1" },
      /^could not look up the libraries of .*app\.node: ldd: exited with unknown exit code \(135\)$/,
    ],
    ["a file list that breaks off", { listing: "exit 1" }, /^could not list the files of app$/],
    ["a system whose libraries cannot be listed", { ldconfig: "x; exit 1" }, /^could not list/],
  ])("does not pass, or blame the package for, %s", (_name, options, reason) => {
    const { exitCode, lines } = check(options);
    expect(lines.at(-1)).toMatch(reason);
    expect(lines.join("\n")).not.toMatch(/PASSED|FAILED/);
    expect(exitCode).toBe(CHECK_UNFINISHED);
  });

  test("a missing library is still the package's fault when another look-up fails", () => {
    const { exitCode, lines } = check({ listing: "exit 1", ldconfig: "libnotify.so.40" });
    expect(lines).toContain("FAILED: the library libnotify.so.4 is not installed");
    expect(exitCode).toBe(PACKAGE_AT_FAULT);
  });

  test("a static program has no libraries to miss, but does not count as looked up", () => {
    const { exitCode, lines } = check({ ldd: "echo '\tnot a dynamic executable' >&2; exit 1" });
    expect(lines).toContain(
      "looked up the libraries of 0 files (skipped: 1 for other machines, 1 static)",
    );
    expect(lines).toContain("FAILED: app installed no programs or libraries for this machine");
    expect(exitCode).toBe(PACKAGE_AT_FAULT);
  });

  test("does not blame the package for a failed download", () => {
    const { exitCode, lines } = check({
      install: "echo \"error: failed retrieving file 'gtk3' from mirror\"; exit 1",
    });
    expect(lines.at(-1)).toContain("could not download");
    expect(exitCode).toBe(CHECK_UNFINISHED);
  });
});

describe("the Check Arch package workflow", () => {
  type Step = {
    uses?: string;
    with?: Record<string, unknown>;
    run?: string;
    env?: Record<string, string>;
  };
  type Job = { if: string; permissions: Record<string, string>; steps: Step[] };
  const source = readFileSync(path.join(root, ".github/workflows", ARCH_WORKFLOW), "utf8");
  const workflow = Bun.YAML.parse(source) as {
    on: {
      workflow_dispatch: { inputs: Record<string, unknown> };
      pull_request: { paths: string[] };
    };
    "run-name": string;
    permissions: Record<string, string>;
    jobs: Record<"release" | "pull-request", Job>;
  };

  test("names its runs the way release:publish looks for them, with its inputs", () => {
    const format = archWorkflowRunName("{0}", "{1}");
    expect(workflow["run-name"]).toContain(`format('${format}', inputs.tag, inputs.sha256)`);
    expect(Object.keys(workflow.on.workflow_dispatch.inputs)).toEqual([
      "tag",
      "asset_id",
      "sha256",
    ]);
  });

  /**
   * Runs the release job's own shell steps, in order, until one fails. Its `gh`
   * serves asset 700 only, and its `bun` notes the script and the bytes of the
   * file it was given.
   */
  function runReleaseSteps(inputs: { asset_id: string; sha256: string }) {
    const dir = temporaryDirectory();
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    const checked = path.join(dir, "checked");
    executable(
      path.join(bin, "gh"),
      `#!/usr/bin/env bash
[ "\${@: -1}" = repos/owner/repo/releases/assets/700 ] && printf 'the package'
`,
    );
    executable(
      path.join(bin, "bun"),
      `#!/usr/bin/env bash\n{ echo "$1"; cat "$2"; } >'${checked}'\n`,
    );
    const values: Record<string, string> = {
      "${{ github.token }}": "test-only",
      "${{ inputs.asset_id }}": inputs.asset_id,
      "${{ inputs.sha256 }}": inputs.sha256,
    };
    // Null when a signal ended the step.
    let exitCode: number | null = 0;
    for (const step of workflow.jobs.release.steps) {
      if (!step.run || exitCode !== 0) continue;
      const env = Object.entries(step.env ?? {}).map(([name, value]) => [name, values[value]]);
      exitCode = Bun.spawnSync(["bash", "-e", "-c", step.run], {
        cwd: dir,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_REPOSITORY: "owner/repo",
          ...Object.fromEntries(env),
        },
        stdout: "pipe",
        stderr: "pipe",
      }).exitCode;
    }
    return { exitCode, checked: existsSync(checked) ? readFileSync(checked, "utf8") : null };
  }

  const sha256 = new Bun.CryptoHasher("sha256").update("the package").digest("hex");

  test("checks the very file it was asked to, and puts no input into a shell script", () => {
    expect(runReleaseSteps({ asset_id: "700", sha256 })).toEqual({
      exitCode: 0,
      checked: "scripts/arch-package-check.ts\nthe package",
    });
    for (const step of workflow.jobs.release.steps) expect(step.run ?? "").not.toContain("${{");
  });

  test.each([
    ["another file than the one asked for", { asset_id: "701", sha256 }],
    ["a file with other bytes", { asset_id: "700", sha256: "d".repeat(64) }],
    ["an asset id that is not a number", { asset_id: "x/../700", sha256 }],
  ])("never checks %s", (_name, inputs) => {
    const { exitCode, checked } = runReleaseSteps(inputs);
    expect(exitCode).not.toBe(0);
    expect(checked).toBeNull();
  });

  test("passes the write token to the download only, and leaves none in a checkout", () => {
    expect(workflow.permissions).toEqual({});
    expect(workflow.jobs.release.permissions).toEqual({ contents: "write" });
    expect(workflow.jobs["pull-request"].permissions).toEqual({ contents: "read" });
    for (const [name, job] of Object.entries(workflow.jobs)) {
      const checkouts = job.steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkouts, name).toHaveLength(1);
      expect(checkouts[0]!.with?.["persist-credentials"], name).toBe(false);
    }
    const withToken = workflow.jobs.release.steps.filter((step) => step.env?.GH_TOKEN);
    expect(withToken).toHaveLength(1);
    expect(withToken[0]!.run).toContain("gh api");
    expect(workflow.jobs.release.if).toContain("workflow_dispatch");
  });

  test("a pull request that changes the check builds and checks a package", () => {
    for (const file of workflow.on.pull_request.paths) {
      expect(readFileSync(path.join(root, file), "utf8").length, file).toBeGreaterThan(0);
    }
    const runs = workflow.jobs["pull-request"].steps.map((step) => step.run ?? "").join("\n");
    expect(runs).toContain("--config electron-builder.release.linux.config.ts --publish never");
    expect(runs).toContain("scripts/arch-package-check.ts release/orkestrator-v2-linux-x64.pacman");
  });
});
