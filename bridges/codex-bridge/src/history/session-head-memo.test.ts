/**
 * The per-rollout head memo behind the transcript catalogue (efficiency item
 * 2006, B-6): an unchanged rollout is not re-read, a changed one is, and the
 * memo stays inside its bounds.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildTranscriptCatalog, getSessionMetaFromTranscriptPath } from "./rollout.js";
import {
  getSessionHeadMemoStatsForTesting,
  readSessionHeadFacts,
  resetSessionHeadMemoForTesting,
} from "./session-head-memo.js";

const roots: string[] = [];
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.CODEX_HOME;
  resetSessionHeadMemoForTesting();
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  resetSessionHeadMemoForTesting();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function codexHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "codex-head-memo-"));
  roots.push(root);
  process.env.CODEX_HOME = root;
  return root;
}

async function writeRollout(root: string, threadId: string, prompt = "First prompt") {
  const path = join(root, "sessions", "2026", "12", "06", `${threadId}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    `${[
      JSON.stringify({
        type: "session_meta",
        payload: { id: threadId, cwd: "/workspace", timestamp: "2026-12-06T10:00:00.000Z" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] },
      }),
    ].join("\n")}\n`,
    "utf8",
  );
  return path;
}

describe("the rollout head memo", () => {
  test("a second catalogue read with unchanged files reads no rollout head", async () => {
    const root = await codexHome();
    for (let index = 0; index < 12; index += 1) await writeRollout(root, `thread-${index}`);
    const first = await buildTranscriptCatalog();
    expect(first.metas).toHaveLength(12);
    expect(getSessionHeadMemoStatsForTesting().headReads).toBe(12);

    const second = await buildTranscriptCatalog();
    expect(getSessionHeadMemoStatsForTesting().headReads).toBe(12);
    expect(second.metas).toEqual(first.metas);
    expect([...second.transcriptPathByThreadId]).toEqual([...first.transcriptPathByThreadId]);
  });

  test("a rollout whose size or modification time moved is read again", async () => {
    const root = await codexHome();
    const grown = await writeRollout(root, "thread-grown", "Old prompt");
    const touched = await writeRollout(root, "thread-touched");
    await buildTranscriptCatalog();
    expect(getSessionHeadMemoStatsForTesting().headReads).toBe(2);

    // Appended: the size moved.
    await appendFile(grown, `${JSON.stringify({ type: "event_msg", payload: { type: "x" } })}\n`);
    // Same bytes, new modification time.
    const later = new Date(Date.now() + 60_000);
    await utimes(touched, later, later);
    await buildTranscriptCatalog();
    expect(getSessionHeadMemoStatsForTesting().headReads).toBe(4);

    // Rewritten in place with a different first prompt: read again, and the
    // new title is what the catalogue reports.
    await writeRollout(root, "thread-grown", "A new and longer first prompt");
    const catalog = await buildTranscriptCatalog();
    expect(getSessionHeadMemoStatsForTesting().headReads).toBe(5);
    expect(catalog.metaByPath.get(grown)?.title).toContain("A new and longer first prompt");
  });

  test("per-caller fallbacks are applied on every read, not memoised", async () => {
    const root = await codexHome();
    const path = await writeRollout(root, "thread-fallback");
    expect(await getSessionMetaFromTranscriptPath(path, "Indexed title")).toMatchObject({
      title: "Indexed title",
      titleSource: "codex",
    });
    expect(await getSessionMetaFromTranscriptPath(path)).toMatchObject({
      title: "First prompt",
      titleSource: "prompt",
      updatedAt: "2026-12-06T10:00:00.000Z",
      cwd: "/workspace",
    });
    expect(getSessionHeadMemoStatsForTesting().headReads).toBe(1);
  });

  test("a rollout with no session header is remembered as such until it changes", async () => {
    const root = await codexHome();
    const path = join(root, "sessions", "2026", "12", "06", "headless.jsonl");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify({ type: "event_msg", payload: {} })}\n`);
    expect(await getSessionMetaFromTranscriptPath(path)).toBeNull();
    expect(await getSessionMetaFromTranscriptPath(path)).toBeNull();
    expect(getSessionHeadMemoStatsForTesting().headReads).toBe(1);
    await writeRollout(root, "headless");
    expect((await getSessionMetaFromTranscriptPath(path))?.id).toBe("headless");
  });

  test("retries a failed head read with the same stat identity", async () => {
    const root = await codexHome();
    const path = await writeRollout(root, "thread-retry");
    let reads = 0;
    const readHead = async () => {
      reads += 1;
      return reads === 1 ? undefined : { id: "thread-retry" };
    };
    expect(await readSessionHeadFacts(path, readHead)).toBeNull();
    expect(getSessionHeadMemoStatsForTesting().entries).toBe(0);
    expect(await readSessionHeadFacts(path, readHead)).toEqual({ id: "thread-retry" });
    expect(await readSessionHeadFacts(path, readHead)).toEqual({ id: "thread-retry" });
    expect(reads).toBe(2);
  });

  test("never exceeds its count bound, or its byte bound", async () => {
    const root = await codexHome();
    resetSessionHeadMemoForTesting({ entries: 5 });
    for (let index = 0; index < 9; index += 1) await writeRollout(root, `thread-${index}`);
    await buildTranscriptCatalog();
    expect(getSessionHeadMemoStatsForTesting().entries).toBe(5);
    // The same walk order preserves five hits instead of cycling the memo.
    await buildTranscriptCatalog();
    expect(getSessionHeadMemoStatsForTesting()).toMatchObject({ entries: 5, headReads: 13 });

    resetSessionHeadMemoForTesting({ bytes: 2_000 });
    await buildTranscriptCatalog();
    const stats = getSessionHeadMemoStatsForTesting();
    expect(stats.bytes).toBeLessThanOrEqual(2_000);
    expect(stats.entries).toBeGreaterThan(0);
    expect(stats.entries).toBeLessThan(9);
  });
});
