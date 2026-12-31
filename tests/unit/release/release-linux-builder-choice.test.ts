/**
 * Which machine the Linux release build uses, with fake `ssh` answers: each
 * machine is a function of what it was asked, and nothing leaves the process.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  allLinuxBuilders,
  DEFAULT_LINUX_BUILDER_CHECKOUT,
  LINUX_BUILDERS_EXAMPLE,
  readLinuxBuilders,
  type LinuxBuilders,
} from "../../../scripts/release-linux-builders";
import { BuilderRecords, type BuilderRecord } from "../../../scripts/release-linux-record";
import {
  EXIT_CLAIMED,
  runRemoteRelease,
  type RemoteRuntime,
} from "../../../scripts/release-linux-remote";

const VERSION = "2.30.0-beta";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const BUILDERS: LinuxBuilders = {
  preferred: ["builder-a", "builder-b"],
  lastResort: "last-builder",
};

type Call = { host: string; mode: string; checkout: string; quiet: boolean };
type Answer = { output: string; exitCode: number };
type Machine = (call: Call) => Answer | Promise<Answer>;

let directory: string;
let records: BuilderRecords;
let machines: Record<string, Machine>;
let calls: Call[];
let links: string[];
let lines: string[];
let runtime: RemoteRuntime;

const state = (load: number, build = "none", attempt = "") =>
  `[m] connected to the release builder\n[m] builder-state: load=${load} cores=10 build=${build} attempt=${attempt}\n`;

/** A machine that passes its check, and whose build runs and ends well. */
function able(load: number, build = "none", attempt = ""): Machine {
  return ({ mode }) => ({
    output: state(load, build, attempt) + (mode === "build" ? STARTED : ""),
    exitCode: 0,
  });
}
const STARTED = "[m] started the Linux release build (pid 42)\n";

const LIBCRYPT =
  "the pacman packaging (fpm's Ruby) needs libcrypt.so.1; install libxcrypt-compat (sudo pacman -S libxcrypt-compat)";

/** A machine whose check fails, as one did on 2026-12-31. */
const lacksLibcrypt: Machine = ({ mode }) => ({
  output: `${state(0)}[m] ok: git\n[m] not ready: ${LIBCRYPT}\n`,
  exitCode: mode === "build" ? 3 : 1,
});

const offline: Machine = () => ({
  output: "ssh: connect to host m port 22: Operation timed out\n",
  exitCode: 255,
});

/** Asks for a Tailscale approval; once connected normally, answers as `then` does. */
function wantsApproval(name: string, then: Machine): Machine {
  return async (call) => {
    const link = `# To authenticate, visit: https://login.tailscale.com/a/${name}\n`;
    if (call.quiet) return { output: link, exitCode: 143 };
    const answer = await then(call);
    return { ...answer, output: link + answer.output };
  };
}

/** Records what an earlier run knew of the version's build. */
function remember(host: string, known: Partial<BuilderRecord> = {}): BuilderRecord {
  const record = {
    host,
    checkout: DEFAULT_LINUX_BUILDER_CHECKOUT,
    owner: "an earlier run",
    started: true,
    finished: false,
    ...known,
  };
  records.save(VERSION, record);
  return record;
}

/** Answers questions as `asked` does, and a build as the gated machine does. */
const gatedOnly =
  (held: { machine: Machine }, asked: Machine): Machine =>
  (call) =>
    call.mode === "build" ? held.machine(call) : asked(call);

/** Holds a machine's build connection open until `open`, before the builder has said anything. */
function gated(machine: Machine) {
  const connecting = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const held: Machine = async (call) => {
    if (call.mode === "build") {
      connecting.resolve();
      await gate.promise;
    }
    return await machine(call);
  };
  return { machine: held, connecting: connecting.promise, open: gate.resolve };
}

const run = (args: string[], env: NodeJS.ProcessEnv = {}) => runRemoteRelease(args, env, runtime);
const output = () => lines.join("\n");
/** The connections that were not just questions, as "host mode"; a build is never one. */
const used = () =>
  calls
    .filter((call) => !call.quiet || call.mode !== "check")
    .map((call) => `${call.host} ${call.mode}`);

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "ork-release-choice-"));
  records = new BuilderRecords(directory);
  calls = [];
  links = [];
  lines = [];
  machines = { "builder-a": able(5), "builder-b": able(2), "last-builder": able(0) };
  runtime = {
    version: () => VERSION,
    head: () => HEAD,
    run: async (command, _script, onOutput, _signal, quiet = false) => {
      const [, mode, checkout] = /^bash -s -- '(\w+)' '([^']+)'/.exec(command.at(-1)!)!;
      const call = { host: command.at(-2)!, mode: mode!, checkout: checkout!, quiet };
      calls.push(call);
      // A question must never be able to prompt.
      expect(command.includes("BatchMode=yes")).toBe(quiet);
      const answer = await (machines[call.host] ?? offline)(call);
      onOutput(answer.output);
      return answer.exitCode;
    },
    onApproval: (link) => links.push(link.url),
    log: (line) => lines.push(line),
    records,
    builders: () => BUILDERS,
  };
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("choosing a machine", () => {
  test("the less busy preferred machine builds, and the output says why", async () => {
    expect(await run(["build"])).toBe(0);
    expect(used()).toEqual(["builder-b build"]);
    expect(output()).toContain("Chose builder-b: the least busy preferred machine, load 0.20");
    expect(output()).toContain("builder-a can build, load 0.50 per core");
    expect(calls.every((call) => call.checkout === DEFAULT_LINUX_BUILDER_CHECKOUT)).toBe(true);
  });

  test("load counts per core, not in total", async () => {
    machines["builder-a"] = () => ({
      output:
        "[m] connected to the release builder\n[m] builder-state: load=4 cores=32 build=none attempt=\n",
      exitCode: 0,
    });
    await run(["check"]);
    expect(output()).toContain("Chose builder-a:");
  });

  test.each([
    ["builder-a", "builder-b"],
    ["builder-b", "builder-a"],
  ])("when %s cannot build, %s does", async (broken, working) => {
    machines[broken] = lacksLibcrypt;
    expect(await run(["build"])).toBe(0);
    expect(used()).toEqual([`${working} build`]);
    expect(output()).toContain(`${broken} cannot build now: ${LIBCRYPT}`);
  });

  test("the last resort is used only when neither can build, with the reasons", async () => {
    machines["builder-a"] = lacksLibcrypt;
    machines["builder-b"] = offline;
    expect(await run(["build"])).toBe(0);
    expect(used()).toEqual(["last-builder build"]);
    const chosen = lines.find((line) => line.includes("Chose last-builder"));
    expect(chosen).toContain("install libxcrypt-compat");
    expect(chosen).toContain("builder-b cannot build now: ssh could not reach it");
  });

  test("when no machine can build, nothing starts and every reason is given", async () => {
    machines = { "builder-a": lacksLibcrypt, "builder-b": offline, "last-builder": lacksLibcrypt };
    expect(await run(["build"])).toBe(1);
    expect(used()).toEqual([]);
    expect(output()).toContain("No Linux builder can build this release");
    expect(records.read(VERSION)).toBeNull();
  });

  test("a machine that turns out not ready at the start is passed over", async () => {
    machines["builder-b"] = (call) => (call.mode === "build" ? lacksLibcrypt(call) : able(2)(call));
    expect(await run(["build"])).toBe(0);
    expect(used()).toEqual(["builder-b build", "builder-a build"]);
    expect(records.read(VERSION)?.host).toBe("builder-a");
  });

  test("a refusal that is not about the machine does not try the next one", async () => {
    machines["builder-b"] = ({ mode }) =>
      mode === "build"
        ? { output: `${state(2)}[m] commit is not on origin\n`, exitCode: 1 }
        : { output: state(2), exitCode: 0 };
    expect(await run(["build"])).toBe(1);
    expect(used()).toEqual(["builder-b build"]);
    expect(records.read(VERSION)).toBeNull();
  });

  test("check says which machine would build and starts nothing", async () => {
    expect(await run(["check"])).toBe(0);
    expect(used()).toEqual([]);
    expect(output()).toContain("builder-b is ready to build");
    expect(records.read(VERSION)).toBeNull();
  });
});

describe("the machines' names", () => {
  const file = () => path.join(directory, "linux-builders.json");
  const configured = (text: string) => {
    writeFileSync(file(), text);
    return readLinuxBuilders(file());
  };

  test("come from a file on this computer", () => {
    expect(configured(JSON.stringify(BUILDERS))).toEqual(BUILDERS);
    expect(configured('{"preferred":["one"]}')).toEqual({ preferred: ["one"], lastResort: null });
  });

  test.each([
    ["{"],
    ["null"],
    ["{}"],
    ['{"preferred":[]}'],
    ['{"preferred":["-oProxyCommand=x"]}'],
    ['{"preferred":["one","one"]}'],
    ['{"preferred":["one"],"lastResort":"one"}'],
    ['{"preferred":["one"],"lastResort":3}'],
  ])("are refused as %s", (text) => {
    expect(() => configured(text)).toThrow("is not a list of different SSH hosts");
  });

  test("are asked for when there are none, unless a machine is named", async () => {
    runtime.builders = () => readLinuxBuilders(file());
    await expect(run(["build"])).rejects.toThrow("does not exist");
    const message = await run(["check"]).catch((error: Error) => error.message);
    expect(message).toContain(file());
    expect(message).toContain(LINUX_BUILDERS_EXAMPLE);
    expect(message).toContain("--host <ssh-host>");
    expect(calls).toEqual([]);
    expect(await run(["build", "--host", "builder-a"])).toBe(0);
  });

  test("without a last resort, only preferred machines are asked", async () => {
    runtime.builders = () => ({ preferred: ["builder-a"], lastResort: null });
    machines["builder-a"] = lacksLibcrypt;
    expect(await run(["build"])).toBe(1);
    expect(calls.map((call) => call.host)).toEqual(["builder-a"]);
  });
});

describe("a named machine", () => {
  test.each([
    ["--host", ["--host", "last-builder"], {}],
    ["the environment", [], { ORKESTRATOR_RELEASE_LINUX_HOST: "last-builder" }],
  ])("from %s is the only one used", async (_name, flags, env) => {
    expect(await run(["build", ...flags], env)).toBe(0);
    expect(calls.map((call) => call.host)).toEqual(["last-builder"]);
  });

  test("that cannot build stops the command", async () => {
    machines["builder-a"] = lacksLibcrypt;
    expect(await run(["build", "--host", "builder-a"])).toBe(3);
    expect(calls.map((call) => call.host)).toEqual(["builder-a"]);
    expect(records.read(VERSION)).toBeNull();
    expect(await run(["check", "--host", "builder-a"])).toBe(1);
    expect(calls.map((call) => call.host)).toEqual(["builder-a", "builder-a"]);
  });

  test("is checked in the checkout its build would use", async () => {
    remember("builder-a", { checkout: "/srv/ork" });
    machines["builder-a"] = ({ mode, checkout }) =>
      checkout === "/srv/ork"
        ? {
            output: `${state(1, "failed", "a1")}[m] not ready: ${checkout} has uncommitted changes, which are left as they are\n`,
            exitCode: mode === "build" ? 3 : 1,
          }
        : { output: state(1), exitCode: 0 };
    expect(await run(["check", "--host", "builder-a"])).toBe(1);
    expect(await run(["build", "--host", "builder-a"])).toBe(3);
    expect(calls.map((call) => call.checkout)).toEqual(["/srv/ork", "/srv/ork"]);
    // A checkout named now still wins over the remembered one.
    expect(await run(["check", "--host", "builder-a", "--checkout", "~/other"])).toBe(0);
    expect(calls.at(-1)?.checkout).toBe("~/other");
  });

  test("that does not exist leaves no record behind", async () => {
    expect(await run(["build", "--host", "no-such-builder"])).toBe(255);
    expect(records.read(VERSION)).toBeNull();
  });
});

describe("one machine per version", () => {
  const dropped: Machine = ({ mode }) => ({
    output: state(2) + (mode === "build" ? STARTED : ""),
    exitCode: mode === "build" ? 255 : 0,
  });

  test("attach and a retry go back to it, however busy it is by then", async () => {
    machines["builder-b"] = dropped;
    expect(await run(["build"])).toBe(255);
    calls = [];
    machines["builder-b"] = able(99, "running", "a1");
    expect(await run(["attach"])).toBe(0);
    expect(calls.map((call) => call.host)).toEqual(["builder-b"]);
    expect(await run(["build"])).toBe(0);
    expect(new Set(calls.map((call) => call.host))).toEqual(new Set(["builder-b"]));
  });

  test("a named machine is refused while the build runs on another", async () => {
    machines["builder-b"] = dropped;
    await run(["build"]);
    machines["builder-b"] = able(2, "running", "a1");
    calls = [];
    expect(await run(["build", "--host", "builder-a"])).toBe(1);
    expect(used()).toEqual([]);
    expect(output()).toContain(`is running on builder-b; follow it with`);
  });

  test("a named machine is refused while the other cannot be asked", async () => {
    machines["builder-b"] = dropped;
    await run(["build"]);
    machines["builder-b"] = offline;
    calls = [];
    expect(await run(["build", "--host", "builder-a"])).toBe(1);
    expect(used()).toEqual([]);
    expect(output()).toContain(records.file(VERSION));
  });

  test("a named machine takes over once the other's build has ended", async () => {
    machines["builder-b"] = dropped;
    await run(["build"]);
    machines["builder-b"] = able(2, "failed", "a1");
    calls = [];
    expect(await run(["build", "--host", "builder-a"])).toBe(0);
    expect(used()).toEqual(["builder-a build"]);
    expect(records.read(VERSION)?.host).toBe("builder-a");
  });

  test("a connection lost before the start is confirmed keeps the machine", async () => {
    machines["builder-b"] = ({ mode }) => ({
      output: state(2),
      exitCode: mode === "build" ? 255 : 0,
    });
    expect(await run(["build"])).toBe(255);
    expect(records.read(VERSION)).toMatchObject({ host: "builder-b", started: false });
  });

  test("a build another computer started is found on its machine", async () => {
    machines["builder-a"] = able(9, "running", "20301231T000000Z.1");
    expect(await run(["attach"])).toBe(0);
    expect(used()).toEqual(["builder-a attach"]);
    records.remove(VERSION);
    calls = [];
    machines["builder-a"] = ({ mode }) => ({
      output: state(9, "running", "20301231T000000Z.1"),
      exitCode: mode === "build" ? 4 : 0,
    });
    expect(await run(["build"])).toBe(4);
    expect(used()).toEqual(["builder-a build"]);
    expect(records.read(VERSION)).toMatchObject({ host: "builder-a", started: true });
  });

  test("two starts at once use one machine", async () => {
    // Both have their answers before either claims the version.
    const results = await Promise.all([run(["build"]), run(["build", "--host", "builder-a"])]);
    expect(results.sort()).toEqual([0, 1]);
    expect(used()).toHaveLength(1);
    expect(output()).toContain("Another run on this computer is starting");
  });

  test.each([
    ["a first start", null],
    ["a retry of a failed build", { finished: false }],
    ["a retry of a finished build", { finished: true }],
  ])("%s that is still connecting is not displaced", async (_name, known) => {
    if (known) remember("builder-b", known);
    const held = gated(able(2, "failed", "a1"));
    // Without a record the choice is made from the answers, so none may have a build.
    machines["builder-b"] = known ? held.machine : gatedOnly(held, able(2));
    const first = run(["build"]);
    await held.connecting;
    expect(await run(["build", "--host", "builder-a"])).toBe(1);
    expect(await run(["build"])).toBe(1);
    held.open();
    expect(await first).toBe(0);
    expect(used()).toEqual(["builder-b build"]);
    expect(records.read(VERSION)).toMatchObject({ host: "builder-b", finished: true });
  });

  test("a machine that cannot be reached leaves another run's record as it was", async () => {
    const pending = remember("builder-a", { started: false });
    machines["builder-a"] = offline;
    expect(await run(["build"])).toBe(255);
    expect(records.read(VERSION)).toEqual(pending);
  });

  test("a record another run wrote during the connection is kept", async () => {
    remember("builder-a", { started: false });
    machines["builder-a"] = (call) => {
      remember("builder-a", { owner: "another run" });
      return offline(call);
    };
    expect(await run(["build"])).toBe(255);
    expect(records.read(VERSION)).toMatchObject({ owner: "another run", started: true });
  });

  test("another account on the same machine counts as another machine", async () => {
    remember("alice@builder-a");
    machines["alice@builder-a"] = able(2, "running", "a1");
    machines["bob@builder-a"] = able(2);
    expect(await run(["build", "--host", "bob@builder-a"])).toBe(1);
    expect(used()).toEqual([]);
    expect(output()).toContain("is running on alice@builder-a");
    expect(await run(["attach"])).toBe(0);
    expect(used()).toEqual(["alice@builder-a attach"]);
  });

  test("a builder that finds the version claimed by another computer ends the run", async () => {
    // This computer's records know nothing of the other one's build.
    const claimed: Machine = ({ mode }) => ({
      output: `${state(0)}${mode === "build" ? "[m] another build of the version was started by a@b\n" : ""}`,
      exitCode: mode === "build" ? EXIT_CLAIMED : 0,
    });
    machines = { "builder-a": claimed, "builder-b": claimed, "last-builder": claimed };
    expect(await run(["build"])).toBe(EXIT_CLAIMED);
    expect(await run(["build", "--host", "last-builder"])).toBe(EXIT_CLAIMED);
    expect(used()).toEqual(["builder-a build", "last-builder build"]);
    expect(output()).toContain("Another computer or account started this version's build");
    expect(records.read(VERSION)).toBeNull();
  });

  test("a finished version does not hold the next release's check", async () => {
    await run(["build"]);
    expect(records.read(VERSION)).toMatchObject({ host: "builder-b", finished: true });
    machines["builder-b"] = able(9);
    lines = [];
    await run(["check"]);
    expect(output()).toContain("Chose builder-a:");
  });

  test("a failed build does not hold the next release's check", async () => {
    const failed = remember("builder-b");
    machines["builder-b"] = (call) => ({
      ...lacksLibcrypt(call),
      output: state(0, "failed", "a1"),
    });
    expect(await run(["check"])).toBe(0);
    expect(output()).toContain("builder-a is ready to build");
    // A retry of that version still goes back to its machine.
    expect(records.read(VERSION)).toEqual(failed);
  });

  test("a running build does hold the check", async () => {
    remember("builder-b");
    machines["builder-b"] = able(2, "running", "a1");
    expect(await run(["check"])).toBe(0);
    expect(calls.map((call) => call.host)).toEqual(["builder-b"]);
  });

  test("attach without any build says so", async () => {
    expect(await run(["attach"])).toBe(1);
    expect(used()).toEqual([]);
    expect(output()).toContain("start one with build");
  });

  test("an unreadable record stops instead of choosing again", async () => {
    writeFileSync(records.file(VERSION), "{");
    await expect(run(["build"])).rejects.toThrow("is unreadable");
    expect(calls).toEqual([]);
  });

  test("records leave no temporary files", async () => {
    await run(["build"]);
    expect(readdirSync(directory).sort()).toEqual([`${VERSION}.json`, `${VERSION}.lock`]);
  });
});

describe("Tailscale approvals", () => {
  test("no link is shown while a machine can build without one", async () => {
    machines["builder-a"] = wantsApproval("one", able(0));
    expect(await run(["build"])).toBe(0);
    expect(used()).toEqual(["builder-b build"]);
    expect(links).toEqual([]);
    expect(output()).not.toContain("login.tailscale.com");
  });

  test("when every machine wants one, one link for one machine is shown", async () => {
    for (const host of allLinuxBuilders(BUILDERS)) machines[host] = wantsApproval(host, able(1));
    expect(await run(["build"])).toBe(0);
    expect(used()).toEqual(["builder-a build"]);
    expect(links).toEqual(["https://login.tailscale.com/a/builder-a"]);
  });

  test("a preferred machine is asked for before the last resort is used", async () => {
    machines["builder-a"] = lacksLibcrypt;
    machines["builder-b"] = wantsApproval("two", able(1));
    expect(await run(["build"])).toBe(0);
    expect(used()).toEqual(["builder-b build"]);
    expect(links).toHaveLength(1);
  });

  test("no second link follows when the approved machine cannot build", async () => {
    machines["builder-a"] = wantsApproval("one", lacksLibcrypt);
    machines["builder-b"] = wantsApproval("two", able(1));
    expect(await run(["build"])).toBe(0);
    expect(used()).toEqual(["builder-a build", "last-builder build"]);
    expect(links).toHaveLength(1);
  });

  test("a fallback that asks for an approval after all is ended without showing its link", async () => {
    machines["builder-a"] = wantsApproval("one", lacksLibcrypt);
    machines["builder-b"] = offline;
    // Ready when asked; its approval has expired by the time it is used.
    const expired = wantsApproval("last", able(0));
    machines["last-builder"] = (call) => (call.mode === "build" ? expired(call) : able(0)(call));
    expect(await run(["build"])).toBe(1);
    expect(used()).toEqual(["builder-a build", "last-builder build"]);
    expect(links).toEqual(["https://login.tailscale.com/a/one"]);
    expect(output()).not.toContain("login.tailscale.com");
    expect(output()).toContain("run again to ask for the next machine");
    expect(records.read(VERSION)).toBeNull();
  });

  test("what a fallback says after the one link is still shown", async () => {
    machines["builder-a"] = wantsApproval("one", lacksLibcrypt);
    machines["builder-b"] = offline;
    expect(await run(["build"])).toBe(0);
    expect(output()).toContain(STARTED.trim());
  });

  test("no second link follows a retry on the remembered machine", async () => {
    remember("builder-a", { started: false });
    machines["builder-a"] = wantsApproval("one", lacksLibcrypt);
    machines["builder-b"] = wantsApproval("two", able(1));
    expect(await run(["build"])).toBe(0);
    expect(used()).toEqual(["builder-a build", "last-builder build"]);
    expect(links).toEqual(["https://login.tailscale.com/a/one"]);
  });

  test("a link nobody approved ends the run with ssh's 255", async () => {
    machines["builder-a"] = wantsApproval("one", offline);
    machines["builder-b"] = offline;
    expect(await run(["check"])).toBe(255);
    expect(used()).toEqual(["builder-a check"]);
    expect(await run(["build"])).toBe(255);
    expect(records.read(VERSION)).toBeNull();
  });
});
