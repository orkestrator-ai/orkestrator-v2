import { describe, expect, test } from "bun:test";
import type { BackendId } from "./federation.js";
import { toNodeProjectSummary } from "./node-summaries.js";
import { emptyPortalLayout } from "./portal-layout.js";
import {
  buildRepositoryTree,
  mergeOrder,
  orderMachines,
  repositoryLabel,
  repositoryOpenTarget,
  repositoryProjectList,
  shownMachineIds,
} from "./repository-list.js";

const repo = "github.com/group/team/app";

function machine(id: string, projects: Array<{ id: string; repo?: boolean }>) {
  return {
    backendId: id,
    connectionId: id,
    projects: projects.map((project, index) =>
      toNodeProjectSummary(
        id as BackendId,
        {
          id: project.id,
          name: project.id,
          gitUrl: project.repo ? `https://${repo}.git` : undefined,
        },
        index,
      )!,
    ),
  };
}

describe("shownMachineIds", () => {
  const machines = [{ connectionId: "a" }, { connectionId: "b" }];

  test("an empty filter shows every machine", () => {
    expect(shownMachineIds(machines, [])).toEqual(new Set(["a", "b"]));
  });

  test("a filter shows only the machines it names", () => {
    expect(shownMachineIds(machines, ["b", "gone"])).toEqual(new Set(["b"]));
  });

  test("a filter naming no known machine falls back to all of them", () => {
    expect(shownMachineIds(machines, ["gone"])).toEqual(new Set(["a", "b"]));
  });
});

describe("mergeOrder", () => {
  test("keeps the stored order and anchors each new entry after its default predecessor", () => {
    // "b" follows "a", and "d" follows "c", wherever the user moved them.
    expect(mergeOrder(["c", "a"], ["a", "b", "c", "d"])).toEqual(["c", "d", "a", "b"]);
  });

  test("puts a new entry with no stored predecessor first and keeps retired stored entries", () => {
    expect(mergeOrder(["gone", "b"], ["x", "b"])).toEqual(["x", "gone", "b"]);
  });

  test("with nothing stored it is the defaults", () => {
    expect(mergeOrder([], ["a", "b"])).toEqual(["a", "b"]);
  });
});

describe("orderMachines", () => {
  const machines = [machine("bk_first", []), machine("bk_self", []), machine("bk_second", [])];

  test("puts the command node first until the user moves it", () => {
    expect(
      orderMachines(machines, emptyPortalLayout(), "bk_self").map((m) => m.connectionId),
    ).toEqual(["bk_self", "bk_first", "bk_second"]);
  });

  test("follows the stored machine order", () => {
    expect(
      orderMachines(
        machines,
        { machineOrder: ["bk_second", "bk_self", "bk_first"] },
        "bk_self",
      ).map((m) => m.connectionId),
    ).toEqual(["bk_second", "bk_self", "bk_first"]);
  });
});

describe("repository grouping and the heading's target", () => {
  const self = machine("bk_self", [{ id: "self", repo: true }]);
  const first = machine("bk_first", [{ id: "copy", repo: true }, { id: "solo" }]);
  const second = machine("bk_second", [{ id: "copy", repo: true }]);
  const machines = [self, first, second];

  function groups(shown: Set<string>, layout = emptyPortalLayout()) {
    return buildRepositoryTree(repositoryProjectList(machines, shown, layout, "bk_self").shown);
  }

  test("groups copies by repository and leaves a project without one on its own", () => {
    const tree = groups(new Set(["bk_self", "bk_first", "bk_second"]));
    expect(tree.map((entry) => (entry.kind === "folder" ? entry.name : entry.project.id))).toEqual([
      repo,
      first.projects[1]!.key,
    ]);
    expect(repositoryLabel(repo)).toBe("group/team/app");
  });

  test("the heading opens the command node's copy even when another comes first", () => {
    const layout = emptyPortalLayout();
    layout.repositoryOrder = [second.projects[0]!.key, self.projects[0]!.key];
    const [group] = groups(new Set(["bk_self", "bk_first", "bk_second"]), layout);
    if (group?.kind !== "folder") throw new Error("expected a repository group");
    expect(group.projects[0]!.machine.backendId).toBe("bk_second");
    expect(repositoryOpenTarget(group.projects, "bk_self")?.machine.backendId).toBe("bk_self");
  });

  test("without a shown command copy the heading opens the first shown copy in saved order", () => {
    const layout = emptyPortalLayout();
    layout.repositoryOrder = [second.projects[0]!.key, first.projects[0]!.key];
    const [group] = groups(new Set(["bk_first", "bk_second"]), layout);
    if (group?.kind !== "folder") throw new Error("expected a repository group");
    expect(repositoryOpenTarget(group.projects, "bk_self")?.machine.backendId).toBe("bk_second");
    expect(repositoryOpenTarget([], "bk_self")).toBeNull();
  });
});
