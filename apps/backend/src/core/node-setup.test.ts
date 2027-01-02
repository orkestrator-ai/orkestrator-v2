import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { nodeSetupSchema } from "@orkestrator/protocol/contract/domains/nodes";
import { nodeSetupWithinBounds } from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";
import type { HostTask, HostUpdateJob } from "@orkestrator/protocol/host-maintenance";
import type { NativeAgentAuthState } from "@orkestrator/protocol/native-agent";
import { Schema } from "effect";

import type { CommandContext } from "./commands/context.js";
import { BackendRuntime } from "./backend-runtime.js";
import { readNodeSetup, readRestartFacts, type NodeSetupSources } from "./node-setup.js";
import { createPlanUsageReader, type PlanUsageReader } from "./plan-usage/index.js";
import { leavePortableWorker } from "./portable-worker-test-support.js";
import { flushMicrotasks } from "./recurring/test-support.js";

const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const DATA = "/home/someone/.config/orkestrator-v2";

let restorePortableWorker = () => {};
beforeEach(() => {
  restorePortableWorker = leavePortableWorker();
});
afterEach(() => restorePortableWorker());

type Verdict = { accepted: boolean; at: number; expiry?: { renewable: boolean } };

function fixture(
  options: {
    enabled?: string[];
    states?: Record<string, NativeAgentAuthState>;
    /** What one new read of a provider's usage endpoint settles. */
    answers?: Record<string, Verdict>;
    known?: Record<string, Verdict>;
    /** The real reader instead of the stand-in above. */
    reader?: PlanUsageReader;
    github?: "accepted" | "rejected" | "unverified";
    global?: Record<string, unknown>;
    runsAs?: CommandContext["runsAs"];
    flavor?: CommandContext["runtimeFlavor"];
    tasks?: HostTask[];
    job?: Partial<HostUpdateJob>;
  } = {},
) {
  const reads: string[] = [];
  const gitHubTokens: string[] = [];
  const verdicts = new Map(Object.entries(options.known ?? {}));
  const runtime = new BackendRuntime({ emit: () => undefined });
  const readPlanUsage = {
    signInVerdict: async (_context: CommandContext, platform: string) => verdicts.get(platform),
    checkSignIn: async (_context: CommandContext, platform: string) => {
      reads.push(platform);
      const answer = options.answers?.[platform];
      if (answer) verdicts.set(platform, answer);
    },
  };
  const context = {
    runsAs: "runsAs" in options ? options.runsAs : "service",
    runtimeFlavor: options.flavor ?? "production",
    runtime: Object.assign(Object.create(runtime) as object, {
      accounts: { readPlanUsage: options.reader ?? readPlanUsage },
      gitHubSignIn: {
        check: async (token: string) => {
          gitHubTokens.push(token);
          const state = options.github ?? "accepted";
          return { state, checkedAt: state === "unverified" ? null : AT };
        },
      },
    }),
    storage: {
      getDataDir: () => DATA,
      loadConfig: async () => ({
        global: { enabledAgentPlatforms: options.enabled ?? ["claude"], ...options.global },
      }),
    },
    hostMaintenance: {
      snapshot: () => ({
        ghChannel: "pinned",
        job: options.job ?? null,
        tasks: Object.fromEntries((options.tasks ?? []).map((task) => [task.kind, task])),
      }),
    },
  } as unknown as CommandContext;
  const sources: Partial<NodeSetupSources> = {
    signInStatus: async (_context, platform) => ({
      state: options.states?.[platform] ?? "signed-in",
      account: { label: "person@example.com" },
    }),
    cursorLoginExpired: async () => false,
    claudeUsesAddedAccount: async () => false,
    gitHubToken: async () => "gho_fixture",
    tools: async () => [
      { name: "claude", pinnedVersion: "2.1.0", source: "managed", installedVersion: "2.1.0" },
      { name: "grok", pinnedVersion: "1.0.0", source: "missing", installedVersion: null },
      { name: "pi", pinnedVersion: "0.9.0", source: "path", installedVersion: null },
      { name: "gh", pinnedVersion: "2.102.0", source: "managed", installedVersion: "2.102.0" },
    ],
    image: async () => ({
      name: "orkestrator:latest",
      present: true,
      compatible: true,
      builtForVersion: "2.40.0",
      olderThanBackend: true,
      reason: "old",
      releaseReference: "ghcr.io/x/y:2.43.0",
      outdatedEnvironments: [{ id: "e1", name: "private name", projectId: "p" }],
    }),
    impact: async () => ({
      workingAgents: 2,
      waitingAgents: 1,
      unknownAgents: 0,
      activePipelines: 1,
      terminals: 3,
      containerTerminals: 2,
      hostServers: 4,
      measuredAt: AT,
    }),
    env: { XDG_CONFIG_HOME: "/home/someone/.config" },
    platform: "linux",
    now: () => NOW,
    uptimeSeconds: () => 3600,
  };
  const read = (overrides: Partial<NodeSetupSources> = {}) =>
    readNodeSetup(context, { ...sources, ...overrides });
  const signInOf = async (platform: string, overrides?: Partial<NodeSetupSources>) =>
    (await read(overrides)).providers!.find((entry) => entry.platform === platform)!.signIn;
  return { read, signInOf, reads, gitHubTokens };
}

const task = (fields: Partial<HostTask>): HostTask => ({
  id: "t1",
  kind: "toolchain-repair",
  state: "failed",
  stage: null,
  error: null,
  result: null,
  startedAt: "2026-12-18T10:00:00.000Z",
  updatedAt: "2026-12-18T10:01:00.000Z",
  completedAt: "2026-12-18T10:01:00.000Z",
  ...fields,
});

describe("how Orkestrator runs", () => {
  test("a service says its unit, since when and the command that restarts it", async () => {
    const { run } = await fixture().read();
    expect(run).toEqual({
      kind: "service",
      unit: "orkestrator-backend.service",
      startedAt: "2026-12-18T11:00:00.000Z",
      restart: "Run: systemctl --user restart orkestrator-backend.service",
    });
  });

  test("a second data folder and macOS get their own service name", async () => {
    const mac = await fixture().read({ platform: "darwin" });
    expect(mac.run.unit).toMatch(/^ai\.orkestrator\.backend-[0-9a-f]{8}$/);
    expect(mac.run.restart).toBe(`Run: launchctl kickstart -k gui/$(id -u)/${mac.run.unit}`);
    const linux = await fixture().read({ env: { XDG_CONFIG_HOME: "/elsewhere" } });
    expect(linux.run.unit).toMatch(/^orkestrator-backend-[0-9a-f]{8}\.service$/);
  });

  test("the app, a portable worker and a hand-started backend each have their own restart", async () => {
    const app = (await fixture({ runsAs: "desktop" }).read()).run;
    expect(app).toMatchObject({ kind: "desktop", unit: null });
    expect(app.restart).toContain("Quit the Orkestrator app");
    const worker = (await fixture().read({ env: { ORKESTRATOR_PORTABLE_WORKER: "1" } })).run;
    expect(worker).toMatchObject({ kind: "portable", unit: null });
    expect(worker.restart).toContain("ork-worker stop");
    expect((await fixture({ runsAs: "manual" }).read()).run).toMatchObject({ kind: "manual" });
    const setup = await fixture({ runsAs: undefined }).read();
    expect(setup.run).toEqual({ kind: null, unit: null, startedAt: null, restart: null });
    expect(setup.unknown).toContain("how it runs");
  });
});

test("what a restart depends on: how it runs, and the way to do it by hand", () => {
  const from = { env: {}, platform: "linux" as const };
  const service = readRestartFacts("service", "/elsewhere", from);
  expect(service?.runsAs).toBe("service");
  expect(service?.byHand).toMatch(
    /^Run: systemctl --user restart orkestrator-backend-[0-9a-f]{8}\.service$/,
  );
  // Inside a worker's container the service manager is not there to help.
  const worker = readRestartFacts("service", "/elsewhere", {
    ...from,
    env: { ORKESTRATOR_PORTABLE_WORKER: "1" },
  });
  expect(worker).toMatchObject({ runsAs: "portable" });
  expect(worker?.byHand).toContain("ork-worker stop");
  expect(readRestartFacts("manual", "/elsewhere", from)).toMatchObject({ runsAs: "manual" });
  expect(readRestartFacts(undefined, "/elsewhere", from)).toBeUndefined();
});

describe("providers", () => {
  test("only the enabled ones are listed, each with where its tool comes from", async () => {
    const { providers, github } = await fixture({
      enabled: ["claude", "grok", "pi", "cursor"],
    }).read();
    expect(Object.fromEntries(providers!.map(({ platform, tool }) => [platform, tool]))).toEqual({
      claude: { state: "managed", version: "2.1.0", pinnedVersion: "2.1.0" },
      cursor: { state: "built-in", version: null, pinnedVersion: null },
      grok: { state: "missing", version: null, pinnedVersion: "1.0.0" },
      pi: { state: "path", version: null, pinnedVersion: "0.9.0" },
    });
    expect(github.tool).toMatchObject({ state: "managed", version: "2.102.0" });
  });

  test("a stored sign-in counts as working only once the provider accepted it", async () => {
    const accepted = fixture({ answers: { claude: { accepted: true, at: NOW - 1000 } } });
    expect(await accepted.signInOf("claude")).toEqual({
      state: "working",
      checkedAt: new Date(NOW - 1000).toISOString(),
    });
    const rejected = fixture({ answers: { claude: { accepted: false, at: NOW } } });
    expect(await rejected.signInOf("claude")).toMatchObject({ state: "expired", checkedAt: AT });
    // No network, a rate limit, or a provider without a free check.
    const unsettled = fixture({ enabled: ["claude", "grok"] });
    for (const platform of ["claude", "grok"])
      expect(await unsettled.signInOf(platform)).toMatchObject({
        state: "not-checked",
        checkedAt: null,
      });
  });

  test("a recent check is used again; an old one is not", async () => {
    const recent = fixture({ known: { claude: { accepted: true, at: NOW - 9 * 60_000 } } });
    expect(await recent.signInOf("claude")).toMatchObject({ state: "working" });
    expect(recent.reads).toEqual([]);
    const old = fixture({ known: { claude: { accepted: true, at: NOW - 11 * 60_000 } } });
    expect(await old.signInOf("claude")).toMatchObject({ state: "not-checked" });
    expect(old.reads).toEqual(["claude"]);
    // A refusal may have been fixed in a terminal since.
    const refused = fixture({
      known: { claude: { accepted: false, at: NOW - 60_000 } },
      answers: { claude: { accepted: true, at: NOW } },
    });
    expect(await refused.signInOf("claude")).toMatchObject({ state: "working" });
  });

  test("signed-out and expired are said as such, without asking the provider", async () => {
    const { signInOf, reads } = fixture({
      enabled: ["codex", "cursor", "antigravity"],
      states: { codex: "signed-out", cursor: "signed-out", antigravity: "needs-auth" },
    });
    expect(await signInOf("codex")).toEqual({ state: "signed-out", checkedAt: AT });
    expect((await signInOf("cursor")).state).toBe("signed-out");
    const expired = await signInOf("cursor", { cursorLoginExpired: async () => true });
    expect(expired.state).toBe("expired");
    expect((await signInOf("antigravity")).state).toBe("expired");
    expect(reads).toEqual([]);
  });

  test("a login past its own expiry says so, without asking the provider", async () => {
    const expired = (renewable: boolean) => ({
      accepted: false,
      at: NOW,
      expiry: { renewable },
    });
    const lapsed = fixture({ known: { claude: expired(false) } });
    expect(await lapsed.signInOf("claude")).toEqual({ state: "expired", checkedAt: AT });
    const renewable = fixture({ known: { claude: expired(true) } });
    expect(await renewable.signInOf("claude")).toEqual({
      state: "not-checked",
      checkedAt: null,
      note: expect.stringContaining("access token has expired. The next agent run renews it"),
    });
    // Claude's login without a refresh token counts as no login once it expired.
    const out = fixture({ states: { claude: "signed-out" }, known: { claude: expired(false) } });
    expect(await out.signInOf("claude")).toEqual({ state: "expired", checkedAt: AT });
    expect([...lapsed.reads, ...renewable.reads, ...out.reads]).toEqual([]);
  });

  test("two reads at once share one provider request and its answer", async () => {
    const answers: Array<(response: Response) => void> = [];
    const asked = Promise.withResolvers<void>();
    const reader = createPlanUsageReader({
      now: () => NOW,
      credentials: { claude: async () => "token" },
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          answers.push(resolve);
          asked.resolve();
        }),
    });
    const bothChecking = Promise.withResolvers<void>();
    const { checkSignIn } = reader;
    let checks = 0;
    reader.checkSignIn = (context, platform) => {
      const checking = checkSignIn(context, platform);
      checks += 1;
      if (checks === 2) bothChecking.resolve();
      return checking;
    };
    const { signInOf } = fixture({ reader });
    const both = Promise.all([signInOf("claude"), signInOf("claude")]);
    await Promise.all([asked.promise, bothChecking.promise]);
    // The later check only has its stored login left to read, which settles in
    // microtasks; a request of its own would have been made by then.
    await flushMicrotasks();
    expect(answers).toHaveLength(1);
    answers[0]!(Response.json({ five_hour: { utilization: 1 } }));
    const working = { state: "working", checkedAt: AT };
    expect(await both).toEqual([working, working]);
  });

  test("a replaced login is checked itself, not vouched for by the one before", async () => {
    let token = "first";
    const asked: string[] = [];
    const reader = createPlanUsageReader({
      now: () => NOW,
      credentials: { claude: async () => token },
      fetchImpl: async (_url, init) => {
        const sent = new Headers(init?.headers).get("authorization")!;
        asked.push(sent);
        return sent === "Bearer first"
          ? Response.json({ five_hour: { utilization: 1 } })
          : new Response(null, { status: 401 });
      },
    });
    const { signInOf } = fixture({ reader });
    expect((await signInOf("claude")).state).toBe("working");
    expect((await signInOf("claude")).state).toBe("working");
    token = "second";
    expect((await signInOf("claude")).state).toBe("expired");
    expect(asked).toEqual(["Bearer first", "Bearer second"]);
  });

  test("a login from the environment is not vouched for by the stored one", async () => {
    const env = { ANTHROPIC_API_KEY: "sk-ant-fixture" };
    const host = fixture({ known: { claude: { accepted: true, at: NOW } } });
    expect(await host.signInOf("claude", { env })).toMatchObject({ state: "not-checked" });
    // An added account's own login wins over the environment.
    const added = { env, claudeUsesAddedAccount: async () => true };
    expect(await host.signInOf("claude", added)).toMatchObject({ state: "working" });
  });
});

describe("GitHub", () => {
  test("says what github.com answered, for gh's login and for a saved token", async () => {
    expect((await fixture().read()).github).toMatchObject({
      credential: "gh",
      signIn: { state: "working", checkedAt: AT },
    });
    const pat = fixture({ github: "rejected", global: { useHostGitHubCredentials: false } });
    expect((await pat.read()).github).toMatchObject({
      credential: "token",
      signIn: { state: "expired", checkedAt: AT },
    });
    expect((await fixture({ github: "unverified" }).read()).github.signIn).toMatchObject({
      state: "not-checked",
      checkedAt: null,
    });
  });

  test("no login is signed out; a login that could not be read is unknown", async () => {
    const { read, gitHubTokens } = fixture();
    const out = await read({ gitHubToken: async () => undefined });
    expect(out.github.signIn).toEqual({ state: "signed-out", checkedAt: AT });
    const unread = await read({
      gitHubToken: async () => {
        throw new Error("gho_secret");
      },
    });
    expect(unread.github.signIn.state).toBe("unknown");
    expect(unread.unknown).toContain("github sign-in");
    const isolated = fixture({ flavor: "agent-test" });
    expect((await isolated.read()).github.signIn.state).toBe("not-checked");
    expect([...gitHubTokens, ...isolated.gitHubTokens]).toEqual([]);
  });
});

describe("tasks, image and restart", () => {
  test("a failed task names its cause and never repeats what a command printed", async () => {
    const causes: Array<[string, string]> = [
      ["tar: /home/someone/.x/gh: Cannot write: No space left on device", "The disk is full."],
      ["Download failed with HTTP 503", "The server answered HTTP 503."],
      ["Cannot connect to the Docker daemon at unix:///Users/someone/d.sock", "Docker is not"],
      ["EACCES: permission denied, mkdir '/home/someone/x'", "Access was refused."],
      ["gh 2.103.0 failed its checksum", "integrity check"],
      ["person@example.com gho_secret broke /home/someone", "not one of the known ones"],
    ];
    for (const [error, expected] of causes) {
      const { tasks } = await fixture({ tasks: [task({ error })] }).read();
      expect(tasks![0]!.error).toContain(expected);
      expect(JSON.stringify(tasks)).not.toMatch(/someone|example|gho_|Cannot write/);
    }
  });

  test("running and finished tasks and an update are listed, newest first", async () => {
    const { tasks } = await fixture({
      tasks: [
        task({ state: "succeeded", result: { restartRequired: true } }),
        task({
          kind: "gh-update",
          state: "running",
          stage: "Installing gh 2.103.0 into /home/someone/x",
          startedAt: "2026-12-18T11:00:00.000Z",
          completedAt: null,
        }),
      ],
      job: {
        state: "failed",
        targetVersion: "2.43.0",
        error: "2.43.0 did not start, so the host went back to 2.42.0",
        requestedAt: "2026-12-18T11:30:00.000Z",
        completedAt: AT,
      },
    }).read();
    expect(tasks).toMatchObject([
      {
        kind: "orkestrator-update",
        state: "failed",
        version: "2.43.0",
        error: "The new version did not stay running.",
      },
      { kind: "gh-update", state: "running", stage: "Installing gh 2.103.0 into [path]" },
      { kind: "toolchain-repair", state: "succeeded", error: null, needsRestart: true },
    ]);
  });

  test("the image and what a restart interrupts are counts, without environment names", async () => {
    const setup = await fixture().read();
    expect(setup.image).toEqual({
      state: "outdated",
      name: "orkestrator:latest",
      builtForVersion: "2.40.0",
      olderThanBackend: true,
      outdatedEnvironments: 1,
    });
    // Of three terminals, the two in containers only lose their connection.
    expect(setup.restartInterrupts).toEqual({
      workingAgents: 2,
      waitingAgents: 1,
      unknownAgents: 0,
      activePipelines: 1,
      hostShellsEnded: 1,
      containerShellsDetached: 2,
      hostServers: 4,
    });
    expect((await fixture().read({ image: async () => null })).image.state).toBe("no-docker");
  });
});

test("each probe that hangs or fails leaves only its own field unknown, in time", async () => {
  const never = () => new Promise<never>(() => undefined);
  const started = performance.now();
  const setup = await fixture({ enabled: ["claude", "codex"] }).read({
    probeMs: 50,
    tools: never,
    image: never,
    impact: async () => {
      throw new Error("/home/someone");
    },
    gitHubToken: never,
    signInStatus: async (_context, platform) =>
      platform === "claude" ? never() : { state: "signed-out" },
  });
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(setup.run.kind).toBe("service");
  expect(setup.providers).toMatchObject([
    { platform: "claude", tool: { state: "unknown" }, signIn: { state: "unknown" } },
    { platform: "codex", tool: { state: "unknown" }, signIn: { state: "signed-out" } },
  ]);
  expect(setup.image.state).toBe("unknown");
  expect(setup.restartInterrupts).toBeNull();
  expect(setup.unknown).toEqual([
    "tools",
    "claude sign-in",
    "github sign-in",
    "container image",
    "what a restart would interrupt",
  ]);
});

test("the answer holds no account, token, path or user name, and fits its contract", async () => {
  const setup = await fixture({
    enabled: ["claude", "codex", "cursor", "grok", "opencode", "pi", "antigravity"],
    tasks: [task({ error: "gho_secret /home/someone person@example.com" })],
  }).read();
  expect(JSON.stringify(setup)).not.toMatch(/someone|example\.com|gho_|private name/);
  expect(setup.providers).toHaveLength(7);
  expect(Schema.decodeUnknownSync(nodeSetupSchema)(setup)).toEqual(setup);
  expect(nodeSetupWithinBounds(setup)).toBe(true);
});
