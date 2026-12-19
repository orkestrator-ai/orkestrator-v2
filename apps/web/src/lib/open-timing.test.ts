import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import {
  selectVisit,
  closeVisit,
  visit,
  visitId,
  scopeReady,
  measuredAnswerBytes,
  updateCounter,
  expectTab,
} from "./open-timing";

const owner = {};
afterEach(() => closeVisit(owner));
test("one selection joins only its own reads and keeps two pane summaries without identities", () => {
  const logs = captureLogs();
  try {
    selectVisit(owner, { nodeId: "private-node", environmentId: "private-env" }, false);
    const open = visit("private-node", "private-env")!;
    scopeReady("private-node", "relay");
    const id = visitId("private-node", "get_pane_layout", { environmentId: "private-env" });
    expect(id).toBe(open.report.openId);
    expect(visitId("other", "get_pane_layout", { environmentId: "private-env" })).toBeUndefined();
    expect(visitId("private-node", "get_pane_layout", { environmentId: "other" })).toBeUndefined();
    expect(
      visitId("private-node", "private-command", { environmentId: "private-env" }),
    ).toBeUndefined();
    const first = open.tab("private-tab", "claude", false)!;
    open.tab("private-other", "codex", true);
    const update = {
      status: "snapshot",
      value: { messages: ["private-message"], freshness: "cached" },
    };
    const bytes = measuredAnswerBytes(update);
    open.answer("private-tab", update, false);
    open.answer("private-tab", update, true);
    expect(first).toMatchObject({ source: "preview", bytes, rows: 1 });
    const counter = updateCounter("private-node", "private-env", "private-tab");
    counter.change("push");
    counter.change("backstop");
    counter.flush();
    closeVisit(owner);
    open.finish();
    expect(logs.records().filter((r) => r.event === "open.complete")).toHaveLength(1);
    expect(logs.records().at(-1)?.fields).toMatchObject({ openId: id, route: "relay", panes: 2 });
    expect(logs.records().at(-2)?.fields).toMatchObject({
      openId: id,
      pane: 0,
      push: 1,
      backstop: 1,
    });
    expect(logs.lines.join("")).not.toContain("private-");
  } finally {
    logs.restore();
  }
});

function withClock(run: (advance: (ms: number) => void) => void) {
  let now = 1_000;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  jest.useFakeTimers();
  try {
    run((ms) => {
      now += ms;
      jest.advanceTimersByTime(ms);
    });
  } finally {
    jest.useRealTimers();
    clock.mockRestore();
  }
}
function completeTab(v: NonNullable<ReturnType<typeof visit>>, id: string) {
  const t = v.tab(id, "claude", true)!;
  t.establishment = "retained";
  t.establishedMs = v.elapsed();
  t.unlockedMs = v.elapsed();
  return t;
}

test("selection metadata on the same environment keeps one open", () => {
  const logs = captureLogs();
  try {
    selectVisit(owner, { nodeId: "n", environmentId: "e" }, false);
    const first = visit("n", "e")!;
    // A project-home annotation re-selects the same node and environment.
    selectVisit(owner, { nodeId: "n", environmentId: "e" }, false);
    expect(visit("n", "e")).toBe(first);
    expect(logs.records().filter((r) => r.event === "open.complete")).toHaveLength(0);
    selectVisit(owner, { nodeId: "n", environmentId: "other" }, false);
    expect(logs.records().filter((r) => r.event === "open.complete")).toHaveLength(1);
    expect(logs.records()[0]?.fields).toMatchObject({ openId: first.report.openId });
  } finally {
    logs.restore();
  }
});

test("an answer of an unexpected variant never throws into transcript application", () => {
  selectVisit(owner, { nodeId: "n", environmentId: "e" }, false);
  const v = visit("n", "e")!;
  v.tab("t", "codex", false);
  // A missing answer whose extra `value` has no messages.
  expect(() => v.answer("t", { status: "missing", value: {} }, false)).not.toThrow();
  expect(() => v.answer("t", { status: "snapshot", value: { messages: 3 } }, false)).not.toThrow();
  expect(() => v.answer("t", null, false)).not.toThrow();
  expect(v.panes.get("t")).toMatchObject({ status: "missing", rows: 0 });
  expect(v.panes.get("t")?.source).toBeUndefined();
});

test("first rows from a delta or fallback snapshot carry the provider source, held rows are retained", () => {
  selectVisit(owner, { nodeId: "n", environmentId: "e" }, false);
  const v = visit("n", "e")!;
  // Joined with an empty held view: a delta brings the first row.
  v.tab("empty", "claude", true, 0);
  v.answer(
    "empty",
    { status: "delta", delta: { messageUpserts: [{}], messagePatches: [] } },
    false,
  );
  expect(v.panes.get("empty")).toMatchObject({ status: "delta", rows: 1, source: "provider" });
  // A failed delta, then the fallback snapshot with rows.
  v.tab("fallback", "claude", true, 0);
  v.answer("fallback", { status: "delta", delta: { messageUpserts: [] } }, false);
  expect(v.panes.get("fallback")?.source).toBeUndefined();
  v.answer("fallback", { status: "snapshot", value: { messages: [{}, {}] } }, false);
  expect(v.panes.get("fallback")).toMatchObject({ status: "delta", source: "provider" });
  // Rows on screen when the tab joined are retained.
  expect(v.tab("held", "claude", true, 4)?.source).toBe("retained");
});

test("the answer time is when the read answered, not when it was applied", () => {
  withClock((advance) => {
    selectVisit(owner, { nodeId: "n", environmentId: "e" }, false);
    const v = visit("n", "e")!;
    v.tab("t", "claude", false);
    advance(20);
    const early = { status: "snapshot", value: { messages: [{}] } };
    measuredAnswerBytes(early);
    // Adoption takes another 480 ms before the early read is applied.
    advance(480);
    v.panes.get("t")!.establishedMs = v.elapsed();
    v.answer("t", early, false);
    expect(v.panes.get("t")).toMatchObject({ answerMs: 20, establishedMs: 500 });
  });
});

test("renders that advance no stage neither delay publication nor stretch the duration", () => {
  const logs = captureLogs();
  try {
    withClock((advance) => {
      selectVisit(owner, { nodeId: "n", environmentId: "e" }, false);
      const v = visit("n", "e")!;
      v.report.mountedMs = 0;
      advance(100);
      completeTab(v, "t");
      v.settle();
      // Row updates every 500 ms after the open completed.
      for (let i = 0; i < 4; i++) {
        advance(500);
        v.settle();
      }
      const complete = logs.records().filter((r) => r.event === "open.complete");
      expect(complete).toHaveLength(1);
      expect(complete[0]?.fields).toMatchObject({ durationMs: 100 });
    });
  } finally {
    logs.restore();
  }
});

test("a visible agent tab still loading its code holds the open until it mounts", () => {
  const logs = captureLogs();
  try {
    withClock((advance) => {
      selectVisit(owner, { nodeId: "n", environmentId: "e" }, false);
      const v = visit("n", "e")!;
      v.report.mountedMs = 0;
      const release = expectTab("n", "e", "cold");
      v.settle();
      advance(1_500);
      expect(v.done).toBe(false);
      // The tab's code arrives: the fallback releases and the controller registers.
      release();
      completeTab(v, "cold").paintedMs = v.elapsed();
      v.settle();
      advance(1_000);
      expect(v.done).toBe(true);
      const fields = logs.records().find((r) => r.event === "open.complete")?.fields;
      expect(fields).toMatchObject({ panes: 1, durationMs: 1_500 });
      // A load that never finishes is cut off by the deadline.
      selectVisit(owner, { nodeId: "n", environmentId: "e2" }, false);
      const stuck = visit("n", "e2")!;
      stuck.report.mountedMs = 0;
      expectTab("n", "e2", "never");
      stuck.settle();
      advance(60_000);
      expect(stuck.done).toBe(true);
    });
  } finally {
    logs.restore();
  }
});

test("transcript change counts accumulate per open and pane and need a registered pane", () => {
  const logs = captureLogs();
  try {
    selectVisit(owner, { nodeId: "n", environmentId: "e" }, false);
    const v = visit("n", "e")!;
    // Mounted hidden by layout: no pane yet, so nothing is counted or published.
    const counter = updateCounter("n", "e", "late");
    counter.change("push");
    counter.flush();
    expect(logs.records().filter((r) => r.event === "transcript.changes")).toHaveLength(0);
    v.tab("other", "codex", false);
    v.tab("late", "claude", false);
    counter.change("push");
    counter.change("push");
    counter.flush();
    // The tab is switched away from and back to: a new counter, same totals.
    const again = updateCounter("n", "e", "late");
    again.change("backstop");
    again.flush();
    const changes = logs.records().filter((r) => r.event === "transcript.changes");
    // The first change publishes at once; later ones on the minute or a flush.
    expect(changes.map((r) => r.fields)).toEqual([
      { openId: v.report.openId, pane: 1, push: 1, backstop: 0 },
      { openId: v.report.openId, pane: 1, push: 2, backstop: 0 },
      { openId: v.report.openId, pane: 1, push: 2, backstop: 1 },
    ]);
  } finally {
    logs.restore();
  }
});
