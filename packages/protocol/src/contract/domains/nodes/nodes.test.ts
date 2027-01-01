/**
 * The `nodes` domain (plan item 7009): its 64 definitions classify reads as
 * the routing classifier does and access as recorded, decode arguments
 * tolerantly (the handlers were strict), keep model records open, and its
 * client sends typed, enveloped calls to a node with the domain while a
 * pre-contract node (or the portal's un-negotiated client) gets today's
 * untyped calls.
 */
import { describe, expect, it } from "bun:test";
import * as Schema from "effect/Schema";
import { isNodeReadCommand } from "../../../command-nodes.js";
import type { NegotiatedDomains } from "../../../node-client.js";
import { createDomainClient, type ContractEnvelopeFields } from "../../client.js";
import { DOMAIN_CLIENTS } from "../../client-adapters.js";
import { decodeCommandArgs, decodeCommandResult, type AnyCommandDef } from "../../command.js";
import { canonicalJsonSchema } from "../../json-schema.js";
import {
  assertNodeDiagnosticsBounds,
  clipNodeDiagnostics,
  isHeartbeatLine,
} from "./diagnostics-bounds.js";
import {
  NODES_COMMANDS,
  RoutedResultSchema,
  forgetNodeCommand,
  invokeOnNodeCommand,
  listNodesCommand,
  nodeDiagnosticsSchema,
  nodesClient,
  nodesDomain,
} from "./index.js";

/** Reached by a workspace grant or the relay (`access: "workspace"`). */
const WORKSPACE = new Set([
  "dismiss_node_outcome",
  "get_backend_profile",
  "get_node_status",
  "list_node_outcomes",
  "read_environment_details",
]);

/** Called by another backend over the link, or by a coordinator tool in process. */
const INTERNAL = new Set([
  "accept_command_handover",
  "apply_env_keys",
  "attach_controller",
  "create_client_grant",
  "detach_controller",
  "fingerprint_project_files",
  "get_project_seed_files",
  "get_node_diagnostics",
  "read_env_values",
  "remote_shell_exchange",
  "renew_client_grant",
  "revoke_client_grant",
  "run_granted_agent_account_switch",
  "run_timer_agent_account_switch",
  "sync_controller_settings",
]);

const CRITICAL: Record<string, readonly string[]> = {
  accept_command_handover: ["handoverId"],
  forget_node: ["withoutDetach"],
  hand_over_command: ["nodeIds", "includeSelf", "entries"],
  invoke_on_node: ["requestKey"],
};

describe("nodes definitions", () => {
  it("defines the domain's 65 commands once each, at version 1", () => {
    const names = NODES_COMMANDS.map((def) => def.name);
    expect(names).toHaveLength(65);
    expect(new Set(names).size).toBe(65);
    expect(nodesDomain).toMatchObject({ name: "nodes", version: 1, min: 1 });
    for (const def of NODES_COMMANDS) {
      expect(def.domain).toBe(nodesDomain);
      expect(def.since).toBe(1);
    }
  });

  it("classifies reads with the routing classifier, and access and critical keys as recorded", () => {
    for (const def of NODES_COMMANDS) {
      expect({ name: def.name, read: def.read }).toEqual({
        name: def.name,
        read: isNodeReadCommand(def.name),
      });
      const access = WORKSPACE.has(def.name)
        ? "workspace"
        : INTERNAL.has(def.name)
          ? "internal"
          : "admin";
      expect({ name: def.name, access: def.access }).toEqual({ name: def.name, access });
      expect({ name: def.name, critical: def.critical }).toEqual({
        name: def.name,
        critical: CRITICAL[def.name] ?? [],
      });
    }
  });

  it("exports every schema as JSON Schema, the same each time", () => {
    for (const def of NODES_COMMANDS) {
      expect(canonicalJsonSchema(def.args)).toEqual(canonicalJsonSchema(def.args));
      expect(canonicalJsonSchema(def.result)).toEqual(canonicalJsonSchema(def.result));
      expect(() => Schema.toJsonSchemaDocument(def.result)).not.toThrow();
    }
  });

  it("drops unknown argument keys and refuses an unknown critical one", () => {
    const args = { nodeId: "bk_a", withoutDetach: true, future: 1 };
    const decoded = decodeCommandArgs(forgetNodeCommand, args);
    expect(decoded._tag).toBe("Success");
    if (decoded._tag === "Success") {
      expect(decoded.success).toEqual({ nodeId: "bk_a", withoutDetach: true });
    }
    expect(decodeCommandArgs(forgetNodeCommand, args, { critical: ["future"] })._tag).toBe(
      "Failure",
    );
    // A declared critical key is understood.
    expect(decodeCommandArgs(forgetNodeCommand, args, { critical: ["withoutDetach"] })._tag).toBe(
      "Success",
    );
  });

  it("passes a routed command's arguments and answer through unchanged", () => {
    const routed = {
      nodeId: "bk_a",
      command: "get_projects",
      args: { deep: { nested: [1, { x: true }] } },
      requestKey: "k",
    };
    const decoded = decodeCommandArgs(invokeOnNodeCommand, routed);
    expect(decoded._tag === "Success" && decoded.success).toEqual(routed);
    const ok = { outcome: "ok", result: [{ id: "p1", extra: true }] };
    expect<unknown>(Schema.decodeUnknownSync(RoutedResultSchema)(ok)).toEqual(ok);
    const unknown = { outcome: "unknown", requestKey: "k", outcomeId: "o" };
    expect<unknown>(Schema.decodeUnknownSync(RoutedResultSchema)(unknown)).toEqual(unknown);
  });

  it("keeps every key of an open record through a tolerant decode", () => {
    const list = {
      revision: 3,
      mode: "command",
      suspended: false,
      pendingDetaches: [],
      nodes: [
        {
          nodeId: "bk_a",
          enabled: true,
          displayName: "Mill",
          fallbackName: "mill",
          hasCredential: true,
          routes: [{ id: "r1", kind: "https", enabled: true, origin: "https://mill" }],
          routeOrder: ["r1"],
          attachment: { status: "attached" },
          connection: { state: "connected", epoch: 2 },
          addedAt: "2026-11-07T00:00:00.000Z",
          source: "portal",
          futureField: { kept: true },
        },
      ],
    };
    const decoded = decodeCommandResult(listNodesCommand, list);
    expect(decoded._tag).toBe("Success");
    if (decoded._tag === "Success") expect<unknown>(decoded.success).toEqual(list);
    expect(decodeCommandResult(listNodesCommand, { ...list, revision: "3" })._tag).toBe("Failure");
  });

  it("lists its client in DOMAIN_CLIENTS with adapter 1", () => {
    expect(DOMAIN_CLIENTS).toContain(nodesClient);
    expect(nodesClient.versions).toEqual([1]);
  });
});

function fakeNode(domains: NegotiatedDomains | undefined, answer: () => unknown) {
  const sent: Array<{ command: string; args: unknown; envelope?: ContractEnvelopeFields }> = [];
  const invoked: Array<{ command: string; args: unknown }> = [];
  const usage: Array<[string, number]> = [];
  const options = {
    call: async (def: AnyCommandDef, args: unknown, envelope?: ContractEnvelopeFields) => {
      sent.push({ command: def.name, args, envelope });
      return answer();
    },
    invoke: async (command: string, args?: Readonly<Record<string, unknown>>) => {
      invoked.push({ command, args });
      return answer();
    },
    domains,
    usage: (domain: string, version: number) => usage.push([domain, version]),
  };
  return { sent, invoked, usage, options };
}

describe("nodes client", () => {
  it("version 1: typed calls carry the envelope and its critical keys, results decode", async () => {
    const node = fakeNode({ nodes: { min: 1, max: 1 } }, () => ({
      forgotten: true,
      detached: false,
    }));
    const client = createDomainClient(nodesClient, node.options);
    expect(client.version()).toBe(1);
    await expect(
      client.api().forget_node({ nodeId: "bk_a", withoutDetach: true }),
    ).resolves.toEqual({ forgotten: true, detached: false });
    expect(node.sent).toEqual([
      {
        command: "forget_node",
        args: { nodeId: "bk_a", withoutDetach: true },
        envelope: { domain: "nodes", version: 1, critical: ["withoutDetach"] },
      },
    ]);
    expect(node.invoked).toEqual([]);
    expect(node.usage).toEqual([]);
  });

  it("version 1: a result that does not match its schema is refused", async () => {
    const node = fakeNode({ nodes: { min: 1, max: 1 } }, () => ({ forgotten: "yes" }));
    await expect(
      createDomainClient(nodesClient, node.options).api().forget_node({ nodeId: "bk_a" }),
    ).rejects.toThrow("Invalid result from forget_node");
  });
});

describe("a diagnostics snapshot over its bounds", () => {
  const long = "x".repeat(2_000);
  const within = {
    capturedAt: "2026-12-18T00:00:00.000Z",
    version: "2.43",
    buildCommit: null,
    uptimeSeconds: 1,
    freeDiskBytes: null,
    freeMemoryBytes: 1,
    logs: ["one", "two"],
    truncated: false,
    failures: [],
  };

  it("is cut in every field to what the bounds admit, keeping the newest", () => {
    const over = {
      ...within,
      capturedAt: long,
      version: long,
      buildCommit: long,
      logs: Array.from({ length: 501 }, (_, i) => String(i)),
      failures: Array.from({ length: 11 }, () => ({
        environmentId: long,
        name: long,
        at: long,
        step: long,
        exitCode: 1,
        message: long,
        output: Array.from({ length: 7 }, () => long),
      })),
      portable: {
        docker: { version: long, driver: long, total: 1, running: 1, images: 1 },
        containers: Array.from({ length: 26 }, () => ({ id: long, name: long, state: long })),
        tailscale: { name: long, state: long, serve: "enabled" as const },
      },
    };
    expect(() => assertNodeDiagnosticsBounds(over)).toThrow();
    const cut = assertNodeDiagnosticsBounds(clipNodeDiagnostics(over));
    expect(cut.logs).toHaveLength(500);
    expect(cut.logs[0]).toBe("1");
    expect(cut).toMatchObject({ truncated: true, failuresTruncated: true });
    expect(cut.failures).toHaveLength(10);
    expect(cut.portable?.containers).toHaveLength(25);
  });

  it("cuts the setup part and what was withheld too", () => {
    const signIn = { state: long, checkedAt: long, note: long };
    const tool = { state: long, version: long, pinnedVersion: long };
    const task = {
      kind: long,
      state: long,
      stage: long,
      error: long,
      version: long,
      startedAt: long,
      completedAt: long,
    };
    const over = {
      ...within,
      withheld: { reason: long, parts: Array.from({ length: 9 }, () => long) },
      setup: {
        run: { kind: long, unit: long, startedAt: long, restart: long },
        providers: Array.from({ length: 17 }, () => ({ platform: long, tool, signIn })),
        github: { credential: long, tool, signIn },
        tasks: Array.from({ length: 9 }, () => task),
        image: {
          state: long,
          name: long,
          builtForVersion: long,
          olderThanBackend: null,
          outdatedEnvironments: null,
        },
        restartInterrupts: null,
        unknown: Array.from({ length: 33 }, () => long),
      },
    };
    expect(() => assertNodeDiagnosticsBounds(over)).toThrow("setup");
    const cut = assertNodeDiagnosticsBounds(clipNodeDiagnostics(over));
    expect(cut.setup!.providers).toHaveLength(16);
    expect(cut.setup!.tasks).toHaveLength(8);
    expect(cut.setup!.unknown).toHaveLength(32);
    expect(cut.setup!.run.restart).toHaveLength(300);
    expect(cut.withheld!.parts).toHaveLength(8);
  });

  it("cuts what a machine can run and its processes too", () => {
    const many = <T>(count: number, value: T) => Array.from({ length: count }, () => value);
    const owner = { kind: long, id: long, name: long, state: long };
    const over = {
      ...within,
      machine: {
        canRun: many(65, {
          name: long,
          state: long,
          version: long,
          missing: many(41, long),
          note: long,
        }),
        disks: many(5, {
          holds: many(4, long),
          sizeBytes: 1,
          freeBytes: null,
          activity: many(5, { window: long, coveredSeconds: 1, busyPercent: 1, writeMs: null }),
        }),
        pauses: many(5, {
          window: long,
          coveredSeconds: 1,
          longestPauseMs: 1,
          longestWriteMs: null,
        }),
      },
      processes: many(11, {
        name: long,
        pid: 1,
        startedAt: long,
        coresUsed: 1,
        memoryBytes: null,
        belongsTo: many(4, owner),
      }),
    };
    expect(() => assertNodeDiagnosticsBounds(over)).toThrow("machine");
    expect(() => assertNodeDiagnosticsBounds({ ...over, machine: undefined } as never)).toThrow(
      "process",
    );
    const cut = assertNodeDiagnosticsBounds(clipNodeDiagnostics(over));
    expect(cut.machine!.canRun).toHaveLength(64);
    expect(cut.machine!.canRun[0]!.missing).toHaveLength(40);
    expect(cut.machine!.disks).toHaveLength(4);
    expect(cut.processes).toHaveLength(10);
    expect(cut.processes![0]!.belongsTo).toHaveLength(3);
  });

  it("accepts a machine part whose fields came in another order, and one without figures", () => {
    const decode = Schema.decodeUnknownSync(nodeDiagnosticsSchema);
    const value = decode({
      ...within,
      machine: {
        pauses: [{ longestWriteMs: null, longestPauseMs: null, coveredSeconds: 0, window: "5m" }],
        disks: [{ activity: [], freeBytes: null, sizeBytes: null, holds: ["data"] }],
        canRun: [{ note: "n", state: "missing", name: "docker" }],
      },
      processes: null,
    });
    expect(assertNodeDiagnosticsBounds(value)).toBe(value);
    expect(clipNodeDiagnostics(value)).toEqual(value);
  });

  it("is unchanged within them, and one line over the log budget is left out", () => {
    expect(clipNodeDiagnostics(within)).toEqual(within);
    expect(clipNodeDiagnostics({ ...within, logs: ["y".repeat(70 * 1024)] })).toMatchObject({
      logs: [],
      truncated: true,
    });
  });
});

it("a heartbeat line is known by its tag and event, not by what a line mentions", () => {
  const at = "2026-12-18T00:00:00.000Z";
  expect(isHeartbeatLine(`${at} info [bridge-diagnostics] heartbeat source=turn`)).toBe(true);
  expect(isHeartbeatLine(`${at} info [bridge-diagnostics] heartbeat`)).toBe(true);
  for (const line of [
    `${at} info [bridge-diagnostics] heartbeat-lost source=turn`,
    `${at} warn [backend] starting text="[bridge-diagnostics] heartbeat"`,
    "heartbeat",
  ])
    expect(isHeartbeatLine(line)).toBe(false);
});
