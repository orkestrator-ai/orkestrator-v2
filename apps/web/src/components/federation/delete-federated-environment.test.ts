import { afterEach, beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/react";
import { type BackendId } from "@orkestrator/protocol/federation";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { listNodeOutcomes, portalStore } from "@/lib/portal/portal-store";
import {
  connectionList,
  installDesktopFake,
  OUTCOME_UNKNOWN,
  remoteConnection,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import {
  mockToastError,
  mockToastLoading,
  mockToastSuccess,
  mockToastWarning,
  resetSonnerMocks,
} from "../../../../../tests/mocks/sonner";
import { deleteEnvironmentRows } from "./delete-federated-environment";

const QUICK = { pollMs: 1, limitMs: 20_000, notStartedMs: 20 };

beforeEach(resetSonnerMocks);
afterEach(uninstallDesktopFake);

/** A machine whose delete outlasts its answer. `environments` is what it reads back. */
function setup(ids: string[]) {
  const state = {
    environments: new Map<string, object | null>(
      ids.map((id) => [id, { id, lifecycleOperation: "deleting", deletionStep: "worktree" }]),
    ),
    /** Its receipt of a delete; none on a machine that has lost track of it. */
    work: new Map<string, object>(),
    away: false,
    /** Environment records it does not answer for, until a deletion was sent. */
    silent: false,
    /** A machine from before receipts: what `delete_environment` answers for each. */
    legacy: null as Map<string, unknown> | null,
    /** Reads wait for this. */
    hold: null as Promise<void> | null,
  };
  const reads = { open: 0, most: 0 };
  const fake = installDesktopFake({
    list: connectionList([remoteConnection("a", "Machine A", "teal")]),
    datasets: {},
    respond: async ({ command, args }) => {
      const id = String(args.environmentId ?? args.targetId);
      if (state.legacy) {
        if (command === "delete_environment") return state.legacy.get(id);
        if (command.endsWith("_work") || command === "run_environment_lifecycle")
          return new Error(unknownBackendCommandMessage(command));
      }
      if (command === "run_environment_lifecycle") {
        state.silent = false;
        return OUTCOME_UNKNOWN;
      }
      if (state.away) return new Error("Not connected.");
      if (command === "get_environment" || (command === "get_environment_work" && args.requestId)) {
        if (state.silent) return new Error("Not connected.");
        reads.open += 1;
        reads.most = Math.max(reads.most, reads.open);
        await (state.hold ?? Bun.sleep(0));
        reads.open -= 1;
      }
      const receipt = (target: string) => ({
        kind: "delete",
        environmentId: target,
        targetId: target,
        state: "running",
        stage: "deleting",
        actions: ["refresh"],
        revision: 1,
        operationId: "op",
        ...state.work.get(target),
      });
      if (command === "get_environment_work" && args.requestId)
        return { namespace: "test", installationId: "owner", operation: receipt(id) };
      if (command === "list_environment_work")
        return {
          installationId: "owner",
          operations: (args.environmentIds as string[])
            .filter((target) => state.work.has(target))
            .map(receipt),
        };
      if (command === "get_environment") return state.environments.get(id) ?? null;
      return undefined;
    },
  });
  const rows = ids.map((environmentId) => ({
    ref: { backendId: "bk_a" as BackendId, environmentId },
    name: environmentId,
    deleteFailure: null,
  }));
  const remove = (timing = {}, extra = {}) =>
    Promise.all(
      deleteEnvironmentRows(
        portalStore,
        { name: "Machine A" },
        rows.map((row) => ({ ...row, ...extra })),
        { ...QUICK, ...timing },
      ),
    );
  return { fake, state, reads, remove };
}
const portalOutcomes = () => listNodeOutcomes("bk_a" as BackendId);
const progress = () => mockToastLoading.mock.calls.map(([title]) => title);
const sends = (fake: ReturnType<typeof setup>["fake"]) =>
  fake.callsTo("a", "run_environment_lifecycle");

test("a delete that outlasts its answer says so, and the same message ends with the result", async () => {
  const { fake, state, remove } = setup(["slow"]);
  const done = remove();
  await waitFor(() => expect(progress()).toEqual(["Still deleting “slow” on Machine A…"]));
  // The message replaces the machine's own "Outcome unknown" notice.
  await waitFor(async () => expect(await portalOutcomes()).toEqual([]));
  state.away = true;
  await waitFor(() => expect(mockToastLoading).toHaveBeenCalledTimes(2));
  state.environments.set("slow", null);
  state.away = false;
  await done;
  expect(mockToastSuccess.mock.calls).toMatchObject([
    ["Deleted “slow” on Machine A.", { id: "toast-id", description: undefined }],
  ]);
  expect(mockToastSuccess.mock.calls[0]![1]).not.toHaveProperty("duration");
  expect(sends(fake)).toHaveLength(1);
  expect(fake.callsTo("a", "delete_environment")).toHaveLength(0);
});

test("rows deleted together each end with their own result", async () => {
  const { fake, state, remove } = setup(["quick", "slow", "bad", "refused"]);
  state.work.set("quick", { state: "succeeded", actions: [] });
  // The machine turned this one down before it began.
  state.environments.set("refused", { id: "refused", lifecycleOperation: "" });
  state.work.set("refused", {
    state: "failed",
    actions: ["review"],
    failure: "Merge in progress",
  });
  const done = remove().catch((error: Error) => error);
  await waitFor(() => expect(progress()).toHaveLength(2));
  expect(progress().join()).not.toContain("quick");
  state.environments.set("bad", {
    id: "bad",
    lifecycleOperation: "deleting",
    deletionError: "Disk is full",
  });
  await waitFor(() =>
    expect(mockToastError.mock.calls).toMatchObject([
      ["Could not delete “bad” on Machine A", { description: "Disk is full", duration: Infinity }],
    ]),
  );
  state.environments.set("slow", null);
  await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledTimes(1));
  // A refusal the receipt already carries is the row's ordinary failure.
  expect(String(await done)).toContain("Merge in progress");
  expect(sends(fake).map(({ args }) => args.environmentIds)).toEqual([
    ["quick", "slow", "bad", "refused"],
  ]);
});

test("a delete that waits in the machine's queue is not taken for one it never began", async () => {
  const { fake, state, remove } = setup(["queued"]);
  state.environments.set("queued", { id: "queued", lifecycleOperation: "" });
  state.work.set("queued", {});
  // Without the receipt, the first read would count as "not carried out".
  const done = remove({ notStartedMs: 0 });
  await waitFor(() => expect(progress()).toEqual(["Deleting “queued” on Machine A…"]));
  await waitFor(() => expect(fake.callsTo("a", "list_environment_work").length).toBeGreaterThan(2));
  expect(mockToastError).not.toHaveBeenCalled();
  state.work.set("queued", { state: "failed", actions: ["review"], failure: "Merge in progress" });
  await done;
  expect(mockToastError.mock.calls).toMatchObject([
    ["Could not delete “queued” on Machine A", { description: "Merge in progress" }],
  ]);
  expect(sends(fake)).toHaveLength(1);
});

test("a retry does not take the failure before it for its own", async () => {
  const { fake, state, remove } = setup(["again"]);
  const failed = {
    id: "again",
    lifecycleOperation: "deleting",
    deletionRequestedAt: "2026-12-31T00:00:00.000Z",
    deletionError: "Old failure",
  };
  state.environments.set("again", failed);
  state.work.set("again", {});
  const done = remove({ notStartedMs: 0 }, { deleteFailure: "Deletion failed." });
  await waitFor(() => expect(fake.callsTo("a", "list_environment_work").length).toBeGreaterThan(2));
  expect(mockToastError).not.toHaveBeenCalled();
  state.environments.set("again", null);
  await done;
  expect(mockToastSuccess).toHaveBeenCalledTimes(1);
});

test("a machine that stays away until the limit leaves the outcome unknown", async () => {
  const { fake, state, remove } = setup(["slow"]);
  const done = remove({ limitMs: 60 });
  await waitFor(() => expect(progress()).toHaveLength(1));
  state.away = true;
  await done;
  expect(mockToastWarning.mock.calls).toMatchObject([
    [
      "Not confirmed: deletion of “slow” on Machine A",
      { description: expect.stringContaining("could not be reached"), duration: Infinity },
    ],
  ]);
  expect(sends(fake)).toHaveLength(1);
});

test("an old failure nobody could read before the retry is not its result", async () => {
  const { fake, state, remove } = setup(["again"]);
  state.silent = true;
  state.environments.set("again", {
    id: "again",
    lifecycleOperation: "deleting",
    deletionRequestedAt: "2026-12-31T00:00:00.000Z",
    deletionError: "Old failure",
  });
  state.work.set("again", {});
  const done = remove({ notStartedMs: 0 }, { deleteFailure: "Deletion failed." });
  await waitFor(() => expect(fake.callsTo("a", "list_environment_work").length).toBeGreaterThan(2));
  expect(mockToastError).not.toHaveBeenCalled();
  state.environments.set("again", null);
  await done;
  expect(mockToastSuccess).toHaveBeenCalledTimes(1);
  expect(sends(fake)).toHaveLength(1);
});

test("on an older machine, each row that lost its answer is followed, and sent once", async () => {
  const { fake, state, remove } = setup(["slow", "quick", "bad"]);
  state.legacy = new Map<string, unknown>([
    ["slow", OUTCOME_UNKNOWN],
    ["quick", null],
    ["bad", new Error("Merge in progress")],
  ]);
  const done = remove().catch((error: Error) => error);
  await waitFor(() => expect(progress()).toEqual(["Still deleting “slow” on Machine A…"]));
  await waitFor(async () => expect(await portalOutcomes()).toEqual([]));
  // Only what the machine refused is a failure.
  expect(String(await done)).toContain("Merge in progress");
  expect(mockToastError).not.toHaveBeenCalled();
  state.environments.set("slow", null);
  await waitFor(() =>
    expect(mockToastSuccess.mock.calls.map(([title]) => title)).toEqual([
      "Deleted “slow” on Machine A.",
    ]),
  );
  expect(fake.callsTo("a", "delete_environment").map(({ args }) => args.environmentId)).toEqual([
    "slow",
    "quick",
    "bad",
  ]);
});

test("many followed rows read one at a time and leave connections for other work", async () => {
  const ids = Array.from({ length: 10 }, (_, index) => `slow-${index}`);
  const { fake, state, reads, remove } = setup(ids);
  const done = remove();
  await waitFor(() => expect(progress()).toHaveLength(10));
  const held = Promise.withResolvers<void>();
  state.hold = held.promise;
  await waitFor(() => expect(reads.open).toBe(1));
  // The machine does not answer, and an unrelated command still goes through.
  await portalStore.invokeOnNode("bk_a" as BackendId, "get_system_usage");
  expect(fake.callsTo("a", "get_system_usage")).toHaveLength(1);
  expect(reads).toEqual({ open: 1, most: 1 });
  for (const id of ids) state.environments.set(id, null);
  state.hold = null;
  held.resolve();
  await done;
  expect(mockToastSuccess).toHaveBeenCalledTimes(10);
  expect(reads).toEqual({ open: 0, most: 1 });
});
