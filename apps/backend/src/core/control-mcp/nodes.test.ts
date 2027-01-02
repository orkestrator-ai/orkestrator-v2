import { describe, expect, spyOn, test } from "bun:test";

import type { NodeStatus } from "@orkestrator/protocol/command-nodes";
import { COORDINATOR_CONTEXT_CLOSE_TAG } from "@orkestrator/protocol/coordinator";

import { unknownCommand } from "@orkestrator/protocol/contract/errors";
import type {
  BusyProcess,
  MachineCondition,
  NodeSetup,
} from "@orkestrator/protocol/contract/domains/nodes";

import {
  composeNodeSetup,
  NodeInvalidResponseError,
  NodeOutcomeUnknownError,
  NodeUnavailableError,
} from "../nodes/index.js";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { readMachineDiagnostics } from "./node-diagnostics-read.js";
import { NODE_TOOL_CAPABILITIES, registerNodeTools } from "./nodes.js";
import { coordinatorNodeContext } from "../nodes/node-context.js";
import { NodeMailCollector } from "../nodes/node-mail-collector.js";

type Handler = (
  input: Record<string, unknown>,
) => Promise<{ structuredContent: Record<string, unknown> }>;

const commandStatus: NodeStatus = {
  nodeId: "bk_self" as never,
  mode: "command",
  registrationEnabled: true,
  controllers: [],
  detachedControllers: [],
  suspendedSubordinateCount: 0,
};

function harness(
  options: {
    status?: NodeStatus;
    leafProjects?: Array<Record<string, unknown>>;
    diagnostics?: Record<string, unknown>;
    diagnosticsError?: unknown;
    /** What a leaf answers the commands Settings reads, for one without the setup part. */
    older?: Record<string, unknown>;
    machineNeeds?: unknown;
    diagnosticsTimeoutMs?: number;
  } = {},
) {
  const tools = new Map<string, Handler>();
  const descriptions = new Map<string, string>();
  const server = {
    registerTool(name: string, config: { description: string }, handler: Handler) {
      descriptions.set(name, config.description);
      tools.set(name, handler);
    },
  };
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const routed: Array<{ nodeId: string; command: string; args: Record<string, unknown> }> = [];
  const invoke = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    calls.push({ command, args });
    switch (command) {
      case "get_node_status":
        return (options.status ?? commandStatus) as T;
      case "get_projects":
        return [{ id: "p-self", gitUrl: "git@github.com:acme/site.git" }] as T;
      case "get_project_coordinator":
        return { workspace: { conversations: [{ id: "conv-1", tabId: "coord-tab" }] } } as T;
      case "get_node_summaries":
        return {
          selfId: "bk_self",
          nodes: [
            {
              nodeId: "bk_leaf",
              view: {
                displayName: "Build box",
                connection: { state: "connected", remoteMode: "standalone" },
              },
              available: true,
              freshness: "current",
              projects: options.leafProjects ?? [
                {
                  ref: { backendId: "bk_leaf", projectId: "p-leaf" },
                  repositoryHint: "github.com/acme/site",
                },
              ],
              environments: [
                {
                  ref: { backendId: "bk_leaf", environmentId: "e1" },
                  projectId: "p-leaf",
                  name: "feature-a",
                  status: "running",
                  activity: "working",
                  isProjectHome: false,
                },
              ],
            },
          ],
        } as T;
      case "get_project_machine_needs":
        if (options.machineNeeds === undefined) throw new Error("no checkout");
        return options.machineNeeds as T;
      case "get_node_diagnostics":
        return options.diagnostics as T;
      case "get_environment":
        return { id: args.environmentId, projectId: "p-self", name: "local-env" } as T;
      case "create_node_action_request":
        return { requestId: "req-1", state: "pending" } as T;
      case "launch_coordinator_node_environment":
        return {
          environment: { id: "e-new", status: "creating" },
          coordinatorDelegationOpened: true,
        } as T;
      case "send_coordinator_node_mail":
        return { nodeId: args.nodeId, messageId: "m1", coordinatorDelegationOpened: true } as T;
      case "invoke_on_node": {
        const inner = {
          nodeId: String(args.nodeId),
          command: String(args.command),
          args: args.args as Record<string, unknown>,
        };
        routed.push(inner);
        if (options.older && Object.hasOwn(options.older, inner.command))
          return { outcome: "ok", result: options.older[inner.command] } as T;
        if (options.diagnosticsError !== undefined) throw options.diagnosticsError;
        const answers: Record<string, unknown> = {
          get_node_diagnostics: options.diagnostics ?? {
            version: "2.42",
            buildCommit: null,
            capturedAt: "now",
            freeDiskBytes: 10,
            freeMemoryBytes: 20,
            uptimeSeconds: 30,
            logs: ["line"],
            failures: [],
            truncated: false,
          },
          get_environment: { id: inner.args.environmentId, projectId: "p-leaf", name: "feature-a" },
          create_environment: { id: "e-new", status: "stopped" },
          get_pane_layout: { tabs: [] },
          deliver_node_mail: { messageId: "m1" },
        };
        return { outcome: "ok", result: answers[inner.command] ?? { ok: true } } as T;
      }
      default:
        return undefined as T;
    }
  };
  registerNodeTools(
    server as never,
    invoke,
    { projectId: "p-self", coordinatorId: "c1", conversationId: "conv-1" },
    { diagnosticsTimeoutMs: options.diagnosticsTimeoutMs },
  );
  const call = async (name: string, input: Record<string, unknown> = {}) =>
    (await tools.get(name)!(input)).structuredContent;
  return { tools, descriptions, calls, routed, call };
}

describe("CO-01/LM-02 node tools in leaf mode", () => {
  test("every cross-node tool refuses and names the controlling command node", async () => {
    const { tools } = harness({
      status: {
        ...commandStatus,
        mode: "leaf",
        controllers: [
          {
            controllerId: "bk_top" as never,
            displayName: "Office desktop",
            attachedAt: "",
            lastContactAt: "",
          },
        ],
      },
    });
    expect([...tools.keys()].sort()).toEqual(NODE_TOOL_CAPABILITIES.map(([name]) => name).sort());
    for (const [name, handler] of tools) {
      // A machine may always restart itself; its command refuses any other here.
      if (name === "restart_nodes") continue;
      await expect(
        handler({
          nodeId: "bk_leaf",
          environmentId: "e1",
          requestId: "r",
          prompt: "x",
          body: "x",
          reason: "x",
          tabId: "t",
        }),
      ).rejects.toThrow(/leaf mode, controlled by Office desktop/);
    }
  });
});

const snapshot = {
  version: "2.42",
  buildCommit: null,
  capturedAt: "2026-12-18T00:00:00.000Z",
  freeDiskBytes: 10,
  freeMemoryBytes: 20,
  uptimeSeconds: 30,
  logs: ["line"],
  failures: [],
  truncated: false,
};
const setup = composeNodeSetup({
  run: { kind: "desktop", startedAt: snapshot.capturedAt },
  enabled: ["claude"],
  signIns: {},
});

describe("CO-02/CO-06 interrogating and creating on connected nodes", () => {
  test("lists nodes and environments of this project only, matched by repository", async () => {
    const { call } = harness();
    expect(await call("list_nodes")).toMatchObject({
      self: { nodeId: "bk_self", mode: "command" },
      nodes: [
        {
          nodeId: "bk_leaf",
          name: "Build box",
          hasProject: true,
          available: true,
          // A summary from a command node that predates the field still lists.
          buildCommit: null,
        },
      ],
    });
  });

  test("diagnostics route by machine without any project lookup", async () => {
    const { call, descriptions, calls, routed } = harness({
      leafProjects: [],
      diagnostics: { ...snapshot, setup },
    });
    expect(descriptions.get("get_node_diagnostics")).toContain("64 KiB");
    const input = {
      nodeId: "bk_leaf",
      lines: 12,
      filter: "disk",
      regex: false,
      since: "2026-12-01T00:00:00Z",
    };
    expect(await call("get_node_diagnostics", input)).toMatchObject({
      nodeId: "bk_leaf",
      logs: ["line"],
    });
    expect(calls.map((call) => call.command)).toEqual([
      "get_node_status",
      // This coordinator's own project, for the names it wants looked up.
      "get_project_machine_needs",
      "invoke_on_node",
    ]);
    expect(routed).toEqual([
      {
        nodeId: "bk_leaf",
        command: "get_node_diagnostics",
        args: {
          lines: 12,
          filter: "disk",
          regex: false,
          since: input.since,
          setup: true,
          machine: true,
          omitHeartbeats: true,
        },
      },
    ]);
  });

  test("its own machine answers as any other does, in process and in leaf mode too", async () => {
    const other = harness({ diagnostics: { ...snapshot, setup } });
    const expected = await other.call("get_node_diagnostics", { nodeId: "bk_leaf", lines: 5 });
    for (const nodeId of ["bk_self", undefined]) {
      const { call, calls, routed } = harness({ diagnostics: { ...snapshot, setup } });
      const own = await call("get_node_diagnostics", { nodeId, lines: 5 });
      expect(own).toEqual({ ...expected, nodeId: "bk_self" });
      expect(routed).toEqual([]);
      expect(calls.at(-1)).toEqual({
        command: "get_node_diagnostics",
        args: { lines: 5, setup: true, machine: true, omitHeartbeats: true },
      });
    }
    const leaf = harness({
      status: { ...commandStatus, mode: "leaf" },
      diagnostics: { ...snapshot, setup },
    });
    const omitted = await leaf.call("get_node_diagnostics", { lines: 5 });
    expect(omitted).toMatchObject({ nodeId: "bk_self", setup });
    expect(await leaf.call("get_node_diagnostics", { nodeId: "bk_self", lines: 5 })).toEqual(
      omitted,
    );
    await expect(leaf.call("get_node_diagnostics", { nodeId: "bk_leaf" })).rejects.toThrow(
      "leaf mode",
    );
  });

  test("a machine that withholds its logs still says how it is set up, and why they are missing", async () => {
    const { call, routed } = harness({
      diagnostics: {
        ...snapshot,
        freeDiskBytes: null,
        logs: [],
        setup,
        withheld: { reason: "link", parts: ["logs", "failures"] },
      },
    });
    const answer = await call("get_node_diagnostics", { nodeId: "bk_leaf" });
    expect(routed).toHaveLength(1);
    expect(answer).toMatchObject({ setup, version: "2.42" });
    // An empty list would read as a machine where nothing happened.
    for (const field of ["logs", "failures", "withheld"]) expect(answer).not.toHaveProperty(field);
    expect((answer as { missing: unknown }).missing).toEqual([
      { part: "logs", why: expect.stringContaining("does not recognise this command node's link") },
      { part: "failures", why: expect.stringContaining("choose Repair link") },
      { part: expect.stringContaining("machine"), why: expect.stringContaining("older") },
    ]);
  });

  const olderAnswers = {
    get_host_maintenance: {
      updater: { kind: "standalone" },
      job: null,
      tasks: {
        "toolchain-repair": {
          id: "t1",
          kind: "toolchain-repair",
          state: "failed",
          stage: null,
          error: "tar: /home/someone/x: No space left on device",
          result: null,
          startedAt: "2026-12-18T00:00:00.000Z",
          updatedAt: "2026-12-18T00:01:00.000Z",
          completedAt: "2026-12-18T00:01:00.000Z",
        },
      },
      tools: [{ name: "grok", pinnedVersion: "1.2.3", source: "missing", installedVersion: null }],
      image: null,
    },
    get_github_cli_status: { installed: true, authenticated: true },
    get_agent_sign_in_status: { state: "signed-in", account: { label: "person@example.com" } },
  };

  test("an older machine that refuses its logs is read through the commands it does answer", async () => {
    const error = Object.assign(new Error("no"), { code: "node-diagnostics-link" });
    for (const diagnosticsError of [error, unknownCommand("get_node_diagnostics")]) {
      const { call } = harness({ diagnosticsError, older: olderAnswers });
      const answer = (await call("get_node_diagnostics", { nodeId: "bk_leaf" })) as {
        setup: NodeSetup;
        missing: Array<{ part: string; why: string }>;
      };
      expect(answer.setup.run).toMatchObject({ kind: "service", unit: null, startedAt: null });
      expect(answer.setup.run.restart).toContain("systemctl --user restart");
      expect(answer.setup.tasks).toMatchObject([{ error: "The disk is full." }]);
      expect(answer.setup.image.state).toBe("no-docker");
      // Stored there, and nothing in an older version ever checked it.
      expect(answer.setup.github.signIn).toMatchObject({
        state: "not-checked",
        note: expect.stringContaining("gh's own login only"),
      });
      const grok = answer.setup.providers!.find((entry) => entry.platform === "grok")!;
      expect(grok).toMatchObject({ tool: { state: "missing" }, signIn: { state: "not-checked" } });
      expect(answer.setup.unknown).toContain("which providers are enabled");
      expect(answer.missing.map((entry) => entry.part)).toContain("logs");
      expect(JSON.stringify(answer)).not.toMatch(/someone|example\.com|"working"/);
    }
  });

  test("an older machine without a gh login it can see is not called signed out of GitHub", async () => {
    const diagnosticsError = Object.assign(new Error("no"), { code: "node-diagnostics-link" });
    const setupWith = async (status: unknown) => {
      const { call } = harness({
        diagnosticsError,
        older: { ...olderAnswers, get_github_cli_status: status },
      });
      const answer = await call("get_node_diagnostics", { nodeId: "bk_leaf" });
      return (answer as { setup: NodeSetup }).setup;
    };
    // gh is missing there, or its login could not be read: both look like no login.
    for (const installed of [false, true]) {
      const older = await setupWith({ installed, authenticated: false });
      expect(older.github.signIn).toEqual({
        state: "unknown",
        checkedAt: null,
        note: expect.stringContaining("a saved access token is used instead"),
      });
      expect(older.unknown).toContain("github sign-in");
    }
    // A version that asked github.com itself says so, about gh's login.
    const checkedAt = "2026-12-18T00:00:00.000Z";
    const refused = await setupWith({
      installed: true,
      authenticated: false,
      signIn: { state: "expired", checkedAt },
    });
    expect(refused.github.signIn).toMatchObject({ state: "expired", checkedAt });
  });

  test("the commands for an older machine get only what is left of the deadline", async () => {
    const read = async (firstAnswerMs: number) => {
      const routed: string[] = [];
      let now = Date.now();
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      const invoke = (async (_command: string, args: { command: string }) => {
        routed.push(args.command);
        if (args.command !== "get_node_diagnostics") return new Promise<never>(() => undefined);
        now += firstAnswerMs;
        return { outcome: "ok", result: snapshot };
      }) as unknown as ControlMcpInvoker;
      const started = performance.now();
      try {
        const answer = await readMachineDiagnostics(invoke, "bk_leaf", {}, 20_000);
        return { answer, routed, tookMs: performance.now() - started };
      } finally {
        clock.mockRestore();
      }
    };
    const late = await read(19_900);
    expect(late.answer).toMatchObject({ logs: ["line"], missing: [{ part: "setup" }, {}] });
    expect(late.routed).toContain("get_host_maintenance");
    // A quarter of the whole deadline, five seconds, would be far over this.
    expect(late.tookMs).toBeLessThan(3_000);
    const spent = await read(20_000);
    expect(spent.answer).toMatchObject({ logs: ["line"], missing: [{ part: "setup" }, {}] });
    expect(spent.routed).toEqual(["get_node_diagnostics"]);
  });

  test("no answer names a person or repeats what a setup command printed, on any route", async () => {
    const at = snapshot.capturedAt;
    const diagnostics = {
      ...snapshot,
      logs: [
        `${at} warn [backend] cannot write /home/someone/projects/a.txt for someone@example.org`,
        `${at} warn [backend] cwd="C:\\Users\\someone\\x" url=file:///Users/someone/y opencode@1.2.3`,
      ],
      failures: [
        {
          environmentId: "e1",
          name: "box",
          at,
          step: "setup",
          exitCode: 1,
          message: "ENOENT: /Users/someone/app, ask someone@example.org",
          output: ["printed by the setup command"],
        },
      ],
    };
    for (const [nodeId, options] of [
      ["bk_self", { diagnostics: { ...diagnostics, setup } }],
      ["bk_leaf", { diagnostics: { ...diagnostics, setup } }],
      ["bk_leaf", { diagnostics, older: olderAnswers }],
    ] as const) {
      const answer = await harness(options).call("get_node_diagnostics", { nodeId });
      expect(JSON.stringify(answer)).not.toMatch(/someone|example\.org|printed by/);
      expect(answer).toMatchObject({
        logs: [
          `${at} warn [backend] cannot write [home]/projects/a.txt for [address]`,
          expect.stringContaining("file://[home]/y opencode@1.2.3"),
        ],
        failures: [{ step: "setup", exitCode: 1, message: "ENOENT: [home]/app, ask [address]" }],
      });
      expect((answer as { failures: object[] }).failures[0]).not.toHaveProperty("output");
    }
  });

  test("an older machine's logs come with its setup, without the heartbeat lines", async () => {
    const heartbeat = "2026-12-18T00:00:00.000Z info [bridge-diagnostics] heartbeat source=turn";
    const diagnostics = { ...snapshot, logs: [heartbeat, "line", heartbeat] };
    const { call } = harness({ diagnostics, older: olderAnswers });
    const answer = await call("get_node_diagnostics", { nodeId: "bk_leaf" });
    expect(answer).toMatchObject({
      logs: ["line"],
      heartbeatsOmitted: 2,
      setup: { run: { kind: "service", startedAt: "2026-12-17T23:59:30.000Z" } },
      missing: [
        { part: "some of setup", why: expect.stringContaining("older Orkestrator") },
        { part: expect.stringContaining("machine"), why: expect.stringContaining("older") },
      ],
    });
    const kept = await call("get_node_diagnostics", { nodeId: "bk_leaf", heartbeats: true });
    expect(kept).toMatchObject({ logs: diagnostics.logs });
    expect(kept).not.toHaveProperty("heartbeatsOmitted");
  });

  const machine: MachineCondition = {
    canRun: [
      { name: "docker buildx", state: "missing" },
      { name: "electron libraries", state: "missing", missing: ["libgtk-3.so.0"] },
      { name: "ffmpeg", state: "present" },
    ],
    disks: [
      {
        holds: ["data", "environments"],
        sizeBytes: 500e9,
        freeBytes: 2e9,
        activity: [{ window: "5m", coveredSeconds: 300, busyPercent: 98.5, writeMs: 840 }],
      },
    ],
    pauses: [{ window: "5m", coveredSeconds: 300, longestPauseMs: 4_200, longestWriteMs: 6_100 }],
  };

  test("says what the machine lacks, how its disks do and what keeps it busy", async () => {
    const processes: BusyProcess[] = [
      {
        name: "node",
        pid: 4_000_001,
        startedAt: "2026-12-17T00:00:00.000Z",
        coresUsed: 1,
        memoryBytes: 1_000,
        belongsTo: [
          { kind: "environment", id: "aaaaaaaabbbb", name: null, state: "gone" },
          { kind: "environment", id: "e2", name: "for someone@example.org", state: "exists" },
          // From a machine that does not check what stands in for an id.
          { kind: "test-profile", id: "someone@example.org", name: null, state: "gone" },
        ],
      },
    ];
    const { call, routed } = harness({
      diagnostics: { ...snapshot, setup, machine, processes },
      machineNeeds: {
        needs: ["ffmpeg"],
        checks: [{ when: ["video"], needs: ["ffmpeg", "sox"] }],
        problem: null,
      },
    });
    const answer = await call("get_node_diagnostics", { nodeId: "bk_leaf" });
    expect(answer).toMatchObject({ machine, processes: [{ name: "node", coresUsed: 1 }] });
    expect(answer).not.toHaveProperty("missing");
    expect(JSON.stringify(answer)).not.toContain("someone");
    // Names to look for, and nothing else of the project's file.
    expect(routed[0]!.args.lookFor).toEqual(["ffmpeg", "sox"]);
  });

  test("a mistake in the project's names is said, and the rest still answers", async () => {
    const problem = "The machine part could not be read: machine.needs must be a list";
    const { call, routed } = harness({
      diagnostics: { ...snapshot, setup, machine },
      machineNeeds: { needs: [], checks: [], problem },
    });
    expect(await call("get_node_diagnostics", { nodeId: "bk_leaf" })).toMatchObject({
      machine,
      projectNeedsProblem: problem,
    });
    expect(routed[0]!.args).not.toHaveProperty("lookFor");
  });

  test("a project read that hangs is given up in time to ask the machine", async () => {
    const { call, routed } = harness({
      diagnostics: { ...snapshot, setup, machine },
      machineNeeds: new Promise(() => undefined),
      diagnosticsTimeoutMs: 400,
    });
    expect(await call("get_node_diagnostics", { nodeId: "bk_leaf" })).toMatchObject({
      machine,
      projectNeedsProblem: expect.stringContaining("in time"),
    });
    expect(routed).toHaveLength(1);
  });

  test("names beyond what one read looks up are said, not dropped", async () => {
    const own = Array.from({ length: 40 }, (_, index) => `tool${index}`);
    const { call, routed } = harness({
      diagnostics: { ...snapshot, setup, machine },
      machineNeeds: {
        needs: own.slice(0, 20),
        checks: [{ when: ["x"], needs: own.slice(20) }],
        problem: null,
      },
    });
    const { projectNeedsProblem } = await call("get_node_diagnostics", { nodeId: "bk_leaf" });
    expect(projectNeedsProblem).toContain("8 more");
    expect(routed[0]!.args.lookFor).toEqual(own.slice(0, 32));
  });

  test("only the filters given are routed", async () => {
    const { call, routed } = harness();
    await call("get_node_diagnostics", { nodeId: "bk_leaf", lines: 5 });
    expect(Object.keys(routed[0]!.args)).toEqual(["lines", "setup", "machine", "omitHeartbeats"]);
  });

  test("an oversized snapshot from a peer is cut to its limits and marked", async () => {
    const failure = {
      environmentId: "e1",
      name: "box",
      at: snapshot.capturedAt,
      step: "setup",
      exitCode: null,
      message: "m".repeat(513),
      output: Array.from({ length: 7 }, (_, i) => `o${i}`),
    };
    const { call } = harness({
      diagnostics: {
        ...snapshot,
        // Within the line count, over the byte budget once encoded as UTF-8.
        logs: Array.from({ length: 400 }, (_, i) => `${i} ` + "🙂".repeat(50)),
        failures: Array.from({ length: 11 }, () => failure),
      },
    });
    const cut = (await call("get_node_diagnostics", { nodeId: "bk_leaf" })) as {
      logs: string[];
      failures: Array<{ message: string }>;
    };
    expect(cut).toMatchObject({ truncated: true, failuresTruncated: true });
    expect(Buffer.byteLength(cut.logs.join("\n"))).toBeLessThanOrEqual(64 * 1024);
    expect(cut.logs.at(-1)).toStartWith("399 ");
    expect(cut.failures).toHaveLength(10);
    expect(cut.failures[0]!.message).toHaveLength(512);
  });

  test("a failed read names its reason and none of the peer's own words", async () => {
    const coded = (code: string, message = "/home/someone/.secret token=hunter2") =>
      Object.assign(new Error(message), { code });
    const reasons: Array<[unknown, RegExp]> = [
      [unknownCommand("get_node_diagnostics"), /without this read/],
      [new Error("Unknown backend command: get_node_diagnostics"), /without this read/],
      [coded("node-unavailable"), /is not connected/],
      [new NodeUnavailableError("/home/someone", "needs-update"), /Update Orkestrator on that/],
      [new NodeUnavailableError("/home/someone", "credential-rejected"), /its current token/],
      [coded("outcome-unknown"), /connection to that machine was lost/],
      [coded("node-diagnostics-filters"), /refused the filters/],
      [
        coded("node-diagnostics-link"),
        /does not recognise this command node's link.*choose Repair link/,
      ],
      // Leaves from before the codes answer with these exact words only.
      [new Error("Expected since to be an ISO timestamp with a time zone."), /refused the filters/],
      [new Error("Diagnostics require an attached command node."), /does not recognise/],
      [new Error("The node could not provide diagnostics."), /could not collect/],
      [
        new NodeOutcomeUnknownError("/home/someone", {
          cause: new NodeInvalidResponseError("The node's response was too large."),
        }),
        /too large or not in a form/,
      ],
      [new Error("EACCES /home/someone/.secret token=hunter2"), /does not know/],
    ];
    for (const [diagnosticsError, expected] of reasons) {
      const { call } = harness({ diagnosticsError });
      const error = await call("get_node_diagnostics", { nodeId: "bk_leaf" }).then(
        () => new Error("The read succeeded."),
        (thrown: Error) => thrown,
      );
      expect(error.message).toMatch(expected);
      expect(error.message).toStartWith("Could not read diagnostics: ");
      expect(error.message).not.toMatch(/someone|hunter2|EACCES/);
      expect(error.cause).toBeUndefined();
    }
    const { call } = harness({ diagnostics: { ...snapshot, logs: "/home/someone" } });
    const unreadable = call("get_node_diagnostics", { nodeId: "bk_leaf" });
    await expect(unreadable).rejects.toThrow(/^(?!.*someone).*not in a form/);
  });

  test("a node without this project refuses and points at asking the user", async () => {
    const { call } = harness({ leafProjects: [] });
    await expect(
      call("read_node_environment", { nodeId: "bk_leaf", environmentId: "e1", limit: 10 }),
    ).rejects.toThrow("has no copy of this project");
  });

  test("the older node forms are gone; the nodeId tools replace them", () => {
    const { tools, descriptions } = harness();
    for (const retired of [
      "list_node_environments",
      "launch_node_environment",
      "start_node_environment",
      "stop_node_environment",
      "send_prompt_to_node_tab",
      "send_node_message",
    ]) {
      expect(tools.has(retired)).toBe(false);
    }
    // What stays is the one read no nodeId tool makes: a file on another node.
    expect(descriptions.get("read_node_environment")).toContain("text file");
  });

  test("reading another node's environment never routes a write", async () => {
    const { call, routed } = harness();
    await call("read_node_environment", { nodeId: "bk_leaf", environmentId: "e1", limit: 10 });
    expect(routed.map((entry) => entry.command)).toEqual(["get_environment", "get_pane_layout"]);
  });
});

describe("CO-04 deletion is only ever requested", () => {
  test("request_environment_deletion creates a request naming node and environment and deletes nothing", async () => {
    const { call, calls, routed } = harness();
    const result = await call("request_environment_deletion", {
      nodeId: "bk_leaf",
      environmentId: "e1",
      reason: "The user asked to remove feature-a.",
    });
    expect(result.note).toContain(
      "Waiting for the user to confirm deleting “feature-a” on Build box",
    );
    const request = calls.find((entry) => entry.command === "create_node_action_request")!;
    expect(request.args).toMatchObject({
      kind: "delete-environment",
      targets: [
        {
          nodeId: "bk_leaf",
          nodeName: "Build box",
          environmentId: "e1",
          environmentName: "feature-a",
        },
      ],
    });
    expect(routed.some((entry) => entry.command === "delete_environment")).toBe(false);
    expect(calls.some((entry) => entry.command === "delete_environment")).toBe(false);
  });
});

describe("LM-01/LM-03 the coordinator's node context", () => {
  test("leaf mode names the controller and says to act as an agent on this node", () => {
    const line = coordinatorNodeContext(
      {
        ...commandStatus,
        mode: "leaf",
        controllers: [
          {
            controllerId: "bk_top" as never,
            displayName: "Office desktop",
            attachedAt: "",
            lastContactAt: "",
          },
        ],
      },
      0,
    )!;
    expect(line).toContain("Node mode: leaf. This node is controlled by Office desktop");
    expect(line).toContain("handle it as an agent on this node would");
    expect(line).toContain("You can still launch environments and workers on this node");
    expect(line).toContain('toEnvironmentId "command-node-coordinator"');
    expect(line).toContain("Do not leave it stranded here");
  });

  test("a command node with nodes defaults to itself and deletes only on request", () => {
    const line = coordinatorNodeContext(commandStatus, 2)!;
    expect(line).toContain("2 connected nodes");
    expect(line).toContain("A node the user names always wins");
    expect(line).toContain("work on this node unless load or OS gives a clear reason to move");
    expect(line).toContain("takes an optional nodeId");
    expect(line).toContain("Never delete an environment on your own initiative");
    // Without a name or connected machines only the rule about this machine is left.
    expect(coordinatorNodeContext({ ...commandStatus, mode: "standalone" }, 0)).toStartWith(
      "Machine setup: ",
    );
  });

  test("asked for all free machines, it spreads independent work within the project notes", () => {
    const line = coordinatorNodeContext(commandStatus, 2)!;
    const start = line.indexOf("When the user's own message or standing instruction asks");
    const end = line.indexOf(" For another node take baseBranch");
    expect(start).toBeGreaterThan(-1);
    const rule = line.slice(start, end);
    expect(rule).toContain("asks for all free machines or as much as possible, read list_nodes");
    expect(rule).toContain("start independent work at the same time on each connected machine");
    expect(rule).toContain(
      "suits it and is not busy, until all are in use or no such work is left",
    );
    expect(rule).toContain("Work on the same files still runs one after another");
    expect(rule).toContain(
      "Project notes win here: machines to avoid, environment limits, work only some machines suit",
    );
    expect(rule).toContain("Only a node the user names overrides them");
    // Every turn of every coordinator with connected nodes pays for it.
    expect(rule.length).toBeLessThan(500);
    // Without such a request the default before it still decides.
    expect(line.slice(0, start)).toEndWith(
      "A node the user names always wins. Otherwise work on this node unless load or OS gives a clear reason to move: list_nodes reports each machine's OS and its average CPU and RAM over 5 minutes, 1 hour and 24 hours, so pick a machine with the OS the work needs and prefer a less loaded one, weighing the recent windows most. An average whose coveredSeconds is below its windowSeconds rests on less history, and an unavailable machine's load is unknown, not idle. A busy disk counts as load just as the processor does: before you start work on a machine, read machine in its get_node_diagnostics. A high busyPercent, slow writes or long pauses mean it is busy even with an idle processor; null is unknown, not idle. It also names what the machine lacks. ",
    );
  });

  test("a coordinator with no connected machines is not told to spread work", () => {
    for (const mode of ["standalone", "command", "leaf"] as const) {
      const context = coordinatorNodeContext({ ...commandStatus, mode }, 0, "Studio")!;
      expect(context).not.toContain("all free machines");
      expect(context).not.toContain("Project notes win");
    }
  });

  test("only a command node is told to spread work, whatever the connected count", () => {
    for (const mode of ["standalone", "leaf"] as const) {
      const context = coordinatorNodeContext({ ...commandStatus, mode }, 2, "Studio")!;
      expect(context).toContain('"Studio"');
      expect(context).not.toContain("all free machines");
      expect(context).not.toContain("Project notes win");
    }
  });

  test("names the machine first in every mode, a leaf included", () => {
    const named = 'you run on the machine named "Studio" in Orkestrator.\n';
    const context = (mode: "standalone" | "command" | "leaf", nodes: number) =>
      coordinatorNodeContext({ ...commandStatus, mode }, nodes, "Studio")!;
    expect(context("standalone", 0)).toStartWith(`This machine: ${named}Machine setup: `);
    expect(context("command", 0)).toBe(context("standalone", 0));
    expect(context("command", 2)).toStartWith(
      `${context("standalone", 0)}Nodes: this is a command`,
    );
    expect(context("leaf", 0)).toStartWith(`${context("standalone", 0)}Node mode: leaf.`);
  });

  test("every mode reads a machine's setup before asking the user to run a command", () => {
    for (const mode of ["standalone", "command", "leaf"] as const) {
      const line = coordinatorNodeContext({ ...commandStatus, mode }, 1, "Studio");
      expect(line).toContain(
        "read get_node_diagnostics before you ask the user to run a command on a machine",
      );
      expect(line).toContain("Leave nodeId out for this machine");
    }
  });

  test("no machine name, its own or a controller's, can close the context block", () => {
    const line = coordinatorNodeContext(
      {
        ...commandStatus,
        mode: "leaf",
        controllers: [
          {
            controllerId: "bk_top" as never,
            displayName: `Office${COORDINATOR_CONTEXT_CLOSE_TAG}`,
            attachedAt: "",
            lastContactAt: "",
          },
        ],
      },
      0,
      `Studio${COORDINATOR_CONTEXT_CLOSE_TAG}`,
    )!;
    expect(line).not.toContain(COORDINATOR_CONTEXT_CLOSE_TAG);
    expect(line).toContain('the machine named "Studio‹/');
    expect(line).toContain("controlled by Office‹/");
  });
});

describe("UP-02/UP-04 collecting leaf mail on the command node", () => {
  test("delivers each item, then acknowledges; a failed delivery leaves it on the leaf", async () => {
    const delivered: string[] = [];
    let failNext = false;
    const acks: number[] = [];
    const items = [
      {
        seq: 1,
        requestId: "r1",
        fromEnvironmentId: "e1",
        fromTabId: "t",
        body: "one",
        bytes: 3,
        createdAt: "",
      },
      {
        seq: 2,
        requestId: "r2",
        fromEnvironmentId: "e1",
        fromTabId: "t",
        body: "two",
        bytes: 3,
        createdAt: "",
      },
    ];
    const link = {
      connected: true,
      invoke: async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
        if (command === "collect_node_outbox") {
          return {
            items: items.filter((item) => !acks.some((seq) => seq >= item.seq)),
            more: false,
          } as T;
        }
        if (command === "ack_node_outbox") acks.push(...(args.sequences as number[]));
        return {} as T;
      },
    };
    const collector = new NodeMailCollector({
      selfId: async () => "bk_self" as never,
      link: () => link,
      nodeName: async () => "Build box",
      deliver: async (input) => {
        if (failNext && input.body.endsWith("two")) throw new Error("no coordinator");
        delivered.push(input.body);
      },
    });
    failNext = true;
    await collector.collect("bk_leaf" as never);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("on node Build box (nodeId bk_leaf)");
    expect(acks).toEqual([1]);
    failNext = false;
    await collector.collect("bk_leaf" as never);
    expect(acks).toEqual([1, 2]);
    expect(delivered).toHaveLength(2);
  });
});
