import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  githubRangesSeed,
  githubRangesSeedFile,
  pendingGithubRangesSeedRefresh,
  readGithubRangesSeed,
} from "./github-ranges-cache.js";

/**
 * The hourly refresh of GitHub's ranges is a conditional request
 * (network-bytes 1009): it sends the last answer's `ETag` and keeps the
 * ranges on a `304`. A loopback stub stands in for `api.github.com/meta`.
 */

const META = { web: ["192.30.252.0/22"], api: ["140.82.112.0/20"], git: ["185.199.108.0/22"] };
const ETAG = 'W/"ranges-1"';
const seen: Array<string | null> = [];
let changed = false;
let server: ReturnType<typeof Bun.serve>;
let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ork-github-ranges-"));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const asked = request.headers.get("if-none-match");
      seen.push(asked);
      if (!changed && asked === ETAG) return new Response(null, { status: 304 });
      const body = changed ? { ...META, web: ["192.30.252.0/22", "143.55.64.0/20"] } : META;
      return Response.json(body, { headers: { etag: changed ? 'W/"ranges-2"' : ETAG } });
    },
  });
});

afterAll(async () => {
  await server.stop(true);
  await rm(root, { recursive: true, force: true });
});

const fetcher = (_url: string, init: { signal: AbortSignal; headers?: Record<string, string> }) =>
  fetch(`http://127.0.0.1:${server.port}/meta`, init);

test("an unchanged ranges document answers 304 and the seed is kept, re-dated", async () => {
  const dataDir = await mkdtemp(path.join(root, "data-"));
  let clock = Date.parse("2026-12-12T00:00:00Z");
  const now = () => clock;
  const file = githubRangesSeedFile(dataDir);

  expect(await githubRangesSeed(dataDir, { fetcher, now })).toBe(file);
  expect(seen.at(-1)).toBeNull();
  const first = await readGithubRangesSeed(file);
  expect(first?.ranges).toEqual(["192.30.252.0/22", "140.82.112.0/20", "185.199.108.0/22"]);

  // An hour later the refresh (in the background: the seed is still young
  // enough to serve) revalidates rather than downloading again.
  clock += 61 * 60_000;
  expect(await githubRangesSeed(dataDir, { fetcher, now })).toBe(file);
  expect(await pendingGithubRangesSeedRefresh(dataDir)).toBe(file);
  expect(seen.at(-1)).toBe(ETAG);
  const kept = await readGithubRangesSeed(file);
  expect(kept?.ranges).toEqual(first?.ranges);
  expect(kept?.fetchedAt).toBe(new Date(clock).toISOString());

  // A changed document is downloaded whole and replaces the seed.
  changed = true;
  try {
    clock += 61 * 60_000;
    expect(await githubRangesSeed(dataDir, { fetcher, now })).toBe(file);
    expect(await pendingGithubRangesSeedRefresh(dataDir)).toBe(file);
    expect(seen.at(-1)).toBe(ETAG);
    expect((await readGithubRangesSeed(file))?.ranges).toContain("143.55.64.0/20");
  } finally {
    changed = false;
  }
});

test("a seed with no validator is fetched unconditionally", async () => {
  const dataDir = await mkdtemp(path.join(root, "data-"));
  expect(await githubRangesSeed(dataDir, { fetcher })).toBe(githubRangesSeedFile(dataDir));
  expect(seen.at(-1)).toBeNull();
});

test.each(["before request", "while in flight"])(
  "a replaced seed is preserved when a 304 arrives after replacement %s",
  async (when) => {
    const dataDir = await mkdtemp(path.join(root, "data-"));
    let clock = Date.parse("2026-12-12T00:00:00Z");
    const now = () => clock;
    const file = githubRangesSeedFile(dataDir);
    expect(await githubRangesSeed(dataDir, { fetcher, now })).toBe(file);
    const fetchedAt = new Date(clock).toISOString();
    const replacement = `# github-ranges ${fetchedAt}\n143.55.64.0/20\n`;
    clock += 61 * 60_000;
    if (when === "before request") await writeFile(file, replacement);
    let asked: string | undefined;
    await githubRangesSeed(dataDir, {
      now,
      fetcher: async (_url, init) => {
        asked = init.headers?.["if-none-match"];
        if (when === "while in flight") await writeFile(file, replacement);
        return new Response(null, { status: 304 });
      },
    });
    expect(await pendingGithubRangesSeedRefresh(dataDir)).toBe(file);
    expect(asked).toBe(when === "before request" ? undefined : ETAG);
    expect(await readGithubRangesSeed(file)).toEqual({ fetchedAt, ranges: ["143.55.64.0/20"] });
  },
);
