import { afterEach, describe, expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  addPendingEnvironmentCreate,
  dismissEnvironmentCreateNotice,
  isPendingEnvironmentId,
  MAX_ENVIRONMENT_CREATE_NOTICES,
  MAX_PENDING_ENVIRONMENT_CREATES,
  noteEnvironmentCreateDialogOpen,
  recordFailedEnvironmentCreate,
  removePendingEnvironmentCreate,
  resetEnvironmentCreateStoreForTests,
  setEnvironmentCreateNotice,
  takeFailedEnvironmentCreate,
  useEnvironmentCreateStore,
} from "./environmentCreateStore";

const node = "bk_node" as BackendId;
const other = "bk_other" as BackendId;

afterEach(() => resetEnvironmentCreateStoreForTests());

describe("environmentCreateStore (ui-performance 2006, FB-6)", () => {
  test("a placeholder has a temporary id no backend id has, and is removed by it", () => {
    const id = addPendingEnvironmentCreate({
      nodeId: node,
      projectId: "p",
      name: "",
      environmentType: "local",
    });
    expect(isPendingEnvironmentId(id)).toBe(true);
    expect(isPendingEnvironmentId("3f2b9c1e-0000-4000-8000-000000000000")).toBe(false);
    expect(useEnvironmentCreateStore.getState().pending.map((entry) => entry.id)).toEqual([id]);
    removePendingEnvironmentCreate(id);
    expect(useEnvironmentCreateStore.getState().pending).toEqual([]);
  });

  test("placeholders and notices are bounded", () => {
    for (let index = 0; index < MAX_PENDING_ENVIRONMENT_CREATES + 5; index += 1) {
      addPendingEnvironmentCreate({
        nodeId: node,
        projectId: "p",
        name: `e${index}`,
        environmentType: "local",
      });
    }
    expect(useEnvironmentCreateStore.getState().pending).toHaveLength(
      MAX_PENDING_ENVIRONMENT_CREATES,
    );
    for (let index = 0; index < MAX_ENVIRONMENT_CREATE_NOTICES + 5; index += 1) {
      setEnvironmentCreateNotice(`env-${index}`, { title: "t", description: "d" });
    }
    const notices = useEnvironmentCreateStore.getState().notices;
    expect(notices.size).toBe(MAX_ENVIRONMENT_CREATE_NOTICES);
    // The oldest go first.
    expect(notices.has("env-0")).toBe(false);
    expect(notices.has(`env-${MAX_ENVIRONMENT_CREATE_NOTICES + 4}`)).toBe(true);
    dismissEnvironmentCreateNotice(`env-${MAX_ENVIRONMENT_CREATE_NOTICES + 4}`);
    expect(useEnvironmentCreateStore.getState().notices.size).toBe(
      MAX_ENVIRONMENT_CREATE_NOTICES - 1,
    );
  });

  test("a failure is taken once, by the form for its node and project", () => {
    recordFailedEnvironmentCreate({ nodeId: node, projectId: "p", draft: { a: 1 }, error: "one" });
    recordFailedEnvironmentCreate({ nodeId: node, projectId: "p", draft: { a: 2 }, error: "two" });
    expect(takeFailedEnvironmentCreate(other, "p")).toBeNull();
    // The latest failure for a node and project replaces the earlier one.
    expect(takeFailedEnvironmentCreate(node, "p")).toMatchObject({ draft: { a: 2 }, error: "two" });
    expect(takeFailedEnvironmentCreate(node, "p")).toBeNull();
  });

  test("counts open forms, and a close runs once", () => {
    const close = noteEnvironmentCreateDialogOpen();
    const second = noteEnvironmentCreateDialogOpen();
    expect(useEnvironmentCreateStore.getState().openDialogs).toBe(2);
    close();
    close();
    expect(useEnvironmentCreateStore.getState().openDialogs).toBe(1);
    second();
    expect(useEnvironmentCreateStore.getState().openDialogs).toBe(0);
  });
});
