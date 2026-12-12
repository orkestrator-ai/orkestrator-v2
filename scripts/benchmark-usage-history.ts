// Opt-in. See docs/reports/2026-12-12-usage-history.md for method and limits.
import { deepStrictEqual, equal } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDatabase } from "../apps/backend/src/core/storage/database";
import { openBackendDatabase } from "../apps/backend/src/core/storage/stores";
import { USAGE_HISTORY_STORE } from "../apps/backend/src/core/usage-history-layout";
import {
  applyTurnToRecord,
  emptyUsageSessionRecord,
  parseUsageSessionRecord,
  type UsageSessionRecord,
} from "../apps/backend/src/core/usage-history-record";
import {
  MAX_USAGE_HISTORY_ROWS,
  UsageHistoryStore,
} from "../apps/backend/src/core/usage-history-store";
import {
  shiftUsageDay,
  usageDayKey,
  type UsageHistoryQuery,
} from "@orkestrator/protocol/usage-history";

const now = new Date(2026, 11, 12, 12);
const today = usageDayKey(now);
const count = MAX_USAGE_HISTORY_ROWS;
const sampleInterval = 5_000;
const modes = ["materialized", "incremental"] as const;
type Mode = (typeof modes)[number];
type Row = { key: string; record: UsageSessionRecord };

function seed(database: StorageDatabase) {
  const rows: Record<string, UsageSessionRecord> = {};
  for (let i = 0; i < count; i++) {
    const platform = i === 0 ? "pi" : i % 2 ? "claude" : "codex";
    const stamp = new Date(now.getTime() - (count - i) * 1000).toISOString();
    const record = emptyUsageSessionRecord("env-" + (Math.floor(i / 2) % 100), platform, stamp);
    record.environmentName = "Environment " + i;
    record.projectName = "Project " + i;
    for (let j = 0; j < 4; j++) {
      const day = shiftUsageDay(today, i === 0 ? 80 : (i % 14) + Math.floor(j / 2));
      applyTurnToRecord(
        record,
        {
          turnId: "turn-" + j,
          inputTokens: 100 + i,
          outputTokens: 50,
          cacheReadTokens: 20,
          cacheWriteTokens: 10,
          modelId: "model-" + (j % 2),
          costUsd: 0.125,
        },
        day,
        stamp,
      );
    }
    rows["session-" + i] = record;
  }
  database.writeStore(USAGE_HISTORY_STORE, rows);
}

// The reader from 81d6da004. Only this benchmark instance gets the old reader.
// Both arms use the shipping report, including revision lookup and cache insertion.
function materialize(database: StorageDatabase, sample?: () => void) {
  if (!database.hasStore(USAGE_HISTORY_STORE)) return [];
  const entries = database.rows(USAGE_HISTORY_STORE).list({ values: true });
  const records: Row[] = [];
  for (const entry of entries) {
    if (!entry.value) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry.value);
    } catch {
      continue;
    }
    const record = parseUsageSessionRecord(parsed);
    if (record) records.push({ key: entry.key, record });
    if (sample && records.length % sampleInterval === 0) sample();
  }
  return records;
}

function reader(database: StorageDatabase, mode: Mode) {
  const store = new UsageHistoryStore({ database: () => database, now: () => now });
  if (mode === "materialized") Object.assign(store, { readRecords: () => materialize(database) });
  return store;
}

async function time(store: UsageHistoryStore, query: UsageHistoryQuery) {
  store.clearReportCache();
  Bun.gc(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const start = performance.now();
  const pause = new Promise<number>((resolve) =>
    setImmediate(() => resolve(performance.now() - start)),
  );
  const report = store.report(query);
  const ms = performance.now() - start;
  return { report, ms, pause: await pause };
}

const mib = 1024 ** 2;
function heap() {
  Bun.gc(true);
  return process.memoryUsage().heapUsed / mib;
}

// Sample in separate passes. At the last parse both readers still hold the
// list. Only the baseline also holds all parsed records at that point.
function memory(database: StorageDatabase, mode: Mode, query: UsageHistoryQuery) {
  const store = reader(database, "incremental");
  const originalRows = database.rows;
  let list = 0;
  let last = 0;
  let peak = 0;
  let parsed = 0;
  function sample() {
    parsed += sampleInterval;
    last = heap() - base;
    peak = Math.max(peak, last);
  }
  database.rows = function (name) {
    const rows = originalRows.call(database, name);
    const listRows = rows.list.bind(rows);
    rows.list = (options) => {
      const entries = listRows(options);
      equal(entries.length, count);
      list = heap() - base;
      peak = list;
      return entries;
    };
    return rows;
  };
  const production = (store as unknown as { readRecords(): Iterable<Row> }).readRecords.bind(store);
  Object.assign(store, {
    *readRecords() {
      const rows = mode === "materialized" ? materialize(database, sample) : production();
      let i = 0;
      for (const row of rows) {
        if (++i % sampleInterval === 0) {
          if (mode === "incremental") sample();
          else peak = Math.max(peak, heap() - base);
        }
        yield row;
      }
    },
  });
  const base = heap();
  try {
    store.report(query);
    equal(parsed, count);
    return { list, last, peak: Math.max(peak, heap() - base) };
  } finally {
    database.rows = originalRows;
  }
}

function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function compare(database: StorageDatabase, query: UsageHistoryQuery) {
  const stores = {
    materialized: reader(database, "materialized"),
    incremental: reader(database, "incremental"),
  };
  const samples = [];
  for (let round = 0; round <= 11; round++) {
    const results = [];
    for (const mode of round % 2 ? modes : modes.toReversed()) {
      const { report, ms, pause } = await time(stores[mode], query);
      results.push(report);
      if (round) samples.push({ mode, ms, pause });
    }
    const [result, other] = results;
    if (!result) throw new Error("benchmark round produced no report");
    deepStrictEqual(result, other);
    equal(result.sessions, query.platform ? 57 : count);
    equal(result.recordingSince, shiftUsageDay(today, 80));
    deepStrictEqual(result.recordedPlatforms, ["claude", "codex", "pi"]);
    // The newest stamp belongs to a Claude session, excluded by the Codex filter.
    const label = result.environments.find((e) => e.environmentId === "env-0");
    equal(label?.name, "Environment 19801");
    equal(label?.projectName, "Project 19801");
    if (!round)
      console.log({
        query,
        sessions: result.sessions,
        since: result.recordingSince,
        platforms: result.recordedPlatforms,
        label: label?.name,
      });
  }
  for (const mode of modes) {
    const times = samples.filter((s) => s.mode === mode);
    const live = Array.from({ length: 3 }, () => memory(database, mode, query));
    console.log({
      mode,
      medianMs: median(times.map((t) => t.ms)),
      medianPauseMs: median(times.map((t) => t.pause)),
      maxPauseMs: Math.max(...times.map((t) => t.pause)),
      medianPeakMiB: median(live.map((m) => m.peak)),
      listLiveMiB: median(live.map((m) => m.list)),
      lastLiveMiB: median(live.map((m) => m.last)),
    });
  }
}

const directory = mkdtempSync(join(tmpdir(), "usage-bench-"));
try {
  const database = openBackendDatabase(directory);
  try {
    seed(database);
    const bytes = database
      .rows(USAGE_HISTORY_STORE)
      .list({ values: false })
      .reduce((sum, row) => sum + row.bytes, 0);
    console.log({
      bun: Bun.version,
      cpu: cpus()[0]?.model ?? "unknown",
      count,
      payloadMiB: bytes / mib,
    });
    await compare(database, { days: 90 });
    await compare(database, { days: 7, platform: "codex", environmentId: "env-0" });
  } finally {
    database.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
