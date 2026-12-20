import { afterEach, expect, test } from "bun:test";
import { useAlertsStore, type AlertSource } from "./alertsStore";
import type { BackendId } from "@orkestrator/protocol/federation";

const alerts = useAlertsStore.getState;
afterEach(() => {
  useAlertsStore.setState({ rows: [], unread: 0, ready: false });
  useAlertsStore.persist.clearStorage();
});

const question = (tabId?: string, interactionId?: string): AlertSource => ({
  nodeId: null,
  title: "Question",
  subtitle: "app · main",
  target: { kind: "question", projectId: "p", environmentId: "e", tabId, interactionId },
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
  expect(alerts().unread).toBe(0);
  expect(alerts().rows[0]?.target).toMatchObject({ interactionId: "first" });
  sync(question("a", "second"));
  expect(alerts().rows).toHaveLength(2);
  expect(alerts().unread).toBe(1);
  sync();
  expect(alerts().unread).toBe(0);
  expect(alerts().rows.every((row) => row.read && !row.active)).toBe(true);
});

test("read and removed decisions survive rehydration without hiding a new occurrence", async () => {
  const leaf = { ...question("a", "q"), nodeId: "bk_leaf" as BackendId, machine: "Leaf" };
  const local = question("a", "q");
  sync(local, leaf);
  expect(alerts().unread).toBe(2);
  alerts().remove(alerts().rows.find((row) => row.nodeId === null)!.id);
  alerts().markRead(alerts().rows.find((row) => row.nodeId !== null)!.id);
  const key = useAlertsStore.persist.getOptions().name!;
  const saved = localStorage.getItem(key)!;
  useAlertsStore.setState({ rows: [], unread: 0 });
  localStorage.setItem(key, saved);
  await useAlertsStore.persist.rehydrate();
  sync(local, leaf);
  expect(alerts().rows.filter((row) => !row.removed)).toHaveLength(1);
  expect(alerts().rows.find((row) => !row.removed)).toMatchObject({ machine: "Leaf", read: true });
  expect(alerts().unread).toBe(0);
  sync(question("a", "new"), leaf);
  expect(alerts().unread).toBe(1);
  expect(alerts().rows).toHaveLength(2);
});

test("a dismissal while locating the tab also dismisses the identified request", () => {
  sync(question());
  alerts().remove(alerts().rows[0]!.id);
  sync(question("a", "first"), question("b", "second"));
  expect(alerts().unread).toBe(1);
  expect(
    alerts()
      .rows.filter((row) => !row.removed)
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
