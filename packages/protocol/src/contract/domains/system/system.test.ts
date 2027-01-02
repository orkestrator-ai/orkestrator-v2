/**
 * The `system` domain (plan item 7009): its definitions classify reads as the
 * routing classifier does and access as recorded, model records keep every
 * key the backend sends, and its client sends typed, enveloped calls to a
 * node with the domain while a pre-contract node gets today's untyped calls.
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
  FLEET_UPDATE_LIMITS,
  SYSTEM_COMMANDS,
  createScheduledJobCommand,
  fleetSelectionProblem,
  getHostMaintenanceCommand,
  listScheduledJobsCommand,
  requestHostUpdateCommand,
  systemClient,
  systemDomain,
} from "./index.js";

/**
 * `admin`: the machine's own administration, which the old grant deny-lists
 * refused to workspace clients (the machine's administration and the
 * command node's fleet policy), and machine-wide diagnostics no workspace
 * client reads. Every other command is `workspace`.
 */
const ADMIN = new Set([
  "record_domain_adapter_usage",
  "get_self_improvement_status",
  "run_self_improvement",
  "get_fleet_update",
  "start_fleet_update",
  "get_fleet_update_policy",
  "set_fleet_update_policy",
  "record_renderer_errors",
  "get_database_stats",
  "plan_diagnostics_bundle",
  "plan_diagnostics_bundle_with_container_logs",
  "read_diagnostics_bundle",
  "request_host_update_check",
  "request_host_update",
  "cancel_host_update",
  "request_host_restart",
  "cancel_host_restart",
  "start_host_toolchain_repair",
  "start_host_image_update",
  "set_host_update_channel",
  "set_host_gh_channel",
  "update_worktree_locations",
  // Machine-wide diagnostics without a workspace caller.
  "get_compatibility_path_usage",
  "get_recurring_work_diagnostics",
  "get_progressive_read_metrics",
  "get_artifact_metrics",
  "get_push_metrics",
  "reconcile_workflow_scheduling",
]);

/** `internal`: Orkestrator home reads and the leaf side of self-improvement runs. */
const INTERNAL = new Set([
  "read_orkestrator_home",
  "collect_self_improvement_diagnostics",
  "collect_self_improvement_conversations",
]);

/** Commands added after version 1. */
const SINCE: Record<string, number> = {
  read_orkestrator_home: 2,
  get_fleet_update: 2,
  start_fleet_update: 2,
  collect_self_improvement_diagnostics: 2,
  collect_self_improvement_conversations: 2,
  set_terminal_stream_events: 2,
};

const CRITICAL: Record<string, readonly string[]> = {
  start_fleet_update: [
    "installationId",
    "namespace",
    "requestId",
    "nodeIds",
    "drain",
    "maxWaitSeconds",
  ],
  request_host_update: ["version", "drain"],
  cancel_host_update: ["jobId"],
  request_host_restart: ["requestId", "drain"],
  cancel_host_restart: ["jobId"],
  file_bug_report: ["via"],
  create_scheduled_job: ["requestId", "on"],
  update_scheduled_job: ["expectedRevision", "on"],
  run_self_improvement: ["dryRun"],
};

describe("system definitions", () => {
  it("defines the domain's 65 commands once each, since version 1 unless recorded", () => {
    const names = SYSTEM_COMMANDS.map((def) => def.name);
    expect(names).toHaveLength(65);
    expect(new Set(names).size).toBe(65);
    expect(systemDomain).toMatchObject({ name: "system", version: 2, min: 1 });
    for (const def of SYSTEM_COMMANDS) {
      expect(def.domain).toBe(systemDomain);
      expect({ name: def.name, since: def.since }).toEqual({
        name: def.name,
        since: SINCE[def.name] ?? 1,
      });
      expect(def.encoded).toBe(false);
    }
  });

  it("classifies reads with the routing classifier, and access and critical keys as recorded", () => {
    for (const def of SYSTEM_COMMANDS) {
      expect({ name: def.name, read: def.read }).toEqual({
        name: def.name,
        read: isNodeReadCommand(def.name),
      });
      expect({ name: def.name, access: def.access }).toEqual({
        name: def.name,
        access: ADMIN.has(def.name) ? "admin" : INTERNAL.has(def.name) ? "internal" : "workspace",
      });
      expect({ name: def.name, critical: [...def.critical] }).toEqual({
        name: def.name,
        critical: [...(CRITICAL[def.name] ?? [])],
      });
    }
  });

  it("exports every schema as a stable JSON Schema", () => {
    for (const def of SYSTEM_COMMANDS) {
      const args = canonicalJsonSchema(def.args);
      expect(canonicalJsonSchema(def.args)).toEqual(args);
      expect(() => Schema.toJsonSchemaDocument(def.result)).not.toThrow();
    }
  });

  it("drops unknown argument keys and refuses an unknown critical one", () => {
    const decoded = decodeCommandArgs(getHostMaintenanceCommand, { detail: true, future: 1 });
    expect(decoded._tag).toBe("Success");
    if (decoded._tag === "Success") expect(decoded.success).toEqual({ detail: true });
    const refused = decodeCommandArgs(
      getHostMaintenanceCommand,
      { detail: true, future: 1 },
      { critical: ["future"] },
    );
    expect(refused._tag).toBe("Failure");
    // A declared critical key is understood.
    const understood = decodeCommandArgs(
      requestHostUpdateCommand,
      { drain: "when-idle" },
      { critical: ["drain"] },
    );
    expect(understood._tag).toBe("Success");
  });

  it("keeps every key of a model record and still checks the declared ones", () => {
    const listed = {
      schedules: [
        {
          id: "s1",
          name: "Nightly",
          ownerKey: "operator",
          state: "active",
          nextFireAt: null,
          fireCount: 0,
          revision: 1,
          createdAt: "2026-11-07T00:00:00.000Z",
          updatedAt: "2026-11-07T00:00:00.000Z",
          lastFire: null,
          activeFire: null,
          trigger: { kind: "cron", expression: "0 3 * * *" },
          action: { kind: "action", action: "x", input: {} },
        },
      ],
      scheduler: { firing: false, reason: "another-backend" },
      revision: 5,
    };
    const decoded = decodeCommandResult(listScheduledJobsCommand, listed);
    expect(decoded._tag).toBe("Success");
    if (decoded._tag === "Success") expect<unknown>(decoded.success).toEqual(listed);
    const wrong = decodeCommandResult(listScheduledJobsCommand, {
      schedules: [{ ...listed.schedules[0], revision: "1" }],
    });
    expect(wrong._tag).toBe("Failure");
  });

  it("lists its client in DOMAIN_CLIENTS with adapter 2", () => {
    expect(DOMAIN_CLIENTS).toContain(systemClient);
    expect(systemClient.versions).toEqual([2]);
  });
});

interface Sent {
  command: string;
  args: unknown;
  envelope: ContractEnvelopeFields | undefined;
}

function fakeNode(domains: NegotiatedDomains | undefined, answer: (command: string) => unknown) {
  const sent: Sent[] = [];
  const invoked: Array<{ command: string; args: unknown }> = [];
  const usage: Array<[string, number]> = [];
  const options = {
    call: async (def: AnyCommandDef, args: unknown, envelope?: ContractEnvelopeFields) => {
      sent.push({ command: def.name, args, envelope });
      return answer(def.name);
    },
    invoke: async (command: string, args?: Readonly<Record<string, unknown>>) => {
      invoked.push({ command, args });
      return answer(command);
    },
    domains,
    usage: (domain: string, version: number) => usage.push([domain, version]),
  };
  return { sent, invoked, usage, options };
}

const SYSTEM_CURRENT = { system: { min: 1, max: 2 } };
const created = {
  schedule: {
    id: "s1",
    name: "Nightly",
    ownerKey: "operator",
    state: "active",
    nextFireAt: "2026-11-08T03:00:00.000Z",
    fireCount: 0,
    revision: 1,
    createdAt: "2026-11-07T00:00:00.000Z",
    updatedAt: "2026-11-07T00:00:00.000Z",
    fires: [],
    extra: "kept",
  },
  replayed: false,
};
const createArgs = { requestId: "r1", cron: "0 3 * * *", action: { kind: "action" } };

describe("system client", () => {
  it("version 2: typed calls carry the envelope and its critical keys, results decode", async () => {
    const node = fakeNode(SYSTEM_CURRENT, () => created);
    const client = createDomainClient(systemClient, node.options);
    expect(client.version()).toBe(2);
    await expect<unknown>(client.api().create_scheduled_job(createArgs)).resolves.toEqual(created);
    expect(node.sent).toEqual([
      {
        command: createScheduledJobCommand.name,
        args: createArgs,
        envelope: { domain: "system", version: 2, critical: ["requestId"] },
      },
    ]);
    expect(node.invoked).toEqual([]);
    expect(node.usage).toEqual([]);
  });

  it("version 2: a result that does not match its schema is refused", async () => {
    const node = fakeNode(SYSTEM_CURRENT, () => ({ schedule: { id: 1 }, replayed: false }));
    await expect(
      createDomainClient(systemClient, node.options).api().create_scheduled_job(createArgs),
    ).rejects.toThrow("Invalid result from create_scheduled_job");
  });
});

describe("fleet update selection limits", () => {
  it("names the limit a selection breaks and accepts one within them", () => {
    const ids = (count: number, length = 10) =>
      Array.from({ length: count }, (_, i) => String(i).padStart(length, "x"));
    expect(fleetSelectionProblem([])).toBe("Select at least one machine.");
    expect(fleetSelectionProblem(ids(FLEET_UPDATE_LIMITS.maxTargets))).toBeNull();
    expect(fleetSelectionProblem(ids(FLEET_UPDATE_LIMITS.maxTargets + 1))).toBe(
      "Select at most 32 machines in one update.",
    );
    expect(fleetSelectionProblem(ids(30, 70))).toBe(
      "Too many machines for one update. Select fewer machines.",
    );
  });
});
