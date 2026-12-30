import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import {
  formatGithubRangesSeed,
  githubRangesSeed,
  githubRangesSeedFile,
  pendingGithubRangesSeedRefresh,
  readGithubRangesSeed,
} from "./github-ranges-cache.js";

/**
 * Test profiles on one machine share one copy of GitHub's ranges, so repeated
 * suite runs do not spend its anonymous hourly limit. Every answer from GitHub
 * here is a stand-in.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RANGE = "192.30.252.0/22";
const FETCHED = "140.82.112.0/20";
const META = JSON.stringify({ web: [FETCHED], api: [], git: [] });

let root: string;
let shared: string;
let clock: number;
let calls: number;
let limitUsedUp: boolean;
let logs: ReturnType<typeof captureLogs>;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ork-gh-shared-"));
  shared = path.join(root, "shared");
  clock = Date.parse("2026-12-30T12:00:00Z");
  calls = 0;
  limitUsedUp = false;
  logs = captureLogs();
});

afterEach(async () => {
  logs.restore();
  await rm(root, { recursive: true, force: true });
});

const fetcher = async () => {
  calls += 1;
  return limitUsedUp
    ? new Response("limit", { status: 403, headers: { "x-ratelimit-remaining": "0" } })
    : new Response(META);
};
const options = () => ({ fetcher, now: () => clock, token: "", sharedDirectory: shared });

async function freshProfile(): Promise<string> {
  return mkdtemp(path.join(root, "profile-"));
}

async function shareCopy(ageMs: number, contents?: string): Promise<void> {
  await mkdir(shared, { recursive: true });
  await writeFile(
    path.join(shared, "github-ranges"),
    contents ?? formatGithubRangesSeed([RANGE], clock - ageMs),
  );
}

describe("the ranges copy test profiles share", () => {
  test("a fresh profile uses a recent copy, with its date, and never asks GitHub", async () => {
    await shareCopy(59 * MINUTE);
    const dataDir = await freshProfile();
    expect(await githubRangesSeed(dataDir, options())).toBe(githubRangesSeedFile(dataDir));
    expect(await readGithubRangesSeed(githubRangesSeedFile(dataDir))).toEqual({
      fetchedAt: new Date(clock - 59 * MINUTE).toISOString(),
      ranges: [RANGE],
    });
    expect(calls).toBe(0);
  });

  test("profiles starting together make one call between them, and the next hour one more", async () => {
    const profiles = await Promise.all([freshProfile(), freshProfile(), freshProfile()]);
    const seedAll = () => Promise.all(profiles.map((dir) => githubRangesSeed(dir, options())));
    expect(await seedAll()).toEqual(profiles.map(githubRangesSeedFile));
    expect(calls).toBe(1);
    clock += HOUR;
    await seedAll();
    await Promise.all(profiles.map((dir) => pendingGithubRangesSeedRefresh(dir)));
    expect(calls).toBe(2);
    for (const dir of profiles) {
      expect((await readGithubRangesSeed(githubRangesSeedFile(dir)))?.fetchedAt).toBe(
        new Date(clock).toISOString(),
      );
    }
  });

  test("with the limit used up an older copy still serves, and one refusal covers the hour", async () => {
    limitUsedUp = true;
    await shareCopy(5 * HOUR);
    for (let run = 0; run < 3; run += 1) {
      const dataDir = await freshProfile();
      expect(await githubRangesSeed(dataDir, options())).toBe(githubRangesSeedFile(dataDir));
      // Its own date, so the container's firewall judges its real age.
      expect((await readGithubRangesSeed(githubRangesSeedFile(dataDir)))?.fetchedAt).toBe(
        new Date(clock - 5 * HOUR).toISOString(),
      );
    }
    expect(calls).toBe(1);
    clock += HOUR;
    limitUsedUp = false;
    const later = await freshProfile();
    await githubRangesSeed(later, options());
    expect(calls).toBe(2);
    expect((await readGithubRangesSeed(githubRangesSeedFile(later)))?.ranges).toEqual([FETCHED]);
  });

  test("a damaged, too old, future or foreign copy is refused whole", async () => {
    limitUsedUp = true;
    const stamp = () => new Date(clock - MINUTE).toISOString();
    const refused = {
      "too old": formatGithubRangesSeed([RANGE], clock - 8 * 24 * HOUR),
      future: formatGithubRangesSeed([RANGE], clock + HOUR),
      "no ranges": `# github-ranges ${stamp()}\n`,
      "one line is no range": `# github-ranges ${stamp()}\n${RANGE}\n<html>\n`,
      "cut off": `# github-ranges ${stamp()}\n${RANGE}\n140.82.11`,
      "no date": `${RANGE}\n`,
      "over the size bound": formatGithubRangesSeed(Array(6_000).fill(RANGE), clock - MINUTE),
    };
    for (const [name, contents] of Object.entries(refused)) {
      await shareCopy(0, contents);
      const dataDir = await freshProfile();
      expect(await githubRangesSeed(dataDir, options()), name).toBeNull();
      expect(await readGithubRangesSeed(githubRangesSeedFile(dataDir)), name).toBeNull();
    }
    const target = path.join(root, "elsewhere");
    await writeFile(target, formatGithubRangesSeed([RANGE], clock - MINUTE));
    await rm(path.join(shared, "github-ranges"));
    await symlink(target, path.join(shared, "github-ranges"));
    expect(await githubRangesSeed(await freshProfile(), options())).toBeNull();
  });

  test("a shared directory that cannot be used leaves the profile fetching for itself", async () => {
    await writeFile(shared, "a file, not a directory");
    const dataDir = await freshProfile();
    expect(await githubRangesSeed(dataDir, options())).toBe(githubRangesSeedFile(dataDir));
    expect(calls).toBe(1);
    expect(await readFile(shared, "utf8")).toBe("a file, not a directory");
  });
});
