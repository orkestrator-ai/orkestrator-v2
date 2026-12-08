import { afterEach, beforeEach, expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { CoordinatorSnapshot, ProjectGitStatus } from "@orkestrator/protocol/coordinator";
import type { StoreApi } from "zustand/vanilla";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import {
  coordinatorSnapshotStore,
  MAX_REMEMBERED_COORDINATORS,
  type CoordinatorSnapshotState,
} from "./coordinatorSnapshotStore";

const NODE_A = "bk_coordinator-snapshot-a" as BackendId;
const NODE_B = "bk_coordinator-snapshot-b" as BackendId;

let windowScope: WindowScope;
let store: StoreApi<CoordinatorSnapshotState>;

function snapshot(projectId: string): CoordinatorSnapshot {
  return {
    workspace: { id: `coordinator-${projectId}`, projectId, conversations: [] },
    providerAvailability: {},
    workflows: [],
  } as unknown as CoordinatorSnapshot;
}

function git(projectId: string, revision: number): ProjectGitStatus {
  return { projectId, revision, branch: "main" } as unknown as ProjectGitStatus;
}

beforeEach(() => {
  windowScope = new WindowScope();
  store = windowScope
    .open({ role: "command", client: new FakeNodeClient({ nodeId: NODE_A }) })
    .store(coordinatorSnapshotStore);
});

afterEach(() => windowScope.dispose());

test("keeps a project's snapshot and status together, and forgets them", () => {
  // A status with no snapshot beside it is not kept.
  store.getState().rememberGit(git("p1", 1));
  expect(store.getState().remembered.has("p1")).toBe(false);

  const kept = snapshot("p1");
  store.getState().rememberSnapshot(kept);
  store.getState().rememberGit(git("p1", 2));
  expect(store.getState().remembered.get("p1")).toEqual({ snapshot: kept, git: git("p1", 2) });

  // A newer snapshot keeps the status already beside it.
  const newer = snapshot("p1");
  store.getState().rememberSnapshot(newer);
  expect(store.getState().remembered.get("p1")?.snapshot).toBe(newer);
  expect(store.getState().remembered.get("p1")?.git?.revision).toBe(2);

  store.getState().forget("p1");
  expect(store.getState().remembered.has("p1")).toBe(false);
});

test("the count limit evicts the least recently written project", () => {
  for (let index = 0; index < MAX_REMEMBERED_COORDINATORS; index += 1) {
    store.getState().rememberSnapshot(snapshot(`p${index}`));
  }
  // Touching p0 makes p1 the oldest.
  store.getState().rememberGit(git("p0", 3));
  store.getState().rememberSnapshot(snapshot("extra"));
  const ids = [...store.getState().remembered.keys()];
  expect(ids).toHaveLength(MAX_REMEMBERED_COORDINATORS);
  expect(ids).not.toContain("p1");
  expect(ids).toContain("p0");
  expect(ids.at(-1)).toBe("extra");
});

test("two nodes keep separate views", () => {
  const other = windowScope
    .open({ role: "leaf", client: new FakeNodeClient({ nodeId: NODE_B }) })
    .store(coordinatorSnapshotStore);
  store.getState().rememberSnapshot(snapshot("p1"));
  expect(other.getState().remembered.has("p1")).toBe(false);
});
