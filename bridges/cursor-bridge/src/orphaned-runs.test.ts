/**
 * SDK 1.5.3 closes a run whose owning process exited, on resume and on the
 * next send, by writing it `cancelled` with error `orphaned_process`. The
 * write is the only place that shows, so the store is observed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlLocalAgentStore, type LocalAgentRunDocument } from "@cursor/sdk";
import { newSessionState } from "./agent-session.js";
import {
  ORPHANED_PROCESS_ERROR,
  noteOrphanedRunClosed,
  observeOrphanedRunClosures,
  onOrphanedRunClosed,
} from "./orphaned-runs.js";
import { publicRuntime } from "./public.js";
import { CURSOR_ORPHANED_RUN_NOTICE_ID } from "./runtime-notices.js";
import { sessions } from "./state.js";

const roots: string[] = [];

afterEach(async () => {
  sessions.clear();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function store() {
  const root = await mkdtemp(join(tmpdir(), "cursor-orphans-"));
  roots.push(root);
  return new JsonlLocalAgentStore(root);
}

function run(overrides: Partial<LocalAgentRunDocument> = {}): LocalAgentRunDocument {
  return {
    runId: "run-1",
    agentId: "agent-1",
    turnNumber: 1,
    status: "running",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("the orphan observer", () => {
  test("reports a run the SDK closed as orphaned, after the write", async () => {
    const base = await store();
    const observed = observeOrphanedRunClosures(base);
    const seen: Array<[string, string]> = [];
    const stop = onOrphanedRunClosed((agentId, runId) => seen.push([agentId, runId]));
    try {
      await observed.runs.create({ run: run() });
      // An ordinary cancel is not an orphan.
      await observed.runs.update({ run: run({ status: "cancelled" }) });
      expect(seen).toEqual([]);
      await observed.runs.update({
        run: run({ status: "cancelled", error: ORPHANED_PROCESS_ERROR }),
      });
      expect(seen).toEqual([["agent-1", "run-1"]]);
      // The write itself went through to the real store.
      expect((await base.runs.get({ agentId: "agent-1", runId: "run-1" }))?.error).toBe(
        ORPHANED_PROCESS_ERROR,
      );
    } finally {
      stop();
    }
  });

  test("passes everything else through, and wraps once", async () => {
    const base = await store();
    const observed = observeOrphanedRunClosures(base);
    expect(observeOrphanedRunClosures(observed)).toBe(observed);
    expect(observed.agents).toBe(base.agents);
    await observed.runs.create({ run: run() });
    expect((await observed.runs.list({ filter: { agentIds: ["agent-1"] } })).items).toHaveLength(1);
  });
});

test("the session holding the agent counts each closure on one notice", () => {
  const state = newSessionState();
  state.agentId = "agent-1";
  noteOrphanedRunClosed(state, "run-1");
  noteOrphanedRunClosed(state, "run-2");
  expect(publicRuntime(state).notices).toContainEqual(
    expect.objectContaining({
      id: CURSOR_ORPHANED_RUN_NOTICE_ID,
      method: "closedOrphanRunId",
      severity: "warning",
      source: "provider",
      count: 2,
      occurrences: [
        expect.objectContaining({ detail: "run run-1" }),
        expect.objectContaining({ detail: "run run-2" }),
      ],
    }),
  );
});

test("the production listener routes a closure to the session that owns the agent", async () => {
  const owner = newSessionState();
  owner.agentId = "agent-7";
  const other = newSessionState();
  other.agentId = "agent-8";
  sessions.set(owner.id, owner);
  sessions.set(other.id, other);
  const observed = observeOrphanedRunClosures(await store());
  await observed.runs.create({ run: run({ agentId: "agent-7", runId: "run-9" }) });
  await observed.runs.update({
    run: run({
      agentId: "agent-7",
      runId: "run-9",
      status: "cancelled",
      error: ORPHANED_PROCESS_ERROR,
    }),
  });
  expect(owner.conditionNotices?.get(CURSOR_ORPHANED_RUN_NOTICE_ID)).toMatchObject({ count: 1 });
  expect(other.conditionNotices?.has(CURSOR_ORPHANED_RUN_NOTICE_ID)).not.toBe(true);
});
