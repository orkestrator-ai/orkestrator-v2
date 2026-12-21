import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { CommandContext } from "../commands/context.js";
import { ContainerLoginFileWatcher } from "./login-file-watcher.js";
import type { Environment } from "../models.js";

const savedHostHome = process.env.ORKESTRATOR_AGENT_TEST_HOST_HOME;
const savedHome = process.env.HOME;
const savedDataHome = process.env.XDG_DATA_HOME;
let root: string;

function environment(id: string, overrides: Partial<Environment> = {}): Environment {
  return { id, containerId: `container-${id}`, status: "running", ...overrides } as Environment;
}

function harness(options: {
  environments: Environment[];
  leaseHeld?: boolean;
  renewOpenCodeLogins?: () => Promise<unknown>;
}) {
  const synced: string[] = [];
  const hooks: { afterSync?: () => void | string } = {};
  const context = {
    runtimeFlavor: "agent-test",
    credentialSources: new Set(["grok", "opencode", "pi"]),
    registryWriterLease:
      options.leaseHeld === undefined ? undefined : { isHeld: () => options.leaseHeld },
    storage: {
      loadConfig: async () => ({
        global: { enabledAgentPlatforms: ["grok", "opencode", "pi"] },
      }),
      loadEnvironments: async () => options.environments,
    },
  } as unknown as CommandContext;
  const scheduled: Array<() => void> = [];
  const watcher = new ContainerLoginFileWatcher(context, {
    ...(options.renewOpenCodeLogins ? { renewOpenCodeLogins: options.renewOpenCodeLogins } : {}),
    syncContainer: async (provider, containerId) => {
      synced.push(`${provider}:${containerId}`);
      return hooks.afterSync?.();
    },
    timers: {
      setTimeout: (callback) => {
        scheduled.push(callback);
        return scheduled.length;
      },
      clearTimeout: () => undefined,
    },
  });
  return { watcher, synced, scheduled, hooks, context };
}

// An agent-test profile's Grok login is its own snapshot in its isolated HOME.
const grokAuth = () => path.join(root, "profile-home", ".grok", "auth.json");
const piAuth = () => path.join(root, "host-home", ".pi", "agent", "auth.json");
const openCodeAuth = () => path.join(root, "host-data", "opencode", "auth.json");

async function write(file: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // A new inode each time, as the CLIs' rename does.
  await fs.writeFile(`${file}.tmp`, contents);
  await fs.rename(`${file}.tmp`, file);
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "ork-login-watch-")));
  process.env.ORKESTRATOR_AGENT_TEST_HOST_HOME = path.join(root, "host-home");
  process.env.HOME = path.join(root, "profile-home");
  process.env.XDG_DATA_HOME = path.join(root, "host-data");
});

afterEach(async () => {
  if (savedHostHome === undefined) delete process.env.ORKESTRATOR_AGENT_TEST_HOST_HOME;
  else process.env.ORKESTRATOR_AGENT_TEST_HOST_HOME = savedHostHome;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = savedDataHome;
  await fs.rm(root, { recursive: true, force: true });
});

describe("ContainerLoginFileWatcher", () => {
  test("pushes a changed host file to every running container that may receive it", async () => {
    const run = harness({
      environments: [
        environment("a"),
        environment("stopped", { status: "stopped" } as Partial<Environment>),
        environment("revoked", { revokedInputProviders: ["grok"] }),
        environment("local", { containerId: null } as Partial<Environment>),
        environment("b"),
      ],
    });
    // Initial absence still reconciles imported Grok logins.
    expect(await run.watcher.tick()).toEqual(["grok"]);
    run.synced.length = 0;
    await write(grokAuth(), "{}");
    expect(await run.watcher.tick()).toEqual(["grok"]);
    expect(run.synced).toEqual(["grok:container-a", "grok:container-b"]);
    // Unchanged: nothing is read or pushed.
    run.synced.length = 0;
    expect(await run.watcher.tick()).toEqual([]);
    expect(run.synced).toEqual([]);
    // A renewal and a second provider in one pass; the revoked container still
    // gets Pi.
    await write(grokAuth(), '{"renewed":{}}');
    await write(piAuth(), "{}");
    expect(await run.watcher.tick()).toEqual(["grok", "pi"]);
    expect(run.synced).toEqual([
      "grok:container-a",
      "grok:container-b",
      "pi:container-a",
      "pi:container-revoked",
      "pi:container-b",
    ]);
  });

  test("renews OpenCode's file from the 2.x store before fingerprinting it, in the same pass", async () => {
    let renewals = 0;
    const run = harness({
      environments: [environment("a")],
      renewOpenCodeLogins: async () => {
        renewals += 1;
        // A refresh 2.x made lands in the file containers are handed.
        if (renewals === 2) await write(openCodeAuth(), '{"openai":{"renewed":true}}');
      },
    });
    await write(openCodeAuth(), "{}");
    await write(grokAuth(), "{}");
    await run.watcher.tick();
    run.synced.length = 0;
    expect(await run.watcher.tick()).toEqual(["opencode"]);
    expect(run.synced).toEqual(["opencode:container-a"]);
    expect(renewals).toBe(2);
  });

  test("a failed OpenCode renewal still delivers every file", async () => {
    const run = harness({
      environments: [environment("a")],
      renewOpenCodeLogins: async () => {
        throw new Error("host server went away");
      },
    });
    await write(openCodeAuth(), "{}");
    expect(await run.watcher.tick()).toContain("opencode");
    expect(run.synced).toContain("opencode:container-a");
  });

  test("a host file that disappears is pushed too, so a sign-out reaches containers", async () => {
    const run = harness({ environments: [environment("a")] });
    await write(grokAuth(), "{}");
    await run.watcher.tick();
    run.synced.length = 0;
    await fs.rm(grokAuth());
    expect(await run.watcher.tick()).toEqual(["grok"]);
    expect(run.synced).toEqual(["grok:container-a"]);
  });

  test("with no running container a pass loads no config and renews nothing", async () => {
    let renewals = 0;
    const run = harness({
      environments: [
        environment("stopped", { status: "stopped" } as Partial<Environment>),
        environment("local", { containerId: null } as Partial<Environment>),
      ],
      renewOpenCodeLogins: async () => {
        renewals += 1;
      },
    });
    const reads = { config: 0, environments: 0, snapshots: 0 };
    const storage = run.context.storage as unknown as Record<string, () => Promise<unknown>>;
    const loadConfig = storage.loadConfig!;
    const loadEnvironments = storage.loadEnvironments!;
    storage.loadConfig = () => {
      reads.config += 1;
      return loadConfig();
    };
    storage.loadEnvironments = () => {
      reads.environments += 1;
      return loadEnvironments();
    };
    storage.readEnvironmentsSnapshot = () => {
      reads.snapshots += 1;
      return loadEnvironments();
    };
    await write(grokAuth(), "{}");
    await write(openCodeAuth(), "{}");
    expect(await run.watcher.tick()).toEqual([]);
    expect(await run.watcher.tick()).toEqual([]);
    expect(reads).toEqual({ config: 0, environments: 0, snapshots: 2 });
    expect(renewals).toBe(0);
    expect(run.synced).toEqual([]);
  });

  test("the first running pass after idle renews and redelivers every provider", async () => {
    const target = environment("a");
    let renewals = 0;
    const run = harness({
      environments: [target],
      renewOpenCodeLogins: async () => {
        renewals += 1;
      },
    });
    for (const file of [grokAuth(), openCodeAuth(), piAuth()]) await write(file, "{}");
    const providers: Array<"grok" | "opencode" | "pi"> = ["grok", "opencode", "pi"];
    expect(await run.watcher.tick()).toEqual(providers);
    run.synced.length = 0;

    target.status = "stopped";
    expect(await run.watcher.tick()).toEqual([]);
    expect(renewals).toBe(1);
    expect(run.synced).toEqual([]);

    target.status = "running";
    expect(await run.watcher.tick()).toEqual(providers);
    expect(renewals).toBe(2);
    expect(run.synced).toEqual(providers.map((provider) => `${provider}:container-a`));
  });

  test("a backend without the writer lease leaves containers to the writer", async () => {
    const run = harness({ environments: [environment("a")], leaseHeld: false });
    await write(grokAuth(), "{}");
    expect(await run.watcher.tick()).toEqual([]);
    expect(run.synced).toEqual([]);
  });

  test("retries only failed targets for an unchanged file", async () => {
    const run = harness({ environments: [environment("a"), environment("b")] });
    await write(grokAuth(), "{}");
    let attempts = 0;
    run.hooks.afterSync = () => {
      if (++attempts === 1) throw new Error("temporary transport failure");
    };
    await run.watcher.tick();
    run.synced.length = 0;
    expect(await run.watcher.tick()).toEqual(["grok"]);
    expect(run.synced).toEqual(["grok:container-a"]);
    expect(await run.watcher.tick()).toEqual([]);
  });

  test("failed and skipped outcomes stay pending, and a storage failure loses no delivery", async () => {
    const run = harness({ environments: [environment("a")] });
    await write(grokAuth(), "{}");
    for (const outcome of ["failed", "skipped"]) {
      run.hooks.afterSync = () => outcome;
      expect(await run.watcher.tick()).toEqual(["grok"]);
    }
    run.hooks.afterSync = undefined;
    expect(await run.watcher.tick()).toEqual(["grok"]);
    expect(await run.watcher.tick()).toEqual([]);
    const { watcher, synced, context } = harness({ environments: [environment("b")] });
    // Fingerprints must not be acknowledged before config/storage is readable.
    const load = context.storage.loadConfig;
    context.storage.loadConfig = async () => {
      throw new Error("storage unavailable");
    };
    await watcher.tick();
    context.storage.loadConfig = load;
    expect(await watcher.tick()).toEqual(["grok"]);
    expect(synced).toEqual(["grok:container-b"]);
  });

  test("initial absence reaches existing containers and newly running targets reconcile unchanged files", async () => {
    const environments = [environment("a")];
    const run = harness({ environments });
    expect(await run.watcher.tick()).toEqual(["grok"]);
    expect(run.synced).toEqual(["grok:container-a"]);
    environments.push(environment("b"));
    run.synced.length = 0;
    await run.watcher.tick();
    expect(run.synced).toEqual(["grok:container-b"]);
  });

  test("stop cancels the schedule and cuts a pass short before its next container", async () => {
    const run = harness({ environments: [environment("a"), environment("b")] });
    run.watcher.start();
    expect(run.scheduled).toHaveLength(1);
    await write(grokAuth(), "{}");
    run.hooks.afterSync = () => run.watcher.stop();
    run.scheduled[0]!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(run.synced).toEqual(["grok:container-a"]);
    // Stopped: the finished pass schedules nothing more.
    expect(run.scheduled).toHaveLength(1);
  });
});

describe("Codex delivery", () => {
  function codexHarness(environments: Environment[]) {
    const delivered: string[] = [];
    const state = {
      snapshot: {
        home: "/host/.codex",
        marker: "default",
        auth: "login-1",
        fingerprint: "fp-1",
      } as
        { home: string; marker: string; auth: string | undefined; fingerprint: string } | undefined,
      // Per container: what delivery answers (true acknowledges).
      answer: new Map<string, boolean | "throw">(),
      onDeliver: undefined as (() => void) | undefined,
    };
    const context = {
      runtimeFlavor: "production",
      storage: {
        loadConfig: async () => ({ global: { enabledAgentPlatforms: ["codex"] } }),
        loadEnvironments: async () => environments,
      },
    } as unknown as CommandContext;
    const watcher = new ContainerLoginFileWatcher(context, {
      codexSnapshot: async () => state.snapshot,
      deliverCodex: async (env, snapshot) => {
        delivered.push(`${env.containerId}:${snapshot.fingerprint}`);
        state.onDeliver?.();
        const answer = state.answer.get(env.containerId!) ?? true;
        if (answer === "throw") throw new Error("docker unavailable");
        return answer;
      },
      syncContainer: async () => "skipped",
      renewOpenCodeLogins: async () => undefined,
      fingerprint: async () => "absent",
      timers: { setTimeout: () => 0, clearTimeout: () => undefined },
    });
    return { watcher, delivered, state };
  }

  test("each container receives a snapshot once, and again when it changes", async () => {
    const { watcher, delivered, state } = codexHarness([environment("a"), environment("b")]);
    await watcher.tick();
    expect(delivered).toEqual(["container-a:fp-1", "container-b:fp-1"]);
    await watcher.tick();
    expect(delivered).toHaveLength(2);
    state.snapshot = {
      home: "/host/.codex",
      marker: "default",
      auth: "login-2",
      fingerprint: "fp-2",
    };
    await watcher.tick();
    expect(delivered.slice(2)).toEqual(["container-a:fp-2", "container-b:fp-2"]);
  });

  test("a busy or failed target stays pending while its sibling is acknowledged", async () => {
    const { watcher, delivered, state } = codexHarness([environment("a"), environment("b")]);
    state.answer.set("container-a", false);
    state.answer.set("container-b", "throw");
    await watcher.tick();
    expect(delivered).toEqual(["container-a:fp-1", "container-b:fp-1"]);
    state.answer.delete("container-b");
    await watcher.tick();
    // Both were retried; b now acknowledges.
    expect(delivered.slice(2)).toEqual(["container-a:fp-1", "container-b:fp-1"]);
    state.answer.delete("container-a");
    await watcher.tick();
    expect(delivered.slice(4)).toEqual(["container-a:fp-1"]);
    await watcher.tick();
    expect(delivered).toHaveLength(5);
  });

  test("revoking Codex forgets the acknowledgement, so restoring it delivers again", async () => {
    const env = environment("a");
    const { watcher, delivered } = codexHarness([env]);
    await watcher.tick();
    expect(delivered).toEqual(["container-a:fp-1"]);
    env.revokedInputProviders = ["codex"];
    await watcher.tick();
    expect(delivered).toHaveLength(1);
    env.revokedInputProviders = [];
    await watcher.tick();
    expect(delivered).toEqual(["container-a:fp-1", "container-a:fp-1"]);
  });

  test("a host sign-out is delivered as a snapshot of its own", async () => {
    const { watcher, delivered, state } = codexHarness([environment("a")]);
    await watcher.tick();
    state.snapshot = {
      home: "/host/.codex",
      marker: "default",
      auth: undefined,
      fingerprint: "out",
    };
    await watcher.tick();
    expect(delivered).toEqual(["container-a:fp-1", "container-a:out"]);
  });

  test("no snapshot (an unreadable source) delivers nothing and acknowledges nothing", async () => {
    const { watcher, delivered, state } = codexHarness([environment("a")]);
    state.snapshot = undefined;
    await watcher.tick();
    expect(delivered).toEqual([]);
    state.snapshot = { home: "/host/.codex", marker: "default", auth: "x", fingerprint: "fp-1" };
    await watcher.tick();
    expect(delivered).toEqual(["container-a:fp-1"]);
  });

  test("stopping the watcher ends a pass before its next container", async () => {
    const { watcher, delivered, state } = codexHarness([environment("a"), environment("b")]);
    watcher.start();
    state.onDeliver = () => watcher.stop();
    await watcher.tick();
    expect(delivered).toEqual(["container-a:fp-1"]);
  });
});
