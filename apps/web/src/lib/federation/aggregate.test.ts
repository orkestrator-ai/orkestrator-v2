import { describe, expect, test } from "bun:test";
import { toNodeEnvironmentSummary } from "@orkestrator/protocol/node-summaries";
import {
  environmentKey,
  environmentRef,
  projectKey,
  projectRef,
  type BackendId,
} from "@orkestrator/protocol/federation";
import {
  activityRows,
  duplicateMachineColors,
  environmentCountText,
  filterMachines,
  isMachineFilterActive,
  machineEnvironmentSubtitle,
  orkestratorSubtitle,
  shownMachineIds,
  toggleMachineFilter,
  type MachineView,
} from "./aggregate";
import type { FederatedEnvironment, FederatedProject } from "./summaries";

function project(backendId: string, id: string, name: string, hint?: string): FederatedProject {
  const ref = projectRef(backendId as BackendId, id);
  return { ref, key: projectKey(ref), name, order: 0, ...(hint ? { repositoryHint: hint } : {}) };
}

function environment(
  backendId: string,
  id: string,
  projectId: string,
  extra: Partial<FederatedEnvironment> = {},
): FederatedEnvironment {
  const ref = environmentRef(backendId as BackendId, id);
  return {
    ref,
    key: environmentKey(ref),
    projectId,
    name: id,
    order: 0,
    status: "running",
    activity: "idle",
    hasUnreadWork: false,
    deleting: false,
    deleteFailure: null,
    deletingSince: null,
    isProjectHome: false,
    ...extra,
  };
}

function machine(id: string, name: string, extra: Partial<MachineView> = {}): MachineView {
  return {
    connectionId: id,
    backendId: `bk_${id}` as BackendId,
    name,
    colorToken: "teal",
    bound: false,
    freshness: "current",
    transport: "connected",
    projects: [],
    environmentsByProject: new Map(),
    truncated: false,
    loadedAt: 1,
    ...extra,
  };
}

const studio = machine("studio", "Studio", {
  bound: true,
  colorToken: "violet",
  projects: [project("bk_studio", "p1", "Orkestrator", "github.com/acme/orkestrator")],
  environmentsByProject: new Map([
    [
      "p1",
      [
        environment("bk_studio", "env-1", "p1", {
          activity: "working",
          activityUpdatedAt: "2026-10-21T10:00:00Z",
          lastActivityAt: "2026-10-21T10:00:00Z",
        }),
      ],
    ],
  ]),
});
const vps = machine("vps", "Linux VPS", {
  colorToken: "blue",
  projects: [project("bk_vps", "p1", "Orkestrator", "github.com/acme/orkestrator")],
  environmentsByProject: new Map([
    [
      "p1",
      [
        environment("bk_vps", "env-1", "p1", {
          activity: "waiting",
          activityUpdatedAt: "2026-10-21T09:00:00Z",
          lastActivityAt: "2026-10-21T09:00:00Z",
        }),
      ],
    ],
  ]),
});
const laptop = machine("laptop", "MacBook Pro", {
  colorToken: "orange",
  transport: "unreachable",
  freshness: "stale",
  projects: [project("bk_laptop", "p9", "Angela Tools")],
  environmentsByProject: new Map([["p9", [environment("bk_laptop", "env-9", "p9")]]]),
});

function totals(
  machines: MachineView[],
  localCount: number,
  extra: { localComplete?: boolean; rosterKnown?: boolean; localActive?: number } = {},
): string | undefined {
  return orkestratorSubtitle({
    machines,
    localCount,
    localActive: extra.localActive ?? 0,
    localComplete: extra.localComplete ?? true,
    rosterKnown: extra.rosterKnown ?? true,
    isWorking: (_machine, row) => row.activity === "working",
  })?.text;
}

describe("aggregate projections", () => {
  test("Orkestrator counts the local list once, other machines' known rows and no project homes", () => {
    const leaf = machine("leaf", "Leaf", {
      environmentsByProject: new Map([
        ["p1", [environment("bk_leaf", "home", "p1", { isProjectHome: true })]],
        ["p2", [environment("bk_leaf", "env-1", "p2")]],
      ]),
    });
    const empty = machine("empty", "Empty");
    // The offline laptop was read before: its cached row is its last known list.
    expect(totals([studio, vps, laptop, leaf, empty], 1)).toBe("5 machines · 0/4 environments");
    expect(totals([leaf], 1)).toBe("2 machines · 0/2 environments");
    // A loaded empty machine and a loaded empty local list are an exact zero.
    expect(totals([empty], 0)).toBe("2 machines · 0 environments");
    expect(totals([], 0)).toBe("1 machine · 0 environments");
  });

  test("Orkestrator counts the working environments of every machine beside the total", () => {
    const leaf = machine("leaf", "Leaf", {
      environmentsByProject: new Map([
        [
          "p1",
          [
            environment("bk_leaf", "home", "p1", { isProjectHome: true, activity: "working" }),
            environment("bk_leaf", "env-1", "p1", { activity: "working" }),
            environment("bk_leaf", "env-2", "p1"),
          ],
        ],
      ]),
    });
    // This window's machine comes from the local numbers, never its summary.
    expect(totals([studio, leaf], 3, { localActive: 2 })).toBe("2 machines · 3/5 environments");
    expect(totals([{ ...leaf, truncated: true }], 3, { localActive: 2 })).toBe(
      "2 machines · 3/5+ environments",
    );
  });

  test("an active count is said in words, and a project without environments has none", () => {
    expect(environmentCountText({ active: 8, total: 19 })).toEqual({
      ratio: "8/19",
      text: "8/19 environments",
      spoken: "8 of 19 environments active",
    });
    expect(environmentCountText({ active: 0, total: 19 }).text).toBe("0/19 environments");
    // The noun follows the total.
    expect(environmentCountText({ active: 1, total: 1 })).toMatchObject({
      text: "1/1 environment",
      spoken: "1 of 1 environment active",
    });
    expect(environmentCountText({ active: 8, total: 72 }, true)).toEqual({
      ratio: "8/72+",
      text: "8/72+ environments",
      spoken: "8 of at least 72 environments active",
    });
    expect(environmentCountText({ active: 0, total: 0 })).toEqual({
      ratio: "0",
      text: "0 environments",
      spoken: "0 environments",
    });
    expect(machineEnvironmentSubtitle(8, { active: 8, total: 19 })).toEqual({
      text: "8 machines · 8/19 environments",
      spoken: "8 machines, 8 of 19 environments active",
    });
    expect(machineEnvironmentSubtitle(1, { active: 0, total: 0 })).toEqual({
      text: "1 machine",
      spoken: "1 machine",
    });
  });

  test("Orkestrator never states an exact environment total while a machine is unread", () => {
    const remoteWithOne = machine("leaf", "Leaf", {
      environmentsByProject: new Map([["p2", [environment("bk_leaf", "env-1", "p2")]]]),
    });
    for (const transport of ["connected", "connecting", "unreachable"] as const) {
      const unread = machine("unread", "Unread", { transport, loadedAt: null });
      // Nothing known yet: no zero.
      expect(totals([unread], 0)).toBe("2 machines");
      // Something known: a lower bound, never the total.
      expect(totals([unread], 2)).toBe("2 machines · 0/2+ environments");
      expect(totals([unread, remoteWithOne], 0)).toBe("3 machines · 0/1+ environments");
    }
    // Reading it restores the exact total, zero included.
    expect(totals([machine("unread", "Unread")], 0)).toBe("2 machines · 0 environments");
  });

  test("Orkestrator marks a pending or failed local list as a lower bound", () => {
    const remoteWithOne = machine("leaf", "Leaf", {
      environmentsByProject: new Map([["p2", [environment("bk_leaf", "env-1", "p2")]]]),
    });
    expect(totals([remoteWithOne], 0, { localComplete: false })).toBe(
      "2 machines · 0/1+ environments",
    );
    expect(totals([remoteWithOne], 2, { localComplete: false })).toBe(
      "2 machines · 0/3+ environments",
    );
    expect(totals([], 0, { localComplete: false })).toBe("1 machine");
    expect(totals([remoteWithOne], 2)).toBe("2 machines · 0/3 environments");
  });

  test("Orkestrator shows a truncated machine's rows as a lower bound", () => {
    const capped = machine("big", "Big", {
      truncated: true,
      environmentsByProject: new Map([
        ["p1", [environment("bk_big", "env-1", "p1"), environment("bk_big", "env-2", "p1")]],
      ]),
    });
    expect(totals([capped], 1)).toBe("2 machines · 0/3+ environments");
    expect(totals([{ ...capped, truncated: false }], 1)).toBe("2 machines · 0/3 environments");
  });

  test("Orkestrator drops the machine count until the roster is known", () => {
    expect(totals([], 0, { rosterKnown: false })).toBeUndefined();
    expect(totals([], 3, { rosterKnown: false })).toBe("0/3+ environments");
    expect(totals([vps], 1, { rosterKnown: false })).toBe("0/2+ environments");
    expect(totals([vps], 1)).toBe("2 machines · 0/2 environments");
  });

  test("activity puts attention first and breaks ties deterministically", () => {
    const rows = activityRows([studio, vps, laptop]);
    expect(rows.map((row) => `${row.environment.ref.backendId}/${row.environment.name}`)).toEqual([
      "bk_vps/env-1",
      "bk_laptop/env-9",
      "bk_studio/env-1",
    ]);
  });

  test("newest and oldest first order by activity time, with working rows below", () => {
    const names = (rows: ReturnType<typeof activityRows>) =>
      rows.map((row) => `${row.environment.ref.backendId}/${row.environment.name}`);
    expect(names(activityRows([studio, vps, laptop], "newest"))).toEqual([
      "bk_vps/env-1",
      "bk_laptop/env-9",
      "bk_studio/env-1",
    ]);
    expect(names(activityRows([studio, vps, laptop], "oldest"))).toEqual([
      "bk_laptop/env-9",
      "bk_vps/env-1",
      "bk_studio/env-1",
    ]);
  });

  test("bound rows sort on the activity they display; remote rows on their summary", () => {
    const bound = environment("bk_a", "bound", "p", {
      activity: "idle",
      lastActivityAt: "2026-10-21T12:00:00Z",
    });
    const remote = environment("bk_b", "remote", "p", {
      activity: "idle",
      lastActivityAt: "2026-10-21T09:00:00Z",
    });
    const machines = [
      machine("a", "A", { bound: true, environmentsByProject: new Map([["p", [bound]]]) }),
      machine("b", "B", { environmentsByProject: new Map([["p", [remote]]]) }),
    ];
    const ids = (shown?: (id: string) => "working" | undefined) =>
      activityRows(machines, "priority", shown).map((row) => row.environment.ref.environmentId);
    expect(ids()).toEqual(["bound", "remote"]);
    expect(ids(() => "working")).toEqual(["remote", "bound"]);
    // A remote row never takes a local observation: its row shows its summary.
    expect(ids((id) => (id === "remote" ? "working" : undefined))).toEqual(["bound", "remote"]);
    expect(bound.activity).toBe("idle");
  });

  test("activity orders follow activity independently of snapshot and lease writes", () => {
    const a = environment("bk_a", "a", "p", {
      activity: "working",
      lastActivityAt: "2026-10-21T12:00:00Z",
      activityUpdatedAt: "2026-10-21T09:00:00Z",
    });
    const b = environment("bk_b", "b", "p", {
      activity: "working",
      lastActivityAt: "2026-10-21T11:00:00Z",
      activityUpdatedAt: "2026-10-21T11:00:00Z",
    });
    const machines = [
      machine("a", "A", { environmentsByProject: new Map([["p", [a]]]) }),
      machine("b", "B", { environmentsByProject: new Map([["p", [b]]]) }),
    ];
    const ids = (order: "priority" | "newest" | "oldest") =>
      activityRows(machines, order).map((row) => row.environment.ref.environmentId);
    expect(ids("newest")).toEqual(["a", "b"]);
    expect(ids("oldest")).toEqual(["b", "a"]);
    // Priority recency uses the same activity time (the shared comparator).
    expect(ids("priority")).toEqual(["a", "b"]);

    // Another prompt/completion while the aggregate state remains working.
    b.lastActivityAt = "2026-10-21T13:00:00Z";
    expect(ids("newest")).toEqual(["b", "a"]);
    expect(ids("oldest")).toEqual(["a", "b"]);

    // A snapshot/lease refresh alone must not move the row in any order.
    a.activityUpdatedAt = "2026-10-21T14:00:00Z";
    expect(ids("newest")).toEqual(["b", "a"]);
    expect(ids("oldest")).toEqual(["a", "b"]);
    expect(ids("priority")).toEqual(["b", "a"]);
  });

  test("chronological orders treat invalid/missing activity as undated and keep ID ties stable", () => {
    const timestamp = "2026-10-21T12:00:00Z";
    const a = machine("a", "A", {
      environmentsByProject: new Map([
        [
          "p",
          [
            environment("bk_a", "z", "p", { lastActivityAt: timestamp }),
            environment("bk_a", "a", "p", { lastActivityAt: timestamp }),
            environment("bk_a", "invalid", "p", {
              lastActivityAt: "invalid",
              activityUpdatedAt: timestamp,
            }),
            environment("bk_a", "missing", "p", { activityUpdatedAt: timestamp }),
          ],
        ],
      ]),
    });
    const b = machine("b", "B", {
      environmentsByProject: new Map([
        ["p", [environment("bk_b", "a", "p", { lastActivityAt: timestamp })]],
      ]),
    });
    const ids = (order: "newest" | "oldest") =>
      activityRows([b, a], order).map(
        (row) => `${row.machine.backendId}/${row.environment.ref.environmentId}`,
      );
    expect(ids("newest")).toEqual(["bk_a/a", "bk_a/z", "bk_b/a", "bk_a/invalid", "bk_a/missing"]);
    expect(ids("oldest")).toEqual(["bk_a/invalid", "bk_a/missing", "bk_a/a", "bk_a/z", "bk_b/a"]);
  });

  test("filtering changes presentation only", () => {
    expect(filterMachines([studio, vps, laptop], ["vps"])).toEqual([vps]);
    expect(filterMachines([studio, vps, laptop], ["laptop", "studio"])).toEqual([studio, laptop]);
    expect(filterMachines([studio, vps], [])).toHaveLength(2);
  });

  test("a filter naming no known machine shows every machine", () => {
    expect(filterMachines([studio, vps], ["gone"])).toEqual([studio, vps]);
    expect(Array.from(shownMachineIds([studio, vps], ["gone", "vps"]))).toEqual(["vps"]);
    expect(isMachineFilterActive([studio, vps], ["gone"])).toBe(false);
    expect(isMachineFilterActive([studio, vps], ["studio", "vps"])).toBe(false);
    expect(isMachineFilterActive([studio, vps], ["vps"])).toBe(true);
  });

  test("CL-03: shared colours are reported, never resolved automatically", () => {
    const collisions = duplicateMachineColors([
      { connectionId: "a", colorToken: "teal", name: "A" },
      { connectionId: "b", colorToken: "teal", name: "B" },
      { connectionId: "c", colorToken: "rose", name: "C" },
    ]);
    expect(Array.from(collisions.entries())).toEqual([["teal", ["a", "b"]]]);
  });
});

test("build-active rows sort with working rows on bound and remote machines", () => {
  for (const bound of [true, false]) {
    const view = machine("build", "Build", {
      bound,
      environmentsByProject: new Map([
        [
          "p",
          [
            environment("bk_build", "idle", "p", { order: 0 }),
            environment("bk_build", "build", "p", { order: 1, buildActive: true }),
            environment("bk_build", "working", "p", { order: 2, activity: "working" }),
          ],
        ],
      ]),
    });
    expect(activityRows([view]).map((row) => row.environment.name)).toEqual([
      "idle",
      "build",
      "working",
    ]);
  }
});

test("merged and working rows sink the same way on every machine, in every order", () => {
  const a = machine("a", "A", {
    bound: true,
    environmentsByProject: new Map([
      [
        "p",
        [
          environment("bk_a", "merged", "p", {
            prState: "merged",
            hasUnreadWork: true,
            lastActivityAt: "2026-10-21T15:00:00Z",
          }),
          environment("bk_a", "idle", "p", { lastActivityAt: "2026-10-21T10:00:00Z" }),
        ],
      ],
    ]),
  });
  const b = machine("b", "B", {
    environmentsByProject: new Map([
      [
        "p",
        [
          environment("bk_b", "working", "p", {
            activity: "working",
            lastActivityAt: "2026-10-21T14:00:00Z",
          }),
          environment("bk_b", "open", "p", {
            prState: "open",
            lastActivityAt: "2026-10-21T11:00:00Z",
          }),
          // A machine that predates the field sends no PR state: unmerged here.
          environment("bk_b", "unknown-pr", "p", { lastActivityAt: "2026-10-21T09:00:00Z" }),
        ],
      ],
    ]),
  });
  const ids = (order: "priority" | "newest" | "oldest") =>
    activityRows([a, b], order).map((row) => row.environment.name);
  expect(ids("priority")).toEqual(["open", "idle", "unknown-pr", "working", "merged"]);
  expect(ids("newest")).toEqual(["open", "idle", "unknown-pr", "working", "merged"]);
  expect(ids("oldest")).toEqual(["unknown-pr", "idle", "open", "working", "merged"]);
});

test("raw remote PR readings survive normalization into every federated activity order", () => {
  const raw = [
    { id: "merged-unread", prState: "merged", hasUnreadWork: true },
    { id: "working", prState: "open", agentActivityState: "working" },
    { id: "closed", prState: "closed" },
    { id: "legacy" },
  ];
  const environments = raw.map((row) =>
    toNodeEnvironmentSummary("bk_remote" as BackendId, {
      projectId: "p",
      lastActivityAt: "2026-11-01T10:00:00Z",
      ...row,
    })!,
  );
  expect(environments.map((row) => row.prState)).toEqual(["merged", "open", "closed", undefined]);
  const remote = machine("remote", "Remote", {
    projects: [project("bk_remote", "p", "Project")],
    environmentsByProject: new Map([["p", environments]]),
  });
  for (const order of ["priority", "newest", "oldest"] as const) {
    expect(activityRows([remote], order).map((row) => row.environment.ref.environmentId)).toEqual([
      "closed",
      "legacy",
      "working",
      "merged-unread",
    ]);
  }
});

describe("machine tile and menu filter changes", () => {
  const machines = [{ connectionId: "a" }, { connectionId: "b" }, { connectionId: "c" }];

  test("from every machine shown, a tile click shows only that machine", () => {
    expect(toggleMachineFilter(machines, [], "b")).toEqual(["b"]);
    // A filter naming every machine is not narrowing: it behaves as all.
    expect(toggleMachineFilter(machines, ["a", "b", "c"], "c")).toEqual(["c"]);
  });

  test("further tile clicks add and remove machines, in machine order", () => {
    let filter = toggleMachineFilter(machines, [], "c");
    filter = toggleMachineFilter(machines, filter, "a");
    expect(filter).toEqual(["a", "c"]);
    filter = toggleMachineFilter(machines, filter, "c");
    expect(filter).toEqual(["a"]);
  });

  test("turning off the last shown machine shows every machine again", () => {
    expect(toggleMachineFilter(machines, ["b"], "b")).toEqual([]);
  });

  test("adding back every machine normalises to all", () => {
    expect(toggleMachineFilter(machines, ["a", "b"], "c")).toEqual([]);
  });

  test("an unknown machine id leaves the filter as it is", () => {
    expect(toggleMachineFilter(machines, [], "gone")).toEqual([]);
    expect(toggleMachineFilter(machines, ["a"], "gone")).toEqual(["a"]);
  });
});
