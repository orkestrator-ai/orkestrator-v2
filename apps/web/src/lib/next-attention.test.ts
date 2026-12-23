import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { toast } from "sonner";
import { cancelPendingAlertNavigation } from "@/lib/alert-navigation";
import { chooseNextAttention, openNextAttention } from "@/lib/next-attention";
import { appCommandScope } from "@/lib/node-scope-slots";
import { portalStore } from "@/lib/portal/portal-store";
import { useAlertsStore, type AlertSource } from "@/stores/alertsStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { uiStore } from "@/stores/uiStore";
import { cleanupNodeScopes } from "@/test/render-in-node-scope";

const leaf = "bk_leaf" as BackendId;
const ALL_READ = {
  environments: { loading: false, failed: [], partial: [] },
  accounts: { loading: false, failed: [] },
  unavailable: [],
};

function source(
  kind: "question" | "error" | "finished",
  environmentId: string,
  since: number,
  nodeId: BackendId | null = null,
): AlertSource {
  return {
    nodeId,
    ...(nodeId ? { machine: "Build machine" } : {}),
    title: kind,
    subtitle: environmentId,
    since,
    target: {
      kind,
      projectId: `project-${environmentId}`,
      environmentId,
      tabId: "agent",
      ...(kind === "question" ? { interactionId: `${environmentId}-ask` } : {}),
      ...(kind === "error" ? { cause: "turn" as const, failureAt: `${since}` } : {}),
      ...(kind === "finished" ? { finishedAt: `${since}` } : {}),
    },
  };
}

const list = (...sources: AlertSource[]) =>
  useAlertsStore.getState().reconcile(() => true, sources);
const setLeaf = (available: boolean) =>
  portalStore.store.setState({
    selfId: "bk_self" as BackendId,
    nodes: [{ nodeId: leaf, name: "Build machine", available } as never],
  });
const choose = (environmentId = "origin") =>
  chooseNextAttention({ nodeId: appCommandScope().nodeId, environmentId, tabId: "agent" });
const selected = () => appCommandScope().store(uiStore).getState().selectedEnvironmentId;
const requested = () => useRemoteWorkspaceStore.getState().requests[leaf]?.request.workTarget;

let info: ReturnType<typeof spyOn<typeof toast, "info">>;
beforeEach(() => {
  info = spyOn(toast, "info").mockImplementation(() => "toast");
  useAlertsStore.getState().setReads(ALL_READ);
});

afterEach(() => {
  info.mockRestore();
  cancelPendingAlertNavigation();
  useAlertsStore.setState(useAlertsStore.getInitialState(), true);
  useAlertsStore.persist.clearStorage();
  useRemoteWorkspaceStore.setState(useRemoteWorkspaceStore.getInitialState(), true);
  portalStore.store.setState({ selfId: null, nodes: [] });
  cleanupNodeScopes();
});

test("the exact tab opens, in another project here or on another machine", () => {
  setLeaf(true);
  list(source("question", "env-remote", 1, leaf), source("question", "env-local", 2));
  openNextAttention(choose());
  expect(requested()).toMatchObject({
    type: "worker-tab",
    environmentId: "env-remote",
    tabId: "agent",
    interactionId: "env-remote-ask",
  });

  list(source("question", "env-local", 2));
  openNextAttention(choose());
  expect(selected()).toBe("env-local");
  expect(info).not.toHaveBeenCalled();
});

test("repeating it walks waiting, failed, then finished work, and then says nothing is left", () => {
  const waiting = source("question", "env-q", 9);
  const rest = [source("finished", "env-f", 1), source("error", "env-e", 5)];
  list(waiting, ...rest);
  openNextAttention(choose());
  expect(selected()).toBe("env-q");
  // Answered: only then does it stop asking.
  list(...rest);
  openNextAttention(choose("env-q"));
  expect(selected()).toBe("env-e");
  openNextAttention(choose("env-e"));
  expect(selected()).toBe("env-f");
  openNextAttention(choose("env-f"));
  expect(selected()).toBe("env-f");
  expect(info).toHaveBeenCalledTimes(1);
  expect(info.mock.calls[0]![0]).toBe("Nothing else is waiting for you");
  expect(info.mock.calls[0]![1]).not.toHaveProperty("description");
});

test("a machine that cannot be reached is skipped, and the message says not everything was checked", () => {
  setLeaf(false);
  list(source("question", "env-remote", 1, leaf), source("finished", "env-local", 2));
  openNextAttention(choose());
  expect(requested()).toBeUndefined();
  expect(selected()).toBe("env-local");

  openNextAttention(choose("env-local"));
  expect(requested()).toBeUndefined();
  expect(info.mock.calls[0]![1]).toHaveProperty(
    "description",
    "Some machines or environments could not be checked.",
  );
});

test("a machine the alerts pane calls unavailable is skipped though its transport is up", () => {
  setLeaf(true);
  list(source("question", "env-remote", 1, leaf));
  useAlertsStore.getState().setReads({
    ...ALL_READ,
    unavailable: [{ nodeId: leaf, name: "Build machine", disabled: false }],
  });
  openNextAttention(choose());
  expect(requested()).toBeUndefined();
  expect(info).toHaveBeenCalledTimes(1);
});

test("the choice is the one made before sending", () => {
  list(source("finished", "env-chosen", 5));
  const next = choose();
  // A question raised while the message was on its way does not redirect it.
  list(source("finished", "env-chosen", 5), source("question", "env-later", 6));
  openNextAttention(next);
  expect(selected()).toBe("env-chosen");
});

test("a choice settled elsewhere while sending gives way to the next one", () => {
  const second = source("error", "env-second", 6);
  list(source("question", "env-first", 5), second);
  const next = choose();
  list(second);
  openNextAttention(next);
  expect(selected()).toBe("env-second");
});
