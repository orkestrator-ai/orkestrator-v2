import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_LINUX_BUILDER_CHECKOUT } from "../../../scripts/release-linux-builders";
import { BuilderRecords } from "../../../scripts/release-linux-record";
import {
  parseRemoteReleaseArgs,
  REMOTE_SCRIPT_PATH,
  remoteArgs,
  runRemoteRelease,
  shellQuote,
  sshCommand,
  type RemoteRuntime,
} from "../../../scripts/release-linux-remote";
import type { ApprovalLink } from "../../../scripts/release-approval";

const HEAD = "0123456789abcdef0123456789abcdef01234567";

let directory: string;
let records: BuilderRecords;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "ork-release-records-"));
  records = new BuilderRecords(directory);
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("parseRemoteReleaseArgs", () => {
  test("names no machine unless the user does", () => {
    expect(parseRemoteReleaseArgs(["build"], {})).toEqual({
      mode: "build",
      host: undefined,
      checkout: undefined,
      publish: true,
    });
  });

  test("environment, then flags, override the builder", () => {
    const env = {
      ORKESTRATOR_RELEASE_LINUX_HOST: "sampleuser@builder",
      ORKESTRATOR_RELEASE_LINUX_CHECKOUT: "/srv/ork",
    };
    expect(parseRemoteReleaseArgs(["check"], env)).toMatchObject({
      host: "sampleuser@builder",
      checkout: "/srv/ork",
    });
    expect(
      parseRemoteReleaseArgs(
        ["build", "--no-publish", "--host", "other", "--checkout", "~/o"],
        env,
      ),
    ).toEqual({ mode: "build", host: "other", checkout: "~/o", publish: false });
  });

  test.each([
    [[]],
    [["publish"]],
    [["check", "--no-publish"]],
    [["build", "--host"]],
    [["build", "--force"]],
  ])("refuses %j", (args) => {
    expect(() => parseRemoteReleaseArgs(args, {})).toThrow("usage:");
  });

  test("refuses a host ssh would read as an option", () => {
    expect(() => parseRemoteReleaseArgs(["check", "--host", "-oProxyCommand=x"], {})).toThrow(
      "invalid SSH host",
    );
  });
});

test("shellQuote survives single quotes", () => {
  expect(shellQuote("it's")).toBe(`'it'\\''s'`);
});

test("the ssh command sends every argument quoted to bash -s", () => {
  const options = parseRemoteReleaseArgs(["build", "--no-publish"], {});
  const command = sshCommand(
    "builder",
    remoteArgs(options, DEFAULT_LINUX_BUILDER_CHECKOUT, HEAD, "2.30.0-beta"),
  );
  expect(command.slice(0, 1)).toEqual(["ssh"]);
  expect(command).toContain("ConnectTimeout=20");
  expect(command.at(-2)).toBe("builder");
  expect(command.at(-1)).toBe(
    `bash -s -- 'build' '~/release-builds/orkestrator-v2' '${HEAD}' '2.30.0-beta' '--no-publish'`,
  );
});

describe("runRemoteRelease on a named machine", () => {
  const NAMED = { ORKESTRATOR_RELEASE_LINUX_HOST: "last-builder" };

  function fakeRuntime(output: string, exitCode: number) {
    const ran: { command: string[]; script: string }[] = [];
    const approvals: ApprovalLink[] = [];
    const lines: string[] = [];
    const runtime: RemoteRuntime = {
      version: () => "2.30.0-beta",
      head: () => HEAD,
      run: async (command, script, onOutput) => {
        ran.push({ command, script });
        onOutput(output);
        return exitCode;
      },
      onApproval: (link) => approvals.push(link),
      log: (line) => lines.push(line),
      records,
      builders: () => ({ preferred: ["builder"], lastResort: null }),
    };
    return { runtime, ran, approvals, lines };
  }

  test("sends the remote script and alerts on a Tailscale check", async () => {
    const link = "https://login.tailscale.com/a/abc123";
    const { runtime, ran, approvals, lines } = fakeRuntime(
      `# Tailscale SSH requires an additional check.\n# To authenticate, visit: ${link}\n`,
      0,
    );
    expect(await runRemoteRelease(["build"], NAMED, runtime)).toBe(0);
    expect(ran).toHaveLength(1);
    expect(ran[0]?.script).toBe(readFileSync(REMOTE_SCRIPT_PATH, "utf8"));
    expect(approvals).toEqual([{ kind: "tailscale", url: link }]);
    expect(lines.join("\n")).toContain(
      "Building the Linux release of v2.30.0-beta on last-builder",
    );
  });

  test("explains an unreachable builder", async () => {
    const { runtime, lines } = fakeRuntime("ssh: connect to host last-builder: timed out\n", 255);
    expect(await runRemoteRelease(["check"], NAMED, runtime)).toBe(255);
    expect(lines.join("\n")).toContain("ORKESTRATOR_RELEASE_LINUX_HOST");
    expect(lines.join("\n")).not.toContain("attach");
  });

  test.each(["check", "build", "attach"])(
    "agent %s stops on a cold Tailscale check",
    async (mode) => {
      const { runtime, approvals, lines } = fakeRuntime("", 0);
      runtime.run = async (command, _script, onOutput, signal) => {
        expect(command).toContain("BatchMode=yes");
        expect(command).toContain("ControlPath=none");
        expect(signal?.aborted).toBe(false);
        onOutput("To authenticate, visit: https://login.tailscale.com/a/");
        onOutput("fixture-check\n");
        expect(signal?.aborted).toBe(true);
        return 143;
      };
      expect(await runRemoteRelease([mode, "--unattended"], NAMED, runtime)).toBe(1);
      expect(approvals).toEqual([]);
      expect(lines.join("\n")).toContain("configure an unattended route");
    },
  );

  test("agent check succeeds on an unattended route", async () => {
    const { runtime, ran, approvals } = fakeRuntime("[builder] ready\n", 0);
    expect(await runRemoteRelease(["check", "--unattended"], NAMED, runtime)).toBe(0);
    expect(ran[0]?.command).toContain("BatchMode=yes");
    expect(approvals).toEqual([]);
  });

  test("points at attach when a started build fails", async () => {
    const { runtime, lines } = fakeRuntime(
      "[builder] started the Linux release build (pid 42)\n[builder] release-desktop build exited with 1\n",
      1,
    );
    expect(await runRemoteRelease(["build"], NAMED, runtime)).toBe(1);
    expect(lines.join("\n")).toContain("release:linux -- attach");
  });

  test("a build the builder refused to start does not point at attach", async () => {
    const { runtime, lines } = fakeRuntime("[builder] /home/x/ork has uncommitted changes\n", 1);
    expect(await runRemoteRelease(["build"], NAMED, runtime)).toBe(1);
    const text = lines.join("\n");
    expect(text).toContain("did not start the build");
    expect(text).not.toContain("release:linux -- attach");
  });

  test("a connection that drops mid-build points at attach, not at the host", async () => {
    const { runtime, lines } = fakeRuntime(
      "[builder] checked out 01234567\n[builder] started the Linux release build (pid 42)\n",
      255,
    );
    expect(await runRemoteRelease(["build"], NAMED, runtime)).toBe(255);
    const text = lines.join("\n");
    expect(text).toContain("dropped (exit 255)");
    expect(text).toContain("release:linux -- attach");
    expect(text).not.toContain("could not reach");
  });

  test("the start marker is found when it straddles two output chunks", async () => {
    const { runtime, lines } = fakeRuntime("", 255);
    runtime.run = async (_command, _script, onOutput) => {
      onOutput("[builder] started the Linux rel");
      onOutput("ease build (pid 42)\n");
      return 255;
    };
    await runRemoteRelease(["build"], NAMED, runtime);
    expect(lines.join("\n")).toContain("dropped (exit 255)");
  });

  test("an attach whose connection drops says to attach again", async () => {
    const { runtime, lines } = fakeRuntime("[builder] following x.log\n", 255);
    expect(await runRemoteRelease(["attach"], NAMED, runtime)).toBe(255);
    expect(lines.join("\n")).toContain("release:linux -- attach");
  });

  test("a build that never connected still mentions attach in case it started", async () => {
    const { runtime, lines } = fakeRuntime("ssh: connect to host last-builder: timed out\n", 255);
    expect(await runRemoteRelease(["build"], NAMED, runtime)).toBe(255);
    const text = lines.join("\n");
    expect(text).toContain("could not reach last-builder, or lost the connection");
    expect(text).toContain("release:linux -- attach");
  });

  test("refuses a version no channel ships", async () => {
    const { runtime } = fakeRuntime("", 0);
    runtime.version = () => "2.30.0-rc.1";
    await expect(runRemoteRelease(["build"], NAMED, runtime)).rejects.toThrow("no update channel");
  });
});
