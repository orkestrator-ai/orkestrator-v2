import { describe, expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { toNodeProjectSummary } from "@orkestrator/protocol/node-summaries";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import type { homeFleet } from "../coordinator/index.js";
import { NodeUnavailableError } from "../nodes/index.js";
import { HOME_WAITING_PAGE, readWaitingOnUser } from "./home-waiting.js";

type Fleet = ReturnType<typeof homeFleet>;
type Row = { id: string; projectId: string; since: string | null; [field: string]: unknown };

const minute = (value: number) => new Date(Date.UTC(2026, 11, 1, 9, value)).toISOString();

/** One project per ID and machine; `machines` maps a node to what its own list answers. */
function world(
  machines: Record<
    string,
    { projects: string[]; reachable?: boolean; truncated?: boolean; items?: Row[]; fail?: unknown }
  >,
) {
  const copyOf = (nodeId: string, id: string) =>
    toNodeProjectSummary(
      nodeId as BackendId,
      { id, name: id, gitUrl: `https://github.com/team/${id}.git` },
      0,
    )!;
  const entries = Object.entries(machines);
  const fleet = {
    machines: entries.map(([nodeId, machine], index) => ({
      nodeId,
      machine: `Machine ${nodeId}`,
      local: index === 0,
      reachable: machine.reachable ?? true,
      truncated: machine.truncated ?? false,
      projects: machine.projects.map((id) => copyOf(nodeId, id)),
    })),
    projects: entries.flatMap(([nodeId, machine]) =>
      machine.projects.map((id) => ({
        reachable: machine.reachable ?? true,
        project: { key: `key-${id}`, label: `team/${id}` },
        copies: [{ project: copyOf(nodeId, id) }],
      })),
    ),
  } as unknown as Fleet;
  const asked: string[] = [];
  const answer = (
    nodeId: string,
    args: { projectIds: string[]; after: { since: string; id: string } | null; limit: number },
  ) => {
    asked.push(nodeId);
    const machine = machines[nodeId]!;
    if (machine.fail) throw machine.fail;
    const order = (item: Row) => [item.since ?? "~", item.id] as const;
    const items = (machine.items ?? []).toSorted((left, right) =>
      order(left).join("\0") < order(right).join("\0") ? -1 : 1,
    );
    const { after } = args;
    return {
      items: items
        .filter((item) => {
          const [since, id] = order(item);
          return !after || since > after.since || (since === after.since && id > after.id);
        })
        .slice(0, args.limit),
      total: items.length,
      projects: args.projectIds.map((projectId) => ({
        projectId,
        found: true,
        repositoryHint: `github.com/team/${projectId}`,
        count: items.filter((item) => item.projectId === projectId).length,
        unreadable: [] as string[],
      })),
    };
  };
  const invoke = (async (command: string, args: Record<string, unknown>) => {
    if (command === "invoke_on_node")
      return {
        outcome: "ok",
        result: answer(args.nodeId as string, args.args as never),
      };
    return answer(entries[0]![0], args as never);
  }) as unknown as ControlMcpInvoker;
  return { fleet, invoke, asked, answer };
}

const row = (id: string, projectId: string, since: string | null, extra = {}): Row => ({
  id,
  projectId,
  since,
  kind: "question",
  title: `Title ${id}`,
  ...extra,
});

describe("everything waiting on the user, across machines", () => {
  test("merges each machine's list by start time and names the place of every item", async () => {
    const { fleet, invoke } = world({
      bk_a: {
        projects: ["app", "site"],
        items: [
          row("1", "app", minute(4), { environmentId: "e1", environmentName: "Env", tabId: "t" }),
          row("2", "site", null, { kind: "error", coordinator: "Main" }),
        ],
      },
      bk_b: { projects: ["api"], items: [row("1", "api", minute(2), { kind: "approval" })] },
    });
    const answer = await readWaitingOnUser(invoke, fleet);
    expect(answer).toMatchObject({ total: 3, nextCursor: null, unknownTotal: 0, unknown: [] });
    expect(answer.items).toEqual([
      expect.objectContaining({
        project: "team/api",
        machine: "Machine bk_b",
        kind: "approval",
        title: "Title 1",
        since: minute(2),
      }),
      expect.objectContaining({
        project: "team/app",
        machine: "Machine bk_a",
        environment: "Env",
        environmentId: "e1",
        since: minute(4),
      }),
      expect.objectContaining({ project: "team/site", coordinator: "Main", kind: "error" }),
    ]);
  });

  test("more than a page reports the full total and the rest stays readable, once each", async () => {
    // Shared times across machines, and items with none, cross page boundaries.
    const many = (prefix: string, projectId: string, count: number) =>
      Array.from({ length: count }, (_, index) =>
        row(
          `${prefix}${String(index).padStart(3, "0")}`,
          projectId,
          index % 10 === 9 ? null : minute(index % 3),
        ),
      );
    const { fleet, invoke } = world({
      bk_a: { projects: ["app"], items: many("i", "app", 70) },
      bk_b: { projects: ["api"], items: many("i", "api", 65) },
    });
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await readWaitingOnUser(invoke, fleet, cursor ? { cursor } : {});
      pages += 1;
      expect(page.total).toBe(135);
      expect(page.items.length).toBeLessThanOrEqual(HOME_WAITING_PAGE);
      seen.push(...page.items.map((item) => `${item.nodeId}:${item.title}`));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(135);
    expect(new Set(seen).size).toBe(135);
  });

  test("offline, older, slow and failing machines are unknown, never nothing waiting", async () => {
    const { fleet, invoke } = world({
      bk_a: { projects: ["app"] },
      bk_off: { projects: ["offline"], reachable: false },
      bk_empty: { projects: [], reachable: false },
      bk_old: {
        projects: ["older"],
        fail: new Error(unknownBackendCommandMessage("list_waiting_on_user")),
      },
      bk_gone: { projects: ["gone"], fail: new NodeUnavailableError("gone") },
      bk_bad: { projects: ["broken"], fail: new Error("secret path /home/someone") },
      bk_many: { projects: ["many"], truncated: true },
    });
    const slow = world({ bk_a: { projects: [] }, bk_slow: { projects: ["slow"] } });
    const answer = await readWaitingOnUser(invoke, fleet);
    expect(answer.items).toEqual([]);
    expect(answer.unknownTotal).toBe(6);
    expect(answer.unknown).toEqual([
      {
        machine: "Machine bk_bad",
        project: "team/broken",
        reason: "It could not be read.",
      },
      {
        machine: "Machine bk_empty",
        reason: "It is not connected and its projects are not known.",
      },
      { machine: "Machine bk_gone", project: "team/gone", reason: "It is not connected." },
      { machine: "Machine bk_many", reason: "It has more projects than could be listed." },
      {
        machine: "Machine bk_off",
        project: "team/offline",
        reason: "Its machine is not connected.",
      },
      {
        machine: "Machine bk_old",
        project: "team/older",
        reason: "It runs an older version without this list.",
      },
    ]);
    const timedOut = await readWaitingOnUser(
      (() => new Promise(() => undefined)) as unknown as ControlMcpInvoker,
      slow.fleet,
      { timeoutMs: 5 },
    );
    expect(timedOut.unknown).toEqual([
      { machine: "Machine bk_slow", project: "team/slow", reason: "It did not answer in time." },
    ]);
  });

  test("a project its machine cannot confirm is unknown and its items are left out", async () => {
    const { fleet, answer } = world({
      bk_a: {
        projects: ["moved", "gone", "silent", "partly"],
        items: [row("1", "moved", minute(1)), row("2", "partly", minute(2))],
      },
    });
    const invoke = (async (_command: string, args: never) => {
      const reply = answer("bk_a", args);
      const [moved, gone, _silent, partly] = reply.projects;
      return {
        ...reply,
        projects: [
          { ...moved, repositoryHint: "github.com/other/repo" },
          { ...gone, found: false },
          { ...partly, unreadable: ["environment Env two"] },
        ],
      };
    }) as unknown as ControlMcpInvoker;
    const result = await readWaitingOnUser(invoke, fleet);
    expect(result.total).toBe(1);
    expect(result.items.map((item) => item.project)).toEqual(["team/partly"]);
    expect(result.unknown.map(({ project, reason }) => `${project}: ${reason}`)).toEqual([
      "team/gone: It is no longer on that machine.",
      "team/moved: Its repository changed; read the project list again.",
      "team/partly: Could not read environment Env two.",
      "team/silent: Its machine did not report on it.",
    ]);
  });

  test("keys narrow the read to those projects' machines and name keys that are not visible", async () => {
    const { fleet, invoke, asked } = world({
      bk_a: { projects: ["app"], items: [row("1", "app", minute(1))] },
      bk_b: { projects: ["api"], items: [row("1", "api", minute(2))] },
      bk_off: { projects: ["offline"], reachable: false },
    });
    const answer = await readWaitingOnUser(invoke, fleet, { keys: ["key-api", "key-none"] });
    expect(asked).toEqual(["bk_b"]);
    expect(answer).toMatchObject({ total: 1, unknown: [], notVisible: ["key-none"] });
    await expect(readWaitingOnUser(invoke, fleet, { cursor: "not-a-cursor" })).rejects.toThrow(
      "Unknown cursor",
    );
  });

  test("only known, bounded fields of another machine's answer are passed on", async () => {
    const { fleet, invoke } = world({
      bk_a: { projects: [] },
      bk_b: {
        projects: ["api"],
        items: [
          row("1", "api", minute(1), { title: "x".repeat(5_000), transcript: "private words" }),
          row("2", "someone-elses", minute(1), { title: "not selected" }),
        ],
      },
    });
    const answer = await readWaitingOnUser(invoke, fleet);
    expect(answer.items).toHaveLength(1);
    expect(answer.items[0]!.title).toHaveLength(200);
    expect(JSON.stringify(answer)).not.toMatch(/private words|not selected/);
  });
});
