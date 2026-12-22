import { afterEach, expect, test } from "bun:test";
import {
  alertDecisions,
  removable,
  subscribeAlertsAcrossWindows,
  useAlertsStore,
  type AlertSource,
  type WindowAlert,
} from "./alertsStore";
import type { BackendId } from "@orkestrator/protocol/federation";

const alerts = useAlertsStore.getState;
afterEach(() => {
  useAlertsStore.setState(useAlertsStore.getInitialState(), true);
  useAlertsStore.persist.clearStorage();
});

const question = (tabId?: string, interactionId?: string): AlertSource => ({
  nodeId: null,
  title: "Question",
  subtitle: "app · main",
  target: { kind: "question", projectId: "p", environmentId: "e", tabId, interactionId },
});
/** A question shown before the registry names its tab, placed on a guessed tab. */
const placeholder = (tabId: string): AlertSource => ({
  ...question(tabId),
  target: {
    kind: "question",
    projectId: "p",
    environmentId: "e",
    tabId,
    provisional: true,
  },
});
const all = () => true;
const sync = (...sources: AlertSource[]) => alerts().reconcile(all, sources);

test("an answer resolves a question and a different request on the same tab starts unread", () => {
  sync(question());
  const first = alerts().rows[0]!;
  sync({ ...question("a", "first"), since: 123 });
  expect(alerts().rows[0]?.at).toBe(123);
  expect(alerts().rows).toHaveLength(1);
  expect(alerts().rows[0]?.id).toBe(first.id);
  alerts().markRead(first.id);
  sync(question("a"));
  // Opened but not answered: it is read, and still needs the user.
  expect(alerts().rows[0]?.read).toBe(true);
  expect(alerts().counts["needs-you"]).toBe(1);
  expect(alerts().rows[0]?.target).toMatchObject({ interactionId: "first" });
  sync(question("a", "second"));
  expect(alerts().rows).toHaveLength(2);
  expect(alerts().counts["needs-you"]).toBe(1);
  sync();
  expect(alerts().counts["needs-you"]).toBe(0);
  expect(alerts().rows.every((row) => row.read && !row.active)).toBe(true);
});

test("a question still asked cannot be removed, here, by another window or from storage", async () => {
  sync(question("a", "q"), failure("t1", "a"));
  const open = alerts().rows.find((row) => row.target.kind === "question")!;
  expect(removable(open)).toBe(false);
  alerts().remove(open.id);
  expect(alerts().counts).toMatchObject({ "needs-you": 2, questions: 1 });
  alerts().mergeSaved([{ ...open, id: "other", removed: true, read: true }]);
  expect(alerts().counts.questions).toBe(1);
  // A dismissal saved by an earlier version no longer hides it either.
  const saved = { state: { rows: [{ ...open, removed: true, read: true }] }, version: 0 };
  useAlertsStore.setState(useAlertsStore.getInitialState(), true);
  localStorage.setItem(useAlertsStore.persist.getOptions().name!, JSON.stringify(saved));
  await useAlertsStore.persist.rehydrate();
  sync(question("a", "q"));
  expect(alerts().rows.filter((row) => !row.removed)).toHaveLength(1);
  expect(alerts().counts.questions).toBe(1);
  // Once answered it is history, and can be cleared like any other.
  sync();
  alerts().remove(alerts().rows[0]!.id);
  expect(alerts().rows.filter((row) => !row.removed)).toHaveLength(0);
});

test("requests on one tab are alerts of their own, whatever the agent's wait does", () => {
  const request = (id: string, tabId?: string): AlertSource => ({
    ...question(tabId),
    title: "Credential request",
    target: { kind: "question", projectId: "p", environmentId: "e", tabId, request: id },
  });
  sync(request("credential-1", "a"), request("credential-2", "a"), request("setup"), question());
  expect(alerts().counts.questions).toBe(4);
  // The wait finds its own tab without taking a request's row.
  sync(request("credential-1", "a"), request("credential-2", "a"), question("a", "q"));
  expect(alerts().counts.questions).toBe(3);
  sync(request("credential-2", "a"));
  expect(
    alerts()
      .rows.filter((row) => row.active)
      .map((row) => row.target),
  ).toEqual([request("credential-2", "a").target]);
});

test("read and removed decisions survive rehydration without hiding a new occurrence", async () => {
  const leaf = { ...question("a", "q"), nodeId: "bk_leaf" as BackendId, machine: "Leaf" };
  const local = failure("t1", "a");
  sync(local, leaf);
  expect(alerts().counts["needs-you"]).toBe(2);
  alerts().remove(alerts().rows.find((row) => row.nodeId === null)!.id);
  alerts().markRead(alerts().rows.find((row) => row.nodeId !== null)!.id);
  const key = useAlertsStore.persist.getOptions().name!;
  const saved = localStorage.getItem(key)!;
  useAlertsStore.setState(useAlertsStore.getInitialState(), true);
  localStorage.setItem(key, saved);
  await useAlertsStore.persist.rehydrate();
  sync(local, leaf);
  expect(alerts().rows.filter((row) => !row.removed)).toHaveLength(1);
  expect(alerts().rows.find((row) => !row.removed)).toMatchObject({ machine: "Leaf", read: true });
  expect(alerts().counts["needs-you"]).toBe(1);
  sync(failure("t2", "a"), leaf);
  expect(alerts().counts["needs-you"]).toBe(2);
  // The resolved dismissal stays only as a hidden tombstone.
  expect(alerts().rows.filter((row) => !row.removed)).toHaveLength(2);
});

test("a click while locating the tab also reads the identified request", () => {
  sync(question());
  alerts().markRead(alerts().rows[0]!.id);
  sync(question("a", "first"), question("b", "second"));
  expect(alerts().counts["needs-you"]).toBe(2);
  expect(
    alerts()
      .rows.filter((row) => !row.read)
      .map((row) => row.target),
  ).toEqual([question("b", "second").target]);
});

test("owner times order simultaneous discoveries and repeat snapshots keep their order", () => {
  const older = { ...question("a"), since: 5 };
  const newer = { ...question("b"), since: 10 };
  sync(older, newer);
  const before = alerts().rows;
  expect(before.map((row) => row.at)).toEqual([10, 5]);
  sync(newer, older);
  expect(alerts().rows).toBe(before);
});

const failure = (failureAt?: string, tabId?: string): AlertSource => ({
  nodeId: null,
  title: "Agent turn failed",
  subtitle: "app · main",
  target: { kind: "error", projectId: "p", environmentId: "e", tabId, failureAt, cause: "turn" },
});

test("a failure whose clear is rolled back keeps its decision, and a later failure is new", () => {
  sync(failure("t1", "a"));
  alerts().remove(alerts().rows[0]!.id);
  // An optimistic bell clear drops the failure, then the snapshot restores it.
  sync();
  sync(failure("t1", "a"));
  expect(alerts().rows.filter((row) => !row.removed)).toHaveLength(0);
  expect(alerts().counts["needs-you"]).toBe(0);
  sync(failure("t2", "a"));
  expect(alerts().counts["needs-you"]).toBe(1);
  expect(alerts().rows.filter((row) => !row.removed)).toHaveLength(1);
});

test("an unread failure retired by a clear that did not commit returns unread, a read one read", () => {
  sync(failure("t1", "a"), failure("t1", "b"));
  alerts().markRead(
    alerts().rows.find((row) => row.target.kind !== "account" && row.target.tabId === "b")!.id,
  );
  sync();
  expect(alerts().counts["needs-you"]).toBe(0);
  sync(failure("t1", "a"), failure("t1", "b"));
  expect(alerts().rows).toHaveLength(2);
  expect(alerts().counts["needs-you"]).toBe(1);
  const byTab = (tab: string) =>
    alerts().rows.find((row) => row.target.kind !== "account" && row.target.tabId === tab)!;
  expect(byTab("a")).toMatchObject({ active: true, read: false });
  expect(byTab("b")).toMatchObject({ active: true, read: true });
});

test("distinct failures no tab owns are distinct alerts, apart from the environment's own error", () => {
  sync(failure("t1"));
  alerts().remove(alerts().rows[0]!.id);
  sync(failure("t2"));
  expect(alerts().counts["needs-you"]).toBe(1);
  const environment: AlertSource = {
    ...failure(),
    title: "Environment error",
    target: { kind: "error", projectId: "p", environmentId: "e", cause: "environment" },
  };
  // The turn failure settles; the environment error is a new alert, not its slot.
  sync(environment);
  expect(alerts().counts["needs-you"]).toBe(1);
  expect(alerts().rows.find((row) => row.active)).toMatchObject({ title: "Environment error" });
});

test("a placeholder on a guessed tab becomes the registry's request instead of a second alert", () => {
  sync(placeholder("bell"));
  const guessed = alerts().rows[0]!;
  sync(question("real", "q"));
  expect(alerts().rows).toHaveLength(1);
  expect(alerts().rows[0]).toMatchObject({ id: guessed.id, active: true });
  expect(alerts().rows[0]!.target).toEqual(question("real", "q").target);
});

test("a placeholder cannot take another row's request", () => {
  sync(question("b", "q2"));
  sync(question("b", "q2"), placeholder("bell"));
  sync(question("b", "q2"), question("c", "q3"));
  const active = alerts().rows.filter((row) => row.active);
  expect(
    active.map((row) => row.target.kind !== "account" && row.target.interactionId).sort(),
  ).toEqual(["q2", "q3"]);
});

test("another window's dismissal survives this window's later write", () => {
  const stop = subscribeAlertsAcrossWindows();
  try {
    sync(failure("q", "a"));
    const key = useAlertsStore.persist.getOptions().name!;
    // The other window holds its own copy, with its own row id, and removes it.
    const other = {
      state: {
        rows: [{ ...alerts().rows[0]!, id: "other", removed: true, read: true }],
      },
      version: 0,
    };
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: JSON.stringify(other) }));
    expect(alerts().counts["needs-you"]).toBe(0);
    expect(alerts().rows[0]).toMatchObject({ removed: true });
    // An unrelated alert here persists the whole list, the removal included.
    sync(failure("q", "a"), failure("r", "b"));
    const saved = JSON.parse(localStorage.getItem(key)!) as { state: { rows: WindowAlert[] } };
    expect(
      saved.state.rows.find((row) => row.target.kind !== "account" && row.target.failureAt === "q"),
    ).toMatchObject({
      removed: true,
    });
    // A write that changes nothing here is not merged into a new state.
    const before = alerts().rows;
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: localStorage.getItem(key) }));
    expect(alerts().rows).toBe(before);
  } finally {
    stop();
  }
});

const finished = (tabId?: string, finishedAt?: string): AlertSource => ({
  nodeId: null,
  title: "Agent finished",
  subtitle: "app · main",
  target: { kind: "finished", projectId: "p", environmentId: "e", tabId, finishedAt },
});

test("finished work never needs the user, and leaves no history once viewed", () => {
  sync(finished("a", "1"), finished("b", "1"));
  expect(alerts().counts).toMatchObject({ "needs-you": 0, finished: 2 });
  sync(finished("b", "1"));
  expect(alerts().rows).toHaveLength(1);
  // A later finish on the same tab is new work, even after the first was opened.
  alerts().markRead(alerts().rows[0]!.id);
  expect(alerts().counts.finished).toBe(0);
  sync(finished("b", "2"));
  expect(alerts().counts.finished).toBe(1);
  expect(alerts().rows).toHaveLength(1);
});

test("dismissed finished work stays dismissed until something else finishes", async () => {
  sync(finished("a", "1"), finished());
  for (const { id } of alerts().rows) alerts().remove(id);
  sync(finished("a", "1"), finished());
  expect(alerts().counts.finished).toBe(0);
  // A clear that did not commit reports the same finish again.
  sync();
  sync(finished("a", "1"));
  expect(alerts().counts.finished).toBe(0);
  sync(finished("a", "2"));
  expect(alerts().counts.finished).toBe(1);
});

test("work no tab owns that finishes later is new after an earlier one was dismissed", () => {
  sync(finished(undefined, "1"));
  alerts().remove(alerts().rows[0]!.id);
  sync(finished(undefined, "1"));
  expect(alerts().counts.finished).toBe(0);
  sync(finished(undefined, "2"));
  expect(alerts().counts.finished).toBe(1);
});

const self = "bk_self" as BackendId;
const leafId = "bk_leaf" as BackendId;
/** The window whose command node is this machine, and one that reaches it as a leaf. */
const here = (nodeId: BackendId | null) => nodeId ?? self;
const elsewhere = (nodeId: BackendId | null) => nodeId ?? leafId;
const settle = (decisions: { key: string; removed: boolean }[], machineOf = here) =>
  alerts().applyDecisions(new Map(decisions.map(({ key, removed }) => [key, removed])), machineOf);

test("a failure settled in one desktop window is settled in another, however each reaches its machine", () => {
  sync(failure("t1", "a"), failure("t1", "b"), question("a", "q"), finished("a", "1"));
  const row = (tabId: string) =>
    alerts().rows.find(({ target }) => target.kind === "error" && target.tabId === tabId)!;
  alerts().markRead(row("a").id);
  alerts().remove(row("b").id);
  for (const { id, target } of alerts().rows) if (target.kind === "question") alerts().markRead(id);
  const decisions = alertDecisions(alerts().rows, here, new Set());
  // Opening a question settles nothing, so it is not shared.
  expect(decisions.map(({ removed }) => removed).sort()).toEqual([false, true]);

  // The other window has its own storage and names that machine as a leaf.
  useAlertsStore.setState(useAlertsStore.getInitialState(), true);
  const remote = (source: AlertSource) => ({ ...source, nodeId: self });
  sync(remote(failure("t1", "a")), remote(failure("t1", "b")), failure("t1", "a"));
  settle(decisions, elsewhere);
  expect(alerts().counts["needs-you"]).toBe(1);
  expect(row("b")).toMatchObject({ removed: true, read: true });
  // The window's own machine is another one, and a later failure is a new one.
  sync(remote(failure("t2", "a")), remote(failure("t1", "b")), failure("t1", "a"));
  settle(decisions, elsewhere);
  expect(alerts().counts["needs-you"]).toBe(2);
  const before = alerts().rows;
  settle(decisions, elsewhere);
  expect(alerts().rows).toBe(before);
});

test("a decision about something that carries no time is not shared from a machine out of reach", () => {
  const account: AlertSource = {
    nodeId: leafId,
    title: "Sign in again",
    subtitle: "Codex · Work",
    target: { kind: "account", platform: "codex", accountId: "work" },
  };
  sync(account);
  alerts().markRead(alerts().rows[0]!.id);
  expect(alertDecisions(alerts().rows, here, new Set())).toHaveLength(1);
  expect(alertDecisions(alerts().rows, here, new Set([leafId]))).toEqual([]);
});
