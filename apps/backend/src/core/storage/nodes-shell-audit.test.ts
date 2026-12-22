import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StorageService } from "./service.js";
import { readStoredValue } from "./test-support.js";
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

test("a policy and its audit event commit together or not at all", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ork-shell-policy-"));
  const storage = new StorageService(dir);
  await storage.init();
  try {
    const { nodes } = storage;
    // Read from disk by another connection, not from this service's cache.
    const stored = () => ({
      policy: readStoredValue(dir, "remote-access.json") as { mode: string } | undefined,
      events: (readStoredValue(dir, "remote-shell-audit.json") as { events: ShellAudit[] })?.events,
    });
    nodes.saveShellPolicy({ mode: "ask", disabled: [], revision: 0 }, entry("policy ask", 1));
    const saved = stored();
    expect(saved.policy).toEqual({ mode: "ask", disabled: [], revision: 1 } as never);
    expect(saved.events.map((event) => event.outcome)).toEqual(["policy ask"]);
    // Another writer was first.
    expect(() =>
      nodes.saveShellPolicy({ mode: "always", disabled: [], revision: 0 }, entry("policy x", 2)),
    ).toThrow("Refresh and try again");
    expect(stored()).toEqual(saved);
    // The event cannot be written, after the policy was changed in the transaction.
    const audit = spyOn(nodes, "auditShell").mockImplementation(() => {
      throw new Error("disk full");
    });
    expect(() =>
      nodes.saveShellPolicy({ mode: "always", disabled: [], revision: 1 }, entry("policy x", 3)),
    ).toThrow("disk full");
    audit.mockRestore();
    expect(stored()).toEqual(saved);
    // Neither attempt left a cached value behind.
    expect(await nodes.shellPolicy()).toEqual(saved.policy as never);
    nodes.saveShellPolicy({ mode: "off", disabled: [], revision: 1 }, entry("policy off", 4));
    expect(stored().events.map((event) => event.outcome)).toEqual(["policy ask", "policy off"]);
  } finally {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
