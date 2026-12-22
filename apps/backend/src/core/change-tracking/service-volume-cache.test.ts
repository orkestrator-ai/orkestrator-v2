import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  addLineCounts,
  exactCount,
  FILE_ROWS_CAPPED_REASON,
  partialCount,
} from "@orkestrator/protocol/change-measurements";
import { ChangeEvidenceRecorder } from "@orkestrator/protocol/node/change-tracking/evidence-builders";
import { ChangeEvidenceSpool } from "@orkestrator/protocol/node/change-tracking/evidence-spool";
import { operationVolumeResourceKey } from "./identities.js";
import { OperationVolumeCache, type VolumeFold, type VolumeItem } from "./operation-volume.js";
import { createHarness, spoolSource, type Harness } from "./service-test-support.js";

/**
 * Efficiency plan 3003, S-5: a thread segment's recorded edit activity is
 * folded from cached per-turn items. These tests hold the published volume
 * to a full recomputation from the ledger after every pull.
 */

const harnesses: Harness[] = [];
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.cleanup();
});

const LOGICAL = "env-env-1:tab";

/** Deterministic PRNG (mulberry32), so a failing seed reproduces. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function thread() {
  const spool = new ChangeEvidenceSpool();
  const recorder = new ChangeEvidenceRecorder({
    spool,
    provider: "claude",
    capabilities: {
      resolution: "resolved",
      beforeTurn: "controlled-dispatch",
      afterTurn: "terminal-observed",
      beforeTool: "awaited",
      afterTool: "awaited",
      historicalCallIdentity: "stable",
      fileEvidence: { resolution: "confirmed", kinds: ["replacement"] },
      turnDiff: "absent",
      captureExecutor: "host-worker",
      captureAvailability: "ready",
      backgroundCompletion: "launch-only",
    },
  });
  return { recorder, source: spoolSource(spool) };
}

/** The original ordered fold, independent of the production accumulator. */
function referenceFold(items: Iterable<VolumeItem | null>): VolumeFold {
  let additions = exactCount(0);
  let deletions = exactCount(0);
  const touched = new Set<string>();
  const evidenceRefs: Array<{ evidenceId: string; evidenceRevision: number }> = [];
  const origins: VolumeFold["origins"] = new Set();
  const reasons = new Set<string>();
  let unknownTouched = false;
  for (const item of items) {
    if (!item) continue;
    if (item.kind === "command-excluded") {
      reasons.add("command-activity-excluded");
      continue;
    }
    if (item.kind === "unknown") {
      if (item.counted) reasons.add("contribution-unknown");
      continue;
    }
    additions = addLineCounts(additions, item.additions);
    deletions = addLineCounts(deletions, item.deletions);
    origins.add(item.origin);
    for (const ref of item.evidenceRefs) {
      if (evidenceRefs.length >= 200) break;
      evidenceRefs.push(ref);
    }
    if (item.capped) {
      reasons.add(FILE_ROWS_CAPPED_REASON);
      unknownTouched = true;
      continue;
    }
    if (item.paths === null) {
      unknownTouched = true;
      continue;
    }
    for (const path of item.paths) touched.add(path);
  }
  if (reasons.has("contribution-unknown")) {
    if (additions.value !== null) additions = partialCount(additions.value);
    if (deletions.value !== null) deletions = partialCount(deletions.value);
  }
  if (origins.size > 1) reasons.add("mixed-origins");
  return {
    additions,
    deletions,
    touchedFiles: unknownTouched ? null : touched.size,
    evidenceRefs,
    origins,
    reasons,
    unknownTouched,
  };
}

/** The segment's volume recomputed from the ledger with no cache, as before S-5. */
function recomputed(h: Harness, segmentId: string) {
  const segment = h.service.ledger.segment(segmentId)!;
  const items: Array<VolumeItem | null> = [];
  for (const turn of h.service.ledger.turnsForThread(segment.thread_id, 0, 10_000)) {
    if (turn.segment_id !== segmentId) continue;
    const ids = JSON.parse(h.service.ledger.meta(`turnops:${turn.turn_id}`) ?? "[]") as string[];
    for (const id of ids) {
      const op = h.service.ledger.operation(id);
      if (op) items.push(h.service.measurements.operationVolumeItem(op).item);
    }
  }
  return { fold: referenceFold(items), hasOperations: items.length > 0 };
}

function expectPublishedEqualsRecomputed(h: Harness, label: string) {
  const segment = h.service.threadResource("env-1", LOGICAL);
  if (!segment) throw new Error("expected a segment");
  const published = h.service.projections.selectedMeasurement(
    operationVolumeResourceKey(segment.segmentId, "segment"),
  );
  const { fold: full, hasOperations } = recomputed(h, segment.segmentId);
  if (!hasOperations && !published) return; // No operation has requested publication yet.
  if (!published) throw new Error(`missing published segment volume: ${label}`);
  expect({ label, totals: published.totals }).toEqual({
    label,
    totals: {
      additions: full.additions,
      deletions: full.deletions,
      changedFiles: null,
      touchedFiles: full.touchedFiles,
    },
  });
  expect(published.completeness.reasons).toEqual([...full.reasons].sort());
  expect(published.evidenceRefs).toEqual(full.evidenceRefs);
}

describe("cached operation volume (efficiency plan 3003, S-5)", () => {
  for (const seed of [1, 7, 42]) {
    test(`random turn sequences publish the full recomputation (seed ${seed})`, async () => {
      const h = createHarness();
      harnesses.push(h);
      const { recorder, source } = thread();
      const next = random(seed);
      const pick = <T>(values: readonly T[]) => values[Math.floor(next() * values.length)]!;
      const lines = new Map<string, number>();
      const calls: Array<{ callId: string; path: string; before: string; after: string }> = [];
      let call = 0;
      const pending: typeof calls = [];
      let finishedLate = 0;
      const turns = 14;
      for (let turn = 1; turn <= turns; turn++) {
        const requestId = `r${turn}`;
        await h.service.prepareTurnStart({
          environmentId: "env-1",
          logicalSessionKey: LOGICAL,
          requestId,
          provider: "claude",
          providerSessionId: "s1",
        });
        h.service.markTurnDispatched("env-1", LOGICAL, requestId, "accepted");
        const tools = Math.floor(next() * 4);
        for (let index = 0; index < tools; index++) {
          const callId = `c${++call}`;
          const kind = pick(["edit", "edit", "edit", "shell", "failed", "denied"] as const);
          if (kind === "shell") {
            recorder.tool(
              { conversationId: "s1", callId },
              {
                toolKind: "shell",
                phase: "succeeded",
                executionOccurrence: "started",
                evidence: [],
              },
            );
            continue;
          }
          const path = pick(["a.txt", "b.txt", "c.txt", "d/e.txt"]);
          const was = lines.get(path) ?? 0;
          const grow = 1 + Math.floor(next() * 3);
          const before = Array.from({ length: was }, (_, line) => `${path} ${line}\n`).join("");
          const after =
            before +
            Array.from({ length: grow }, (_, line) => `${path} +${turn}.${line}\n`).join("");
          if (kind === "edit") {
            lines.set(path, was + grow);
            writeFileSync(join(h.repo, path.replace("/", "-")), after);
          }
          const record = { callId, path, before, after };
          calls.push(record);
          // Some edits are seen running first and finish in a later pull,
          // often a later turn's: their own turn's volume moves after it was cached.
          const running = kind === "edit" && next() < 0.4;
          if (running) pending.push(record);
          recorder.tool(
            { conversationId: "s1", callId },
            {
              toolKind: "file-edit",
              phase: running ? "running" : kind === "edit" ? "succeeded" : kind,
              executionOccurrence: kind === "denied" ? "not-started" : "started",
              evidence: [
                {
                  kind: "replacement",
                  path,
                  before,
                  after,
                  extent: "fragment",
                  origin: "input",
                  claim: "proposal",
                },
              ],
            },
          );
        }
        await h.service.pullEvidence(source);
        expectPublishedEqualsRecomputed(h, `seed ${seed} turn ${turn} started`);
        for (const finished of pending.filter(() => next() < 0.5)) {
          pending.splice(pending.indexOf(finished), 1);
          finishedLate += 1;
          recorder.tool(
            { conversationId: "s1", callId: finished.callId },
            {
              toolKind: "file-edit",
              phase: "succeeded",
              executionOccurrence: "started",
              evidence: [
                {
                  kind: "replacement",
                  path: finished.path,
                  before: finished.before,
                  after: finished.after,
                  extent: "fragment",
                  origin: "input",
                  claim: "proposal",
                },
              ],
            },
          );
        }
        await h.service.pullEvidence(source);
        expectPublishedEqualsRecomputed(h, `seed ${seed} turn ${turn}`);
        await h.service.finalizeTurn({
          environmentId: "env-1",
          logicalSessionKey: LOGICAL,
          requestId,
        });
      }
      expect(finishedLate).toBeGreaterThan(0);
      // The cache did its job: most turns were never read again.
      expect(h.service.volumeItems.misses).toBeLessThan(turns * 3);
    });
  }

  test("a pull late in a thread reads only the turn that moved", async () => {
    const h = createHarness();
    harnesses.push(h);
    const { recorder, source } = thread();
    // Use a tiny per-turn cache to exercise a real segment beyond its capacity.
    Object.defineProperty(h.service, "volumeItems", {
      value: new OperationVolumeCache({ turns: 3, bytes: 16 * 1024 }),
    });
    const missesPerPull: number[] = [];
    const turnVisits: number[] = [];
    const itemVisits: number[] = [];
    const turns = 15;
    for (let turn = 1; turn <= turns; turn++) {
      const requestId = `r${turn}`;
      await h.service.prepareTurnStart({
        environmentId: "env-1",
        logicalSessionKey: LOGICAL,
        requestId,
        provider: "claude",
        providerSessionId: "s1",
      });
      h.service.markTurnDispatched("env-1", LOGICAL, requestId, "accepted");
      recorder.tool(
        { conversationId: "s1", callId: `c${turn}` },
        {
          toolKind: "file-edit",
          phase: "succeeded",
          executionOccurrence: "started",
          evidence: [
            {
              kind: "replacement",
              path: `f${turn}.txt`,
              before: "",
              after: `${turn}\n`,
              extent: "fragment",
              origin: "input",
              claim: "proposal",
            },
          ],
        },
      );
      const before = h.service.volumeItems.misses;
      const beforeTurns = h.service.segmentVolumeTurnsVisited;
      const beforeItems = h.service.segmentVolumeItemsVisited;
      await h.service.pullEvidence(source);
      missesPerPull.push(h.service.volumeItems.misses - before);
      turnVisits.push(h.service.segmentVolumeTurnsVisited - beforeTurns);
      itemVisits.push(h.service.segmentVolumeItemsVisited - beforeItems);
      expectPublishedEqualsRecomputed(h, `over-capacity turn ${turn}`);
      await h.service.finalizeTurn({
        environmentId: "env-1",
        logicalSessionKey: LOGICAL,
        requestId,
      });
    }
    // Each pull re-reads at most the live turn (published as a turn and inside its segment).
    expect(Math.max(...missesPerPull.slice(5))).toBeLessThanOrEqual(1);
    expect(turnVisits.slice(5)).toEqual(Array(turns - 5).fill(2));
    expect(itemVisits.slice(5)).toEqual(Array(turns - 5).fill(2));
    const segment = h.service.threadResource("env-1", LOGICAL)!;
    const volume = h.service.projections.selectedMeasurement(
      operationVolumeResourceKey(segment.segmentId, "segment"),
    )!;
    expect(volume.totals.additions).toEqual(exactCount(turns));
    expect(volume.totals.touchedFiles).toBe(turns);
  });
});

test("large segment prefixes keep exact touched paths and reach beyond ten thousand turns", async () => {
  const h = createHarness();
  harnesses.push(h);
  await h.service.prepareTurnStart({
    environmentId: "env-1",
    logicalSessionKey: LOGICAL,
    requestId: "first",
    provider: "claude",
    providerSessionId: "s1",
  });
  h.service.markTurnDispatched("env-1", LOGICAL, "first", "accepted");
  const { segmentId } = h.service.threadResource("env-1", LOGICAL)!;
  const { ledger } = h.service;
  const segment = ledger.segment(segmentId)!;
  const first = ledger.turnsForThread(segment.thread_id, -1, 1)[0]!;
  const insert = (ordinal: number) =>
    ledger.insertTurn({ ...first, turn_id: `fixture-${ordinal}`, ordinal });
  ledger.transaction(() => {
    for (let ordinal = first.ordinal + 1; ordinal <= 10_000; ordinal++) insert(ordinal);
  });
  const manyPaths = Array.from(
    { length: 2_000 },
    (_, index) => `${index}/${"nested/".repeat(160)}a.txt`,
  );
  const item = (paths: string[]): VolumeItem => ({
    kind: "contribution",
    measurementId: "fixture",
    additions: exactCount(1),
    deletions: exactCount(0),
    origin: "provider-counts",
    evidenceRefs: [],
    capped: false,
    paths,
  });
  const initial = item(manyPaths);
  const tail = item([manyPaths[0]!, "another.txt"]);
  const contributions = new Map<string, VolumeItem>([
    [first.turn_id, initial],
    ["fixture-10000", tail],
  ]);
  const items = spyOn(h.service.volumeItems, "items").mockImplementation((id) => {
    const contribution = contributions.get(id);
    return contribution ? [contribution] : [];
  });
  try {
    const publisher = h.service as unknown as {
      publishVolumes(turnIds: Iterable<string>, environmentId: string, fallback: null): void;
    };
    const key = operationVolumeResourceKey(segmentId, "segment");
    const publish = (ordinal: number) => {
      publisher.publishVolumes([`fixture-${ordinal}`], "env-1", null);
      const expected = referenceFold(contributions.values());
      expect(h.service.projections.selectedMeasurement(key)?.totals).toEqual({
        additions: expected.additions,
        deletions: expected.deletions,
        changedFiles: null,
        touchedFiles: expected.touchedFiles,
      });
    };
    publish(10_000);
    for (let ordinal = 10_001; ordinal <= 10_003; ordinal++) {
      insert(ordinal);
      contributions.set(
        `fixture-${ordinal}`,
        item([manyPaths[ordinal - 10_000]!, `new-${ordinal}`]),
      );
      const before = h.service.segmentVolumeTurnsVisited;
      publish(ordinal);
      expect(h.service.segmentVolumeTurnsVisited - before).toBe(2);
    }
  } finally {
    items.mockRestore();
  }
});

describe("OperationVolumeCache", () => {
  const item = (path: string): VolumeItem => ({
    kind: "contribution",
    measurementId: `m-${path}`,
    additions: exactCount(1),
    deletions: exactCount(0),
    origin: "provider-counts",
    evidenceRefs: [],
    capped: false,
    paths: [path],
  });
  const inputs = (turn: string) => ({
    operationIds: [`op-${turn}`],
    selectionKeys: [`effect-${turn}`, `payload-${turn}`],
    items: [item(turn)],
  });

  test("keeps a turn until a write to one of its inputs", () => {
    const cache = new OperationVolumeCache();
    for (const turn of ["t1", "t2", "t3", "t4"]) cache.items(turn, () => inputs(turn));
    expect(cache.misses).toBe(4);
    cache.items("t1", () => inputs("t1"));
    expect(cache.misses).toBe(4);

    cache.noteWrite({ kind: "operation", operationId: "op-t1" });
    cache.noteWrite({ kind: "selection", key: "payload-t2" });
    cache.noteWrite({ kind: "turn-operations", turnId: "t3" });
    cache.noteWrite({ kind: "selection", key: "unrelated" });
    for (const turn of ["t1", "t2", "t3", "t4"]) cache.items(turn, () => inputs(turn));
    expect(cache.misses).toBe(7);

    cache.noteWrite({ kind: "retired" });
    expect(cache.size).toEqual({ turns: 0, bytes: 0 });
  });

  test("a history walk keeps live cached turns even when the segment exceeds capacity", () => {
    const cache = new OperationVolumeCache({ turns: 2, bytes: 16_384 });
    for (const turn of ["t4", "t5"]) cache.items(turn, () => inputs(turn));
    for (let pass = 0; pass < 2; pass++) {
      const before = cache.misses;
      for (const turn of ["t1", "t2", "t3", "t4", "t5"]) {
        cache.items(turn, () => inputs(turn), { history: true });
      }
      expect(cache.misses - before).toBe(3);
    }
  });

  test("is bounded by count and by bytes, least recently used first", () => {
    const counted = new OperationVolumeCache({ turns: 3, bytes: 1 << 30 });
    for (const turn of ["t1", "t2", "t3"]) counted.items(turn, () => inputs(turn));
    counted.items("t1", () => inputs("t1"));
    counted.items("t4", () => inputs("t4"));
    expect(counted.size.turns).toBe(3);
    // t2 was the least recently used.
    counted.items("t2", () => inputs("t2"));
    expect(counted.misses).toBe(5);

    const sized = new OperationVolumeCache({ turns: 1_000, bytes: 4_096 });
    for (let turn = 0; turn < 100; turn++) sized.items(`t${turn}`, () => inputs(`t${turn}`));
    expect(sized.size.bytes).toBeLessThanOrEqual(4_096);
    expect(sized.size.turns).toBeGreaterThan(0);
    // A turn larger than the whole budget is answered and not kept.
    const huge = {
      ...inputs("big"),
      items: [{ ...item("big"), paths: Array.from({ length: 1_000 }, (_, i) => `p${i}`) }],
    };
    expect(sized.items("big", () => huge)).toBe(huge.items);
    expect(sized.size.bytes).toBeLessThanOrEqual(4_096);
  });
});
