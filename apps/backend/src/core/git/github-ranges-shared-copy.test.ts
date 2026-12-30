import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import {
  GITHUB_RANGES_HOLD_FILENAME,
  formatGithubRangesSeed,
  githubRangesSeed,
  githubRangesSeedDirectory,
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
/** Another way for GitHub to fail; `limitUsedUp` and a good answer otherwise. */
let answer: (() => Response) | undefined;
let logs: ReturnType<typeof captureLogs>;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ork-gh-shared-"));
  shared = path.join(root, "shared");
  clock = Date.parse("2026-12-30T12:00:00Z");
  calls = 0;
  limitUsedUp = false;
  answer = undefined;
  logs = captureLogs();
});

afterEach(async () => {
  logs.restore();
  await rm(root, { recursive: true, force: true });
});

const fetcher = async () => {
  calls += 1;
  if (answer) return answer();
  return limitUsedUp
    ? new Response("limit", { status: 403, headers: { "x-ratelimit-remaining": "0" } })
    : new Response(META);
};
const options = () => ({ fetcher, now: () => clock, token: "", sharedDirectory: shared });

async function freshProfile(): Promise<string> {
  return mkdtemp(path.join(root, "profile-"));
}

/** What the profile's containers are told about asking GitHub; null for nothing. */
async function toldContainers(dataDir: string): Promise<string | null> {
  const file = path.join(githubRangesSeedDirectory(dataDir), GITHUB_RANGES_HOLD_FILENAME);
  return readFile(file, "utf8").catch(() => null);
}

const hold = (untilMs: number, cause: string) =>
  `# github-ranges-hold ${new Date(untilMs).toISOString()}\n${cause}\n`;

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

  test("with no copy at all one refusal still covers every profile and its containers", async () => {
    const resetsAt = clock + 40 * MINUTE;
    answer = () =>
      new Response("limit", {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetsAt / 1000) },
      });
    for (let run = 0; run < 3; run += 1) {
      const dataDir = await freshProfile();
      expect(await githubRangesSeed(dataDir, options())).toBeNull();
      expect(await toldContainers(dataDir)).toBe(
        hold(resetsAt, "hourly limit used up, resets 2026-12-30T12:40:00Z"),
      );
    }
    expect(calls).toBe(1);
    // The limit resets before the hour is over, which is when the user was told to retry.
    clock = resetsAt;
    answer = undefined;
    const later = await freshProfile();
    expect(await githubRangesSeed(later, options())).toBe(githubRangesSeedFile(later));
    expect(calls).toBe(2);
    expect(await toldContainers(later)).toBeNull();
  });

  test("a failure that may pass at once is held for five minutes only", async () => {
    await shareCopy(48 * HOUR);
    answer = () => {
      throw new Error("offline");
    };
    const first = await freshProfile();
    expect(await githubRangesSeed(first, options())).toBe(githubRangesSeedFile(first));
    // Over a day old, so the firewall would ask GitHub first unless told not to.
    expect(await toldContainers(first)).toBe(hold(clock + 5 * MINUTE, "GitHub did not answer"));
    clock += 4 * MINUTE;
    await githubRangesSeed(await freshProfile(), options());
    expect(calls).toBe(1);
    clock += 2 * MINUTE;
    answer = undefined;
    const later = await freshProfile();
    await githubRangesSeed(later, options());
    expect(calls).toBe(2);
    expect(await toldContainers(later)).toBeNull();
    expect(await readFile(path.join(shared, "github-ranges"), "utf8")).toBe(
      formatGithubRangesSeed([FETCHED], clock),
    );
    // The profile that failed learns that asking is fine again.
    await githubRangesSeed(first, options());
    expect(await toldContainers(first)).toBeNull();
    expect(calls).toBe(2);
  });

  test("without a copy, containers may still try after anything but a refusal by GitHub", async () => {
    const causes: [() => Response, string | null][] = [
      [() => new Response("", { status: 503 }), null],
      [() => new Response("<html>"), null],
      [
        () => {
          throw new Error("offline");
        },
        null,
      ],
      [() => new Response("", { status: 403 }), "GitHub answered HTTP 403"],
    ];
    for (const [index, [response, cause]] of causes.entries()) {
      answer = response;
      const dataDir = await freshProfile();
      expect(await githubRangesSeed(dataDir, options())).toBeNull();
      expect(await toldContainers(dataDir), String(index)).toBe(
        cause && hold(clock + 5 * MINUTE, cause),
      );
      expect(calls).toBe(index + 1);
      clock += 5 * MINUTE;
    }
  });

  test("a profile that could not write its own seed keeps nobody else from asking", async () => {
    const dataDir = await freshProfile();
    // A directory where the seed file belongs: the rename onto it fails.
    await mkdir(githubRangesSeedFile(dataDir), { recursive: true });
    expect(await githubRangesSeed(dataDir, options())).toBeNull();
    const other = await freshProfile();
    expect(await githubRangesSeed(other, options())).toBe(githubRangesSeedFile(other));
    expect(calls).toBe(2);
  });

  test("a damaged or overlong hold keeps nobody from asking", async () => {
    await mkdir(shared, { recursive: true });
    for (const contents of [
      "",
      "2026-12-30T12:30:00Z\n",
      hold(clock + 2 * HOUR, "hourly limit used up"),
      hold(clock - MINUTE, "hourly limit used up"),
      hold(clock + MINUTE, "not; a cause"),
    ]) {
      await writeFile(path.join(shared, GITHUB_RANGES_HOLD_FILENAME), contents);
      await rm(path.join(shared, "github-ranges"), { force: true });
      calls = 0;
      await githubRangesSeed(await freshProfile(), options());
      expect(calls, contents).toBe(1);
    }
  });

  test("a profile that waits in vain for another process's fetch does not start its own", async () => {
    // A second backend process, whose call to GitHub answers only when told to.
    const holder = Bun.spawn({
      cmd: [
        process.execPath,
        "-e",
        `import { githubRangesSeed } from ${JSON.stringify(path.join(import.meta.dir, "github-ranges-cache.ts"))};
        const [dataDir, sharedDirectory, now] = process.argv.slice(-3);
        const seed = await githubRangesSeed(dataDir, {
          sharedDirectory, token: "", now: () => Number(now), timeoutMs: 60_000,
          fetcher: async () => {
            console.log("asking");
            await Bun.stdin.text();
            return new Response(${JSON.stringify(META)});
          },
        });
        process.exit(seed ? 0 : 1);`,
        "--",
        await freshProfile(),
        shared,
        String(clock),
      ],
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    try {
      const output = holder.stdout.getReader();
      let printed = "";
      while (!printed.includes("asking")) {
        const { done, value } = await output.read();
        if (done) throw new Error("the other profile ended before it asked GitHub");
        printed += new TextDecoder().decode(value);
      }
      const waiting = { ...options(), sharedLockWaitMs: 150 };
      const cold = await freshProfile();
      expect(await githubRangesSeed(cold, waiting)).toBeNull();
      expect(await toldContainers(cold)).toBeNull();
      // An older copy serves meanwhile, and its containers do not ask either.
      await shareCopy(48 * HOUR);
      const dataDir = await freshProfile();
      expect(await githubRangesSeed(dataDir, waiting)).toBe(githubRangesSeedFile(dataDir));
      expect(await toldContainers(dataDir)).toBe(
        hold(clock + 5 * MINUTE, "another test profile is still asking"),
      );
      expect(calls).toBe(0);

      // Once the other answers, its ranges reach the profile that gave up.
      void holder.stdin.end();
      expect(await holder.exited).toBe(0);
      expect(await githubRangesSeed(cold, waiting)).toBe(githubRangesSeedFile(cold));
      expect((await readGithubRangesSeed(githubRangesSeedFile(cold)))?.ranges).toEqual([FETCHED]);
      expect(calls).toBe(0);
    } finally {
      holder.kill();
      await holder.exited;
    }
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
