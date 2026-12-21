import { expect, test } from "bun:test";
import { appendShellAudit, type ShellAudit } from "./nodes.js";

const entry = (outcome: string, at: number, extra: Partial<ShellAudit> = {}): ShellAudit => ({
  at,
  sourceId: "bk_desk",
  targetId: "bk_leaf",
  agent: "agent",
  scope: "machine",
  outcome,
  ...extra,
});

test("refused requests cannot push out who had access", () => {
  const events: ShellAudit[] = [];
  appendShellAudit(events, entry("opened", 0, { ref: "one" }));
  appendShellAudit(events, entry("closed", 1, { ref: "one" }));
  for (let i = 0; i < 2_000; i++) {
    appendShellAudit(events, entry("requested", i, { agent: `agent ${i}` }));
    appendShellAudit(events, entry("refused", i, { agent: `agent ${i}` }));
  }
  expect(events).toHaveLength(102);
  expect(events.slice(0, 2).map((event) => event.outcome)).toEqual(["opened", "closed"]);
  expect(events.at(-1)).toMatchObject({ outcome: "refused", agent: "agent 1999" });
  for (let i = 0; i < 1_000; i++) appendShellAudit(events, entry("opened", i, { ref: `${i}` }));
  expect(events.filter((event) => event.outcome === "opened")).toHaveLength(400);
  expect(events.filter((event) => event.outcome !== "opened")).toHaveLength(100);
});

test("repeats of one attempt fold for a minute; anything different keeps its own event", () => {
  const events: ShellAudit[] = [];
  for (const at of [0, 10, 59_999]) appendShellAudit(events, entry("refused", at));
  expect(events).toEqual([{ ...entry("refused", 0), count: 3, lastAt: 59_999 }]);
  appendShellAudit(events, entry("refused", 60_000));
  appendShellAudit(events, entry("refused", 60_001, { scope: "container:env-1" }));
  appendShellAudit(events, entry("refused", 60_002, { targetId: "bk_other" }));
  // A refusal that ended a known session is that session's own history.
  appendShellAudit(events, entry("refused", 60_003, { ref: "one" }));
  appendShellAudit(events, entry("refused", 60_004, { ref: "two" }));
  expect(events).toHaveLength(6);
});
