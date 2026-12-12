import { describe, expect, test } from "bun:test";
import type { ProjectTreeEntry } from "@/lib/project-folders";
import type { MachineView } from "@/lib/federation/aggregate";
import type { RepositoryEntry } from "@/lib/federation/environment-list";
import {
  environmentRecency,
  localProjectRecency,
  recencyTime,
  repositoryRecency,
  sortByRecency,
  sortProjectTreeByRecency,
} from "./project-recency";

const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;

describe("recencyTime", () => {
  test("reads a time, and anything missing or unreadable as never", () => {
    expect(recencyTime(at(1))).toBe(Date.parse(at(1)));
    expect(recencyTime(undefined)).toBe(Number.NEGATIVE_INFINITY);
    expect(recencyTime(null)).toBe(Number.NEGATIVE_INFINITY);
    expect(recencyTime("soon")).toBe(Number.NEGATIVE_INFINITY);
  });
});

describe("environmentRecency", () => {
  test("is the newer of the last recorded interaction and the creation", () => {
    expect(environmentRecency({ lastUserInteractionAt: at(4), createdAt: at(2) })).toBe(
      Date.parse(at(4)),
    );
    // Created with an opening prompt: the launch records no interaction.
    expect(environmentRecency({ createdAt: at(3) })).toBe(Date.parse(at(3)));
    expect(environmentRecency({ lastUserInteractionAt: at(1), createdAt: "soon" })).toBe(
      Date.parse(at(1)),
    );
    expect(environmentRecency({})).toBe(Number.NEGATIVE_INFINITY);
  });
});

describe("sortByRecency", () => {
  test("newest first, undated last, ties in the given order", () => {
    const items = [
      { id: "undated-1", time: Number.NEGATIVE_INFINITY },
      { id: "old", time: 1 },
      { id: "tie-a", time: 5 },
      { id: "undated-2", time: Number.NEGATIVE_INFINITY },
      { id: "tie-b", time: 5 },
      { id: "new", time: 9 },
    ];
    expect(sortByRecency(items, (item) => item.time).map((item) => item.id)).toEqual([
      "new",
      "tie-a",
      "tie-b",
      "old",
      "undated-1",
      "undated-2",
    ]);
  });
});

describe("localProjectRecency", () => {
  test("takes the newest of a project's environments and its coordinator prompt", () => {
    const recency = localProjectRecency(
      [
        { projectId: "a", lastUserInteractionAt: at(1) },
        { projectId: "a", lastUserInteractionAt: at(3) },
        { projectId: "b", lastUserInteractionAt: at(2) },
        { projectId: "c", lastUserInteractionAt: null },
        { projectId: "d", lastUserInteractionAt: "garbled" },
        { projectId: "f", createdAt: at(6) },
      ],
      new Map([
        ["b", at(5)],
        ["e", at(4)],
      ]),
    );
    expect(Object.fromEntries(recency)).toEqual({
      a: Date.parse(at(3)),
      b: Date.parse(at(5)),
      e: Date.parse(at(4)),
      f: Date.parse(at(6)),
    });
  });
});

describe("sortProjectTreeByRecency", () => {
  const project = (id: string) => ({ id });
  const tree: ProjectTreeEntry<{ id: string }>[] = [
    { kind: "project", project: project("quiet") },
    {
      kind: "folder",
      name: "Work",
      key: "work",
      projects: [project("work-old"), project("work-new"), project("work-quiet")],
    },
    { kind: "project", project: project("recent") },
    { kind: "project", project: project("never") },
  ];

  test("orders entries by their newest project and folder members among themselves", () => {
    const recency = new Map([
      ["quiet", 1],
      ["work-old", 2],
      ["work-new", 8],
      ["recent", 9],
    ]);
    const sorted = sortProjectTreeByRecency(tree, recency);
    expect(
      sorted.map((entry) =>
        entry.kind === "project"
          ? entry.project.id
          : `${entry.name}[${entry.projects.map((member) => member.id).join(",")}]`,
      ),
    ).toEqual(["recent", "Work[work-new,work-old,work-quiet]", "quiet", "never"]);
    // The manual tree is left as it was.
    expect(tree[1]).toMatchObject({
      projects: [{ id: "work-old" }, { id: "work-new" }, { id: "work-quiet" }],
    });
  });

  test("with no activity at all it is the manual order", () => {
    expect(sortProjectTreeByRecency(tree, new Map())).toEqual(tree);
  });
});

describe("repositoryRecency", () => {
  const machine = (
    bound: boolean,
    environments: Record<string, { lastUserInteractionAt?: string; createdAt?: string }[]>,
  ): MachineView =>
    ({
      bound,
      environmentsByProject: new Map(Object.entries(environments)),
    }) as unknown as MachineView;
  const member = (view: MachineView, projectId: string, lastCoordinatorPromptAt?: string) =>
    ({
      machine: view,
      project: { ref: { projectId }, lastCoordinatorPromptAt },
    }) as unknown as RepositoryEntry["members"][number];

  test("dates another machine's new environment by its creation", () => {
    // A project here with an older interaction, and a repository whose only
    // environment was just created (with its opening prompt) on another machine.
    const here = machine(true, { p: [{ lastUserInteractionAt: at(2), createdAt: at(1) }] });
    const there = machine(false, { q: [{ createdAt: at(9) }] });
    expect(repositoryRecency({ members: [member(here, "p")] }, new Map())).toBe(Date.parse(at(2)));
    expect(repositoryRecency({ members: [member(there, "q")] }, new Map())).toBe(Date.parse(at(9)));
  });

  test("is the newest environment activity across machines", () => {
    const here = machine(true, { p: [{ lastUserInteractionAt: at(2) }] });
    const there = machine(false, { q: [{ lastUserInteractionAt: at(6) }, {}] });
    expect(repositoryRecency({ members: [member(here, "p"), member(there, "q")] }, new Map())).toBe(
      Date.parse(at(6)),
    );
  });

  test("uses the coordinator time supplied by each project's owning machine", () => {
    const here = machine(true, { p: [] });
    const there = machine(false, { p: [{ lastUserInteractionAt: at(1) }] });
    const prompts = new Map([["p", at(7)]]);
    expect(repositoryRecency({ members: [member(here, "p")] }, prompts)).toBe(Date.parse(at(7)));
    expect(repositoryRecency({ members: [member(there, "p", at(5))] }, prompts)).toBe(
      Date.parse(at(5)),
    );
    // Another machine's project with the same id is not this window's coordinator.
    expect(repositoryRecency({ members: [member(there, "p")] }, prompts)).toBe(Date.parse(at(1)));
    expect(repositoryRecency({ members: [member(machine(false, {}), "x")] }, prompts)).toBe(
      Number.NEGATIVE_INFINITY,
    );
  });
});
