import { expect, test } from "bun:test";
import { registrarFrom } from "../commands/registry-contracts.js";
import { TmuxBackend } from "./backend.js";
import { registerTmuxBackendCommands } from "./commands.js";
import { TmuxSession, TmuxSessionManager } from "./session-manager.js";
import type { CommandContext, CommandHandler, ExecOutput } from "./shared.js";

const commands = new Map<string, CommandHandler>();
registerTmuxBackendCommands(registrarFrom((name, handler) => commands.set(name, handler)));
const start = commands.get("claude_tmux_start")!;
const measure = process.env.ORK_BENCH_TMUX_PROBES === "1";
const ok = { status: 0, stdout: "", stderr: "" };

type Launch = {
  environment?: string;
  generation?: string;
  executable?: string;
  config?: string;
  resume?: string;
};

// The experiment lives at the exec boundary. The command, mutex, hook installer,
// session capability checks and launch command construction are production code.
// The sharing key below is the fixture's own hypothetical design; `config` in
// particular never reaches production code.
function fixture(share: boolean) {
  const sessions = new TmuxSessionManager();
  const context = {
    storage: {
      getEnvironment: async (id: string) =>
        id === "container-own-list"
          ? {
              id,
              environmentType: "containerized",
              claudeModelCatalog: {
                models: [{ id: "default", resolvedModel: "claude-opus-5-5" }],
                fetchedAt: new Date(0).toISOString(),
              },
            }
          : { id },
      getAgentModelCatalogCache: async () => ({
        schemaVersion: 1,
        claude: { models: [{ id: "default", resolvedModel: "claude-opus-5-6" }] },
      }),
    },
    runtime: {
      environments: { fence: { beginAgentWork: () => () => {}, assertNotMoving() {} } },
      tmux: { sessions, persistEnvironmentActivity: async () => {} },
    },
    emit() {},
  } as unknown as CommandContext;
  const pending = new Map<string, Promise<ExecOutput>>();
  const counts = { which: 0, executable: 0, version: 0, help: 0 };
  const files = new Map<string, string>();
  const launches: string[] = [];
  const state = {
    help: "--session-id --resume --settings",
    failure: "none",
    hooks: 0,
    polls: 0,
    liveness: 0,
  };
  let nextTab = 0;

  async function read(kind: keyof typeof counts): Promise<ExecOutput> {
    counts[kind]++;
    if (measure) await Bun.sleep(5);
    else await new Promise<void>((resolve) => setImmediate(resolve));
    if (kind === "version" && state.failure === "throw") throw new Error("fixture spawn failed");
    if (kind === "version" && (state.failure === "exit" || state.failure === "once")) {
      if (state.failure === "once") state.failure = "none";
      return { ...ok, status: 1 };
    }
    return { ...ok, stdout: kind === "help" ? state.help : "/fixture/tmux" };
  }

  function tab({
    environment = "env",
    generation = "runtime-1",
    executable = "/fixture/claude",
    config = "default",
    resume,
  }: Launch = {}) {
    const id = "tab-" + nextTab++;
    const backend = TmuxBackend.container(generation);
    let alive = false;
    backend.ensureDir = async () => {};
    backend.readFile = async (path) => files.get(path);
    backend.writeFile = async (path, data) => {
      files.set(path, data);
    };
    backend.exec = async (args, stdin, timeout, options) => {
      const [command, flag] = args;
      const kind =
        command === "which"
          ? "which"
          : command === "test" && flag === "-x"
            ? "executable"
            : flag === "--version"
              ? "version"
              : flag === "--help"
                ? "help"
                : undefined;
      if (kind) {
        if (!share) return read(kind);
        const key = JSON.stringify([
          environment,
          generation,
          executable,
          config,
          args,
          stdin,
          timeout,
          options,
        ]);
        const existing = pending.get(key);
        if (existing) return existing;
        const probe = read(kind).finally(() => pending.delete(key));
        pending.set(key, probe);
        return probe;
      }
      if (command === "chmod") state.hooks++;
      else if (command === "tmux" && flag === "has-session") {
        state.liveness++;
        return { ...ok, status: alive ? 0 : 1 };
      } else if (command === "tmux" && flag === "new-session") {
        launches.push(args.at(-1)!);
        alive = true;
      } else if (
        command !== "bash" &&
        flag !== "set-option" &&
        !args.includes("--thinking-display")
      ) {
        throw new Error("unexpected fixture command " + command);
      }
      return ok;
    };
    const session = new TmuxSession(environment, id, backend, "/fixture", resume, executable);
    // Count background handoffs without starting long-lived pollers in a benchmark.
    session["spawnPollLoop"] = () => {
      state.polls++;
    };
    sessions.insert(environment, id, session);
    return {
      run: async () =>
        start({ environmentId: environment, tabId: id, resumeSessionId: resume }, context),
      unlocked: () =>
        session.startAfterHooksInstalled(context, undefined, undefined, undefined, undefined),
      hooksInstalled: () =>
        files
          .get(session.workspaceHookPaths.claudeSettings)
          ?.includes(session.workspaceHookPaths.script),
      alive: () => session.tmuxAlive(),
      disconnect: () => {
        alive = false;
      },
    };
  }
  return { tab, counts, launches, state, pending };
}

test("Default names the model of the environment's own Claude list", async () => {
  const f = fixture(false);
  await f.tab({ environment: "container-own-list" }).run();
  await f.tab().run();
  expect(f.launches[0]).toContain("claude-opus-5-5");
  expect(f.launches[1]).toContain("claude-opus-5-6");
});

const probes = (n: number) => ({ which: n, executable: n, version: n, help: n });

test("simultaneous start commands under the environment install lock", async () => {
  for (const size of [1, 4]) {
    for (const fail of [false, true]) {
      const samples = [[], []] as [number[], number[]];
      for (let round = 0; round < (measure ? 11 : 1); round++) {
        for (const share of round % 2 ? [true, false] : [false, true]) {
          const f = fixture(share);
          if (fail) f.state.failure = "exit";
          const tabs = Array.from({ length: size }, (_, i) =>
            f.tab(i % 2 ? { resume: crypto.randomUUID() } : {}),
          );
          const before = performance.now();
          const results = await Promise.allSettled(tabs.map((t) => t.run()));
          samples[Number(share)]!.push(performance.now() - before);
          expect(f.counts).toEqual({ ...probes(size), help: fail ? 0 : size });
          expect(f.pending.size).toBe(0);
          expect(f.state.hooks).toBe(size);
          expect(tabs[0]!.hooksInstalled()).toBe(true);
          expect(f.state.polls).toBe(fail ? 0 : size);
          expect(f.state.liveness).toBe(fail ? 0 : size * 2);
          for (const [i, result] of results.entries()) {
            if (fail) {
              expect(result).toMatchObject({
                status: "rejected",
                reason: { message: "claude CLI not found in this environment." },
              });
            } else {
              expect(result).toMatchObject({
                status: "fulfilled",
                value: {
                  running: true,
                  permission_mode: "bypassPermissions",
                  resumed: Boolean(i % 2),
                },
              });
              expect(f.launches[i]).toContain(
                "--dangerously-skip-permissions " + (i % 2 ? "--resume" : "--session-id"),
              );
              // Default names the catalogue's model; a resumed session keeps its own.
              expect(f.launches[i]!.includes("claude-opus-5-6")).toBe(i % 2 === 0);
            }
          }
          if (fail) {
            f.state.failure = "none";
            expect(await tabs[0]!.run()).toMatchObject({ running: true });
            expect(f.counts).toEqual({ ...probes(size + 1), help: 1 });
          } else {
            tabs[0]!.disconnect();
            expect(await tabs[0]!.alive()).toBe(false);
            if (size > 1) expect(await tabs[1]!.alive()).toBe(true);
          }
        }
      }
      if (measure)
        process.stdout.write(
          JSON.stringify({
            size,
            fail,
            readsPerMode: size * (fail ? 3 : 4),
            baselineAndSharedMedianMs: samples.map((values) => values.sort((a, b) => a - b)[5]),
          }) + "\n",
        );
    }
  }
}, 15000);

// Harness checks, not production evidence. No production code shares probes:
// the sharing map and its key exist only in this fixture, so the next two tests
// show what a hypothetical sharing layer would save and that the production
// capability checks and error paths stay per tab behind it. They cannot show
// that a production key is correct or that production drops failed probes. If
// sharing is ever adopted, test its keying (environment, runtime generation,
// executable, effective configuration) and its no-persistence-on-failure rule
// against the production implementation instead of this fixture.
test("unlocked positive control shares only matching reads, with tab-local resume checks", async () => {
  for (const share of [false, true]) {
    const f = fixture(share);
    f.state.help = "--session-id";
    const resumed = f.tab({ resume: crypto.randomUUID() });
    const results = await Promise.allSettled([resumed.unlocked(), f.tab().unlocked()]);
    expect(results[0]).toMatchObject({
      status: "rejected",
      reason: {
        message:
          "Installed claude CLI does not support --resume. Upgrade to a newer Claude Code version to use the resume-session feature.",
      },
    });
    expect(results[1].status).toBe("fulfilled");
    expect(f.counts).toEqual(probes(share ? 1 : 2));
    expect(f.launches).toHaveLength(1);
    expect(f.launches[0]).toContain("--session-id");
    f.state.help += " --resume";
    await resumed.unlocked();
    expect(f.launches[1]).toContain("--resume");
    expect(f.counts).toEqual(probes(share ? 2 : 3));
  }
});

test("shared spawn rejection drains before retry", async () => {
  const f = fixture(true);
  f.state.failure = "throw";
  const tabs = [f.tab(), f.tab()];
  for (const result of await Promise.allSettled(tabs.map((t) => t.unlocked()))) {
    expect(result).toMatchObject({
      status: "rejected",
      reason: { message: "fixture spawn failed" },
    });
  }
  expect(f.pending.size).toBe(0);
  expect(f.counts).toEqual({ ...probes(1), help: 0 });
  f.state.failure = "none";
  await Promise.all(tabs.map((t) => t.unlocked()));
  expect(f.counts).toEqual({ ...probes(2), help: 1 });
});

test("a transient failure leaves the queued tab and retry independent", async () => {
  for (const share of [false, true]) {
    const f = fixture(share);
    f.state.failure = "once";
    const first = f.tab();
    const results = await Promise.allSettled([first.run(), f.tab().run()]);
    expect(results[0]).toMatchObject({
      status: "rejected",
      reason: { message: "claude CLI not found in this environment." },
    });
    expect(results[1]).toMatchObject({ status: "fulfilled", value: { running: true } });
    expect(await first.run()).toMatchObject({ running: true });
    expect(f.counts).toEqual({ ...probes(3), help: 2 });
  }
});
