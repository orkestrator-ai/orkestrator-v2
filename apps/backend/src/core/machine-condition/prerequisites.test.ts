import { describe, expect, test } from "bun:test";

import { CommandFailedError, type CommandLookup } from "../shell.js";
import {
  PREREQUISITES as P,
  PrerequisiteReader,
  type PrerequisiteProbes,
} from "./prerequisites.js";

/** A command that ran and ended with this, or never started. */
function failure(how: { exitCode?: number; stderr?: string; missing?: boolean }): Error {
  return Object.assign(Object.create(CommandFailedError.prototype) as CommandFailedError, {
    message: "failed",
    exitCode: how.exitCode ?? null,
    stderr: how.stderr ?? "",
    stdout: "",
    timedOut: false,
    executableMissing: how.missing === true,
  });
}

const line = (name: string, kind = "libc6,x86-64") => `\t${name} (${kind}) => /usr/lib/${name}`;
const LIBRARIES = ["libnss3.so", "libfoo.so.2"].map((name) => line(name)).join("\n");

function machine(
  answers: Record<string, string | Error | Promise<never>>,
  more: Partial<PrerequisiteProbes> & { programs?: Record<string, CommandLookup> } = {},
) {
  const ran: string[] = [];
  const looked: string[] = [];
  const { programs = {}, ...probes } = more;
  const reader = new PrerequisiteReader({
    platform: "linux",
    arch: "x64",
    env: { PATH: "/usr/bin" },
    home: "/nowhere",
    run: async (command, args) => {
      const text = [command, ...args].join(" ");
      ran.push(text);
      const answer = await answers[text];
      if (answer === undefined) throw failure({ missing: true });
      if (typeof answer !== "string") throw answer;
      return { stdout: answer };
    },
    lookUp: async (name) => {
      looked.push(name);
      return programs[name] ?? "missing";
    },
    list: async () => [],
    exists: async () => false,
    answers: async () => false,
    ...probes,
  });
  const read = async (lookFor?: string[]) =>
    Object.fromEntries((await reader.read(lookFor)).map(({ name, ...rest }) => [name, rest]));
  return { read, ran, looked };
}

const DOCKER = "docker version --format {{.Server.Version}}";
const BUILDX = "docker buildx version";
const COMPOSE = "docker compose version --short";

describe("what a machine can run", () => {
  test("names the missing desktop libraries and Docker plugins", async () => {
    const { read } = machine({
      "git --version": "git version 2.50.1\n",
      [DOCKER]: "29.1.0\n",
      [BUILDX]: failure({ exitCode: 1, stderr: "docker: 'buildx' is not a docker command." }),
      [COMPOSE]: "2.40.3\n",
      "/sbin/ldconfig -p": LIBRARIES,
    });
    const found = await read();
    expect(Object.keys(found)).toEqual([
      P.git,
      P.docker,
      P.buildx,
      P.compose,
      P.display,
      P.electron,
      P.chromium,
      P.firefox,
      P.webkit,
    ]);
    expect(found[P.git]).toEqual({ state: "present", version: "2.50.1" });
    expect(found[P.docker]).toEqual({ state: "present", version: "29.1.0" });
    expect(found[P.buildx]).toEqual({ state: "missing" });
    expect(found[P.compose]).toEqual({ state: "present", version: "2.40.3" });
    expect(found[P.display]!.state).toBe("missing");
    expect(found[P.electron]!.state).toBe("missing");
    expect(found[P.electron]!.missing).toContain("libgtk-3.so.0");
    expect(found[P.electron]!.missing).not.toContain("libnss3.so");
  });

  test("a probe that hangs leaves only its own entry unknown, and is not started again", async () => {
    const { read, ran } = machine(
      {
        [DOCKER]: new Promise<never>(() => undefined),
        [BUILDX]: "github.com/docker/buildx v0.29.1 abc",
      },
      { answerMs: 100 },
    );
    const started = performance.now();
    const first = await read();
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(first[P.docker]).toEqual({ state: "unknown" });
    expect(first[P.buildx]).toEqual({ state: "present", version: "0.29.1" });
    expect(first[P.git]).toEqual({ state: "missing" });
    await read();
    expect(ran.filter((command) => command === DOCKER)).toHaveLength(1);
  });

  test("Docker without an answering daemon is missing, with the reason", async () => {
    const { read } = machine({
      [DOCKER]: failure({ exitCode: 1, stderr: "Cannot connect to the Docker daemon" }),
      [BUILDX]: failure({ exitCode: 1, stderr: "panic" }),
    });
    const found = await read();
    expect(found[P.docker]).toEqual({
      state: "missing",
      note: expect.stringContaining("reaches no Docker"),
    });
    // It failed for another reason than that the command does not exist.
    expect(found[P.buildx]).toEqual({ state: "unknown" });
  });

  test("answers are used again, those that are not present for a shorter time", async () => {
    let now = 0;
    const { read, ran } = machine({ "git --version": "git version 2.50.1" }, { now: () => now });
    const count = (command: string) => ran.filter((entry) => entry === command).length;
    await read();
    await read();
    expect([count("git --version"), count(DOCKER)]).toEqual([1, 1]);
    now = 61_000;
    await read();
    expect([count("git --version"), count(DOCKER)]).toEqual([1, 2]);
    now = 11 * 60_000;
    await read();
    expect(count("git --version")).toBe(2);
  });

  test("a project's names are looked up and never run", async () => {
    const { read, ran, looked } = machine(
      { "/sbin/ldconfig -p": LIBRARIES },
      { programs: { ffmpeg: "found", slow: "stalled" } },
    );
    const before = (await read(), ran.length);
    const found = await read([
      "ffmpeg",
      "pandoc",
      "slow",
      "libfoo.so",
      "libfoo.so.1",
      "rm -rf /tmp/x",
      "../bin/evil",
      "$(id)",
      "-rf",
    ]);
    expect(found).toMatchObject({
      ffmpeg: { state: "present" },
      pandoc: { state: "missing" },
      slow: { state: "unknown" },
      "libfoo.so": { state: "present" },
      "libfoo.so.1": { state: "missing" },
    });
    for (const name of ["rm -rf /tmp/x", "../bin/evil", "$(id)", "-rf"]) {
      expect(found[name]).toEqual({
        state: "unknown",
        note: expect.stringContaining("plain name"),
      });
      expect(looked).not.toContain(name);
    }
    expect(ran.slice(before).filter((command) => !command.includes("ldconfig"))).toEqual([]);
  });

  test("libraries of another processor do not count, and no list at all is unknown", async () => {
    const foreign = machine({ "/sbin/ldconfig -p": `${LIBRARIES}\n${line("libx.so.1", "libc6")}` });
    expect((await foreign.read(["libx.so.1"]))["libx.so.1"]).toEqual({ state: "missing" });
    const none = await machine({}).read(["libx.so.1"]);
    expect(none["libx.so.1"]).toEqual({ state: "unknown" });
    expect(none[P.electron]).toEqual({ state: "unknown" });
  });

  test("a display counts only when something answers on its socket", async () => {
    const list = async (folder: string) => (folder === "/tmp/.X11-unix" ? ["X0", "other"] : []);
    const tried: string[] = [];
    const answers = (answer: boolean) => async (socket: string) => {
      tried.push(socket);
      return answer;
    };
    expect((await machine({}, { list, answers: answers(true) }).read())[P.display]).toEqual({
      state: "present",
    });
    expect(tried).toEqual(["/tmp/.X11-unix/X0"]);
    const left = await machine(
      {},
      { list, answers: answers(false), programs: { "xvfb-run": "found" } },
    ).read();
    expect(left[P.display]).toEqual({
      state: "missing",
      note: expect.stringContaining("xvfb-run"),
    });
  });

  test("macOS: without the command-line tools nothing that offers to install them is run", async () => {
    const { read, ran } = machine(
      { "xcode-select -p": failure({ exitCode: 2 }), "launchctl managername": "Background\n" },
      { platform: "darwin", exists: async (file) => file === "/usr/bin/clang" },
    );
    const found = await read(["clang"]);
    expect(found).toMatchObject({
      [P.xcodeTools]: { state: "missing" },
      [P.xcodeSetup]: { state: "missing" },
      [P.git]: { state: "missing" },
      [P.display]: { state: "missing" },
      [P.electron]: { state: "present" },
      clang: { state: "unknown" },
    });
    expect(ran.filter((command) => /^(?:git|xcodebuild)/.test(command))).toEqual([]);
  });

  test("macOS: says whether Xcode's first-launch setup was accepted", async () => {
    const at = (status: string | Error, folder = "/Applications/Xcode.app/Contents/Developer\n") =>
      machine(
        {
          "xcode-select -p": folder,
          "git --version": "git version 2.50.1 (Apple Git-155)",
          "xcodebuild -checkFirstLaunchStatus": status,
        },
        { platform: "darwin" },
      );
    expect((await at("").read())[P.xcodeSetup]).toEqual({ state: "present" });
    expect((await at(failure({ exitCode: 69 })).read())[P.xcodeSetup]).toEqual({
      state: "missing",
      note: expect.stringContaining("not accepted"),
    });
    const toolsOnly = at("", "/Library/Developer/CommandLineTools\n");
    expect(await toolsOnly.read()).toMatchObject({
      [P.xcodeTools]: { state: "present" },
      [P.xcodeSetup]: { state: "missing" },
    });
    expect(toolsOnly.ran).not.toContain("xcodebuild -checkFirstLaunchStatus");
  });

  test("a need only macOS can meet is missing elsewhere", async () => {
    expect((await machine({}).read([P.xcodeSetup]))[P.xcodeSetup]).toEqual({
      state: "missing",
      note: "Only macOS has this.",
    });
  });
});
