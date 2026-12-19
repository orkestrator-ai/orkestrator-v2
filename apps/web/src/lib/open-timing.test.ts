import { afterEach, expect, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import {
  selectVisit,
  closeVisit,
  visit,
  visitId,
  scopeReady,
  measuredAnswerBytes,
  updateCounter,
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
