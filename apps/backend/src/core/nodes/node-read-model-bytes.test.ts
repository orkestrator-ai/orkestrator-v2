/**
 * What a command node's summary reads of a leaf cost (network-bytes plan
 * 2003): an unchanged project answers `unchanged`, icons cross once per hash,
 * a change names its project, a connection costs one hydrate, and a leaf
 * that predates all of it still summarizes.
 */
import { afterEach, expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { NODE_SUMMARY_CHANGED_EVENT } from "@orkestrator/protocol/node-summaries";
import { GATEWAY_RECONCILE_REQUIRED_EVENT } from "@orkestrator/protocol/gateway-event-stream";

import { conditionalSnapshot } from "../commands/terminal.js";
import {
  settle,
  stopTestNodeNetworks,
  TestNodeNetwork,
  waitUntil,
  type TestNode,
} from "./node-network-test-support.js";
import {
  boundSummaryIcons,
  parseKnownIconHashes,
  withIconHashes,
} from "./project-summary-icons.js";

afterEach(async () => {
  await stopTestNodeNetworks();
});

const LEAF = "bk_leaf" as BackendId;

interface LeafData {
  projects: Array<{ id: string; name: string; icon?: string }>;
  rows: Map<string, Array<Record<string, unknown>>>;
}

/** Bytes of each `/invoke` as it crosses: the request body and the answer body. */
interface Traffic {
  bytes: number;
  calls: Array<{ command: string; args: Record<string, unknown>; result: unknown }>;
}

/**
 * A leaf answering the two summary reads as a current backend does (the
 * registry's own helpers), or, with `legacy`, as one that predates
 * `knownDigest` and `knownIconHashes` and so ignores them.
 */
function serveSummaries(leaf: TestNode, data: LeafData, options: { legacy?: boolean } = {}) {
  const traffic: Traffic = { bytes: 0, calls: [] };
  const record = (command: string, args: Record<string, unknown>, result: unknown) => {
    traffic.calls.push({ command, args, result });
    traffic.bytes += JSON.stringify({ command, args }).length + JSON.stringify({ result }).length;
    return result;
  };
  leaf.commands.set("get_projects", (args) => {
    const bounded = boundSummaryIcons(data.projects.map((project) => ({ ...project })));
    return record(
      "get_projects",
      args,
      options.legacy || args.knownIconHashes === undefined
        ? bounded
        : withIconHashes(bounded, parseKnownIconHashes(args.knownIconHashes)),
    );
  });
  leaf.commands.set("get_environment_snapshots", (args) => {
    const rows = data.rows.get(String(args.projectId)) ?? [];
    return record(
      "get_environment_snapshots",
      args,
      options.legacy ? rows : conditionalSnapshot(rows, args.knownDigest),
    );
  });
  return traffic;
}

function fixture(projects: number, environmentsPerProject: number, icon?: string): LeafData {
  const data: LeafData = { projects: [], rows: new Map() };
  for (let p = 0; p < projects; p += 1) {
    const projectId = `p${p}`;
    data.projects.push({
      id: projectId,
      name: `Project ${p}`,
      ...(icon ? { icon: `${icon}${p}` } : {}),
    });
    data.rows.set(
      projectId,
      Array.from({ length: environmentsPerProject }, (_, e) => ({
        id: `${projectId}-e${e}`,
        projectId,
        name: `feature-${p}-${e}`,
        branch: `feature/${p}-${e}`,
        status: "running",
        agentActivityState: "idle",
        lastActivityAt: "2026-12-01T00:00:00.000Z",
        worktreePath: `/home/someone/worktrees/feature-${p}-${e}`,
        createdAt: "2026-11-01T00:00:00.000Z",
        prState: "open",
        hasMergeConflicts: false,
        order: e,
      })),
    );
  }
  return data;
}

async function connectLeaf(data: LeafData, options: { legacy?: boolean } = {}) {
  const network = new TestNodeNetwork();
  const command = await network.add("command", { forceRegistration: true });
  const leaf = await network.add("leaf");
  const traffic = serveSummaries(leaf, data, options);
  await command.service.addNode({
    routes: [{ id: "primary" as never, kind: "https", enabled: true, origin: leaf.origin }],
    token: leaf.token,
  });
  const model = command.portal.readModel;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await settle(10);
    const node = (await model.summaries()).nodes[0];
    if (node?.loadedAt !== null && node?.loadedAt !== undefined) break;
  }
  await settle(20);
  return { network, command, leaf, traffic, model };
}

function summaryChanges(command: TestNode): Array<Record<string, unknown>> {
  return command.events
    .filter((entry) => entry.event === NODE_SUMMARY_CHANGED_EVENT)
    .map((entry) => entry.payload as Record<string, unknown>);
}

test("an idle 200-environment leaf answers unchanged and costs under 2 KB a reconciliation pass", async () => {
  const icon = `data:image/png;base64,${"A".repeat(40 * 1024)}`;
  const { traffic, model } = await connectLeaf(fixture(4, 50, icon));
  const first = (await model.summaries()).nodes[0]!;
  expect(first.environments).toHaveLength(200);
  expect(first.projects.every((project) => project.icon?.startsWith(icon))).toBe(true);

  traffic.bytes = 0;
  traffic.calls.length = 0;
  await model.requestHydrate(LEAF);
  const snapshots = traffic.calls.filter((call) => call.command === "get_environment_snapshots");
  expect(snapshots).toHaveLength(4);
  for (const call of snapshots) {
    expect(call.result).toMatchObject({ unchanged: true });
    expect(call.result).not.toHaveProperty("value");
  }
  // No icon bytes either: the leaf named each icon the command node holds.
  expect(JSON.stringify(traffic.calls[0]!.result)).not.toContain("AAAA");
  expect(traffic.bytes).toBeLessThan(2 * 1024);
  const again = (await model.summaries()).nodes[0]!;
  expect(again.environments).toEqual(first.environments);
  expect(again.projects).toEqual(first.projects);
});

test("a project whose pull request state changed answers with its rows", async () => {
  const data = fixture(2, 3);
  const { traffic, model } = await connectLeaf(data);
  data.rows.get("p1")![0]!.prState = "merged";
  traffic.calls.length = 0;
  await model.requestHydrate(LEAF);
  const answers = new Map(
    traffic.calls
      .filter((call) => call.command === "get_environment_snapshots")
      .map((call) => [call.args.projectId, call.result as { unchanged: boolean }]),
  );
  expect(answers.get("p0")?.unchanged).toBe(true);
  expect(answers.get("p1")?.unchanged).toBe(false);
  const row = (await model.summaries()).nodes[0]!.environments.find(
    (e) => e.ref.environmentId === "p1-e0",
  );
  expect(row?.prState).toBe("merged");
});

test("an icon crosses from the leaf once per hash", async () => {
  const icon = `data:image/png;base64,${"B".repeat(8 * 1024)}`;
  const data = fixture(2, 1, icon);
  const { traffic, model } = await connectLeaf(data);
  const iconBytes = () =>
    traffic.calls
      .filter((call) => call.command === "get_projects")
      .reduce((sum, call) => sum + (JSON.stringify(call.result).match(/BBBB/g)?.length ?? 0), 0);
  // The connect read carried both icons.
  expect(iconBytes()).toBeGreaterThan(0);
  traffic.calls.length = 0;
  await model.requestHydrate(LEAF);
  await model.requestHydrate(LEAF);
  expect(iconBytes()).toBe(0);
  // A new icon crosses once, then is named again.
  data.projects[0]!.icon = `data:image/png;base64,${"C".repeat(8 * 1024)}`;
  traffic.calls.length = 0;
  await model.requestHydrate(LEAF);
  await model.requestHydrate(LEAF);
  const sent = traffic.calls
    .filter((call) => call.command === "get_projects")
    .map(
      (call) => (call.result as Array<{ icon?: string }>).filter((project) => project.icon).length,
    );
  expect(sent).toEqual([1, 0]);
  const projects = (await model.summaries()).nodes[0]!.projects;
  expect(projects[0]!.icon).toBe(data.projects[0]!.icon);
  expect(projects[1]!.icon).toBe(data.projects[1]!.icon);
  // A window that holds an icon gets its name alone.
  const named = (
    await model.summaries(undefined, { knownIconHashes: new Set([projects[1]!.iconHash!]) })
  ).nodes[0]!.projects;
  expect(named[0]!.icon).toBe(projects[0]!.icon);
  expect(named[1]).not.toHaveProperty("icon");
  expect(named[1]!.iconHash).toBe(projects[1]!.iconHash);
});

test("a change in one project is announced by name and read alone; the whole node stays readable", async () => {
  const data = fixture(3, 2);
  const { command, leaf, model } = await connectLeaf(data);
  // Connecting announces the whole node once its batch window (50 ms) closes.
  // Take the baseline only after it: while it is still pending, it absorbs
  // the project change below and the scoped announcement never happens.
  const wholeNode = () =>
    summaryChanges(command).filter((change) => change.nodeId === LEAF && !("projectIds" in change))
      .length;
  await waitUntil(() => wholeNode() > 0, "the connect announcement");
  let quiet = summaryChanges(command).length;
  await waitUntil(async () => {
    const seen = summaryChanges(command).length;
    if (seen !== quiet) {
      quiet = seen;
      return false;
    }
    await Bun.sleep(100);
    return summaryChanges(command).length === seen;
  }, "announcements to go quiet");
  const before = summaryChanges(command).length;
  data.rows.get("p2")![1]!.agentActivityState = "working";
  leaf.emit("resource-changed", {
    resource: "environment",
    id: "p2-e1",
    projectId: "p2",
    revision: 1,
  });
  // The announcement may wait out the per-node interval (1 s).
  await waitUntil(() => summaryChanges(command).length > before, "the project announcement");
  const change = summaryChanges(command)[before]!;
  expect(change).toMatchObject({ nodeId: LEAF, projectIds: ["p2"] });

  const partial = (await model.summaries([LEAF], { projectIds: ["p2"] })).nodes[0]!;
  expect(partial.projectIds).toEqual(["p2"]);
  expect(partial.environments.map((row) => row.ref.environmentId)).toEqual(["p2-e0", "p2-e1"]);
  expect(partial.projects).toHaveLength(3);
  const whole = (await model.summaries([LEAF])).nodes[0]!;
  expect(whole).not.toHaveProperty("projectIds");
  expect(whole.environments).toHaveLength(6);
});

test("a connection costs one hydrate, and a stream resumed by cursor reads nothing until a reconcile frame", async () => {
  const { leaf } = await connectLeaf(fixture(1, 1));
  const projectReads = () => leaf.received.filter((call) => call.command === "get_projects").length;
  expect(projectReads()).toBe(1);
  leaf.dropStreams();
  // The stream reopens after its one-second backoff, resuming by cursor.
  for (let attempt = 0; attempt < 40 && leaf.streams.size === 0; attempt += 1) await Bun.sleep(50);
  expect(leaf.streams.size).toBe(1);
  await settle(20);
  expect(projectReads()).toBe(1);
  leaf.emit(GATEWAY_RECONCILE_REQUIRED_EVENT, {});
  for (let attempt = 0; attempt < 40 && projectReads() === 1; attempt += 1) await settle(10);
  expect(projectReads()).toBe(2);
});

test("a leaf that predates conditional reads and icon hashes still summarizes", async () => {
  const icon = `data:image/png;base64,${"D".repeat(4 * 1024)}`;
  const data = fixture(2, 2, icon);
  const { traffic, model } = await connectLeaf(data, { legacy: true });
  traffic.calls.length = 0;
  await model.requestHydrate(LEAF);
  const node = (await model.summaries()).nodes[0]!;
  expect(node.freshness).toBe("current");
  expect(node.environments).toHaveLength(4);
  expect(node.projects.map((project) => project.icon)).toEqual(
    data.projects.map((project) => project.icon),
  );
  // The command node names icons itself, so its windows still get them by hash.
  expect(node.projects.every((project) => /^[0-9a-f]{32}$/.test(project.iconHash ?? ""))).toBe(
    true,
  );
  // The older leaf was asked with the new arguments and answered as before.
  const snapshot = traffic.calls.find((call) => call.command === "get_environment_snapshots")!;
  expect(snapshot.args).toHaveProperty("knownDigest");
  expect(Array.isArray(snapshot.result)).toBe(true);
});
