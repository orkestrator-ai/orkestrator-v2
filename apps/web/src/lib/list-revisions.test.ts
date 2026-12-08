import { afterEach, expect, mock, test } from "bun:test";
import { UNKNOWN_LIST_REVISION } from "@/lib/backend/projects-environments";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import {
  forgetListParts,
  forgetListRevision,
  heldListParts,
  listPartRevisionFor,
  listRevisionFor,
  pipelineListTokens,
  readListRows,
  recordListPart,
  recordListRevision,
} from "./list-revisions";

const windows: WindowScope[] = [];

afterEach(() => {
  for (const windowScope of windows.splice(0)) windowScope.dispose();
});

function openScope() {
  const windowScope = new WindowScope();
  windows.push(windowScope);
  return windowScope.open({
    role: "command",
    client: new FakeNodeClient({ nodeId: "bk_leaf" as never }),
  });
}

const knowledge = { generation: "a".repeat(32), revision: "b".repeat(32) };
const later = { generation: "a".repeat(32), revision: "c".repeat(32) };

test("a held revision answers only while the store holds the exact rows it was read with", () => {
  const scope = openScope();
  const rows = [{ id: "p1" }];
  recordListRevision(scope, "project", knowledge, rows);
  expect(listRevisionFor(scope, "project", rows)).toEqual(knowledge);
  // A written store holds a new array, even with equal content.
  expect(listRevisionFor(scope, "project", [{ id: "p1" }])).toBeNull();
  forgetListRevision(scope, "project");
  expect(listRevisionFor(scope, "project", rows)).toBeNull();
  recordListRevision(scope, "project", knowledge, rows);
  recordListRevision(scope, "project", null, rows);
  expect(listRevisionFor(scope, "project", rows)).toBeNull();
});

test("an unchanged answer confirms the held rows without a body", async () => {
  const scope = openScope();
  const rows = [{ id: "p1" }];
  recordListRevision(scope, "project", knowledge, rows);
  const conditional = mock(async () => ({ status: "unchanged" as const, ...knowledge }));
  const full = mock(async () => [{ id: "unused" }]);
  const result = await readListRows(scope, "project", rows, { full, conditional }, () => rows);
  expect(conditional).toHaveBeenCalledWith(knowledge);
  expect(full).not.toHaveBeenCalled();
  expect(result?.rows).toBe(rows);
  expect(result?.knowledge).toEqual(knowledge);
});

test("an unchanged answer installs nothing once the store has moved on", async () => {
  const scope = openScope();
  const rows = [{ id: "p1" }];
  recordListRevision(scope, "project", knowledge, rows);
  const moved = [{ id: "p2" }];
  const result = await readListRows(
    scope,
    "project",
    rows,
    { full: async () => [], conditional: async () => ({ status: "unchanged", ...knowledge }) },
    () => moved,
  );
  expect(result).toBeNull();
});

test("a stale or missing revision reads the list and learns the new revision", async () => {
  const scope = openScope();
  const rows = [{ id: "p1" }];
  const fresh = [{ id: "p1" }, { id: "p2" }];
  const conditional = mock(async () => ({
    status: "changed" as const,
    rows: fresh,
    knowledge: later,
  }));
  // Nothing held: the read names no copy.
  const first = await readListRows(
    scope,
    "project",
    rows,
    { full: async () => [], conditional },
    () => rows,
  );
  expect(conditional).toHaveBeenLastCalledWith(UNKNOWN_LIST_REVISION);
  expect(first).toEqual({ rows: fresh, knowledge: later });

  // Held, but for rows the store no longer holds: also names no copy.
  recordListRevision(scope, "project", knowledge, rows);
  await readListRows(
    scope,
    "project",
    [...rows],
    { full: async () => [], conditional },
    () => rows,
  );
  expect(conditional).toHaveBeenLastCalledWith(UNKNOWN_LIST_REVISION);
});

test("a reader without a conditional read reads the whole list", async () => {
  const scope = openScope();
  const rows = [{ id: "p1" }];
  recordListRevision(scope, "project", knowledge, rows);
  const result = await readListRows(scope, "project", rows, { full: async () => rows }, () => rows);
  expect(result).toEqual({ rows, knowledge: null });
});

test("a project's part answers only while that project's rows are the ones read", () => {
  const scope = openScope();
  const a1 = { id: "e1", projectId: "a" };
  const a2 = { id: "e2", projectId: "a" };
  const b1 = { id: "e3", projectId: "b" };
  recordListPart(scope, "environment", "a", knowledge, [a1, a2]);
  recordListPart(scope, "environment", "b", later, [b1]);
  // Element by element: a new array of the same rows still matches.
  expect(listPartRevisionFor(scope, "environment", "a", [a1, a2])).toEqual(knowledge);
  expect(listPartRevisionFor(scope, "environment", "b", [b1])).toEqual(later);
  // A written row (a new object), a removed or an added row does not.
  expect(listPartRevisionFor(scope, "environment", "a", [{ ...a1 }, a2])).toBeNull();
  expect(listPartRevisionFor(scope, "environment", "a", [a1])).toBeNull();
  expect(listPartRevisionFor(scope, "environment", "a", [a1, a2, b1])).toBeNull();
  // Another project, or another list, holds nothing.
  expect(listPartRevisionFor(scope, "environment", "c", [])).toBeNull();
  expect(listPartRevisionFor(scope, "pipeline", "a", [a1, a2])).toBeNull();
  expect(heldListParts(scope, "environment").map(({ part }) => part)).toEqual(["a", "b"]);
  recordListPart(scope, "environment", "a", null, [a1, a2]);
  expect(listPartRevisionFor(scope, "environment", "a", [a1, a2])).toBeNull();
  forgetListParts(scope, "environment");
  expect(heldListParts(scope, "environment")).toEqual([]);
});

test("pipeline parts are tied to ids and revisions, not to the stored objects", () => {
  const scope = openScope();
  const tokens = pipelineListTokens([
    { id: "p2", backendRevision: 3 },
    { id: "p1", backendRevision: 7 },
  ]);
  expect(tokens).toEqual(["p1@7", "p2@3"]);
  recordListPart(scope, "pipeline", "project", knowledge, tokens);
  // A point read that filled in the detail at the same revision still matches.
  expect(
    listPartRevisionFor(
      scope,
      "pipeline",
      "project",
      pipelineListTokens([
        { id: "p1", backendRevision: 7 },
        { id: "p2", backendRevision: 3 },
      ]),
    ),
  ).toEqual(knowledge);
  expect(
    listPartRevisionFor(
      scope,
      "pipeline",
      "project",
      pipelineListTokens([
        { id: "p1", backendRevision: 8 },
        { id: "p2", backendRevision: 3 },
      ]),
    ),
  ).toBeNull();
});
