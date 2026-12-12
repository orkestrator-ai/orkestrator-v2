import { describe, expect, test } from "bun:test";
import {
  CoordinatorPullRequestWatches,
  WATCHED_PR_MAX_READS_PER_SWEEP,
  WATCHED_PR_POLL_INTERVAL_MS,
} from "./pr-watches.js";
import { createGitHubConditionalCache } from "../git/index.js";
import { withTemporaryStorage } from "../storage/test-support.js";

/**
 * Plan 1014: the watched pull request sweep keeps its conditional requests
 * for a large watch. The shared GitHub cache holds 200 entries, which a sweep
 * of four reads per pull request outgrew at about fifty watches, turning every
 * 304 into a full body.
 */
const PROJECT_ID = "project-a";
const WATCHES = 60;
/** Each pull request has its own head commit, so its checks have their own URLs. */
const headSha = (number: string) => Number(number).toString(16).padStart(40, "a");

interface GitHubRequest {
  path: string;
  ifNoneMatch: string | null;
}

/** GitHub on a stub `fetch`: every body has a stable ETag and answers 304 to it. */
function gitHubStub() {
  const requests: GitHubRequest[] = [];
  const fetchImpl = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const ifNoneMatch = new Headers(init?.headers).get("if-none-match");
      requests.push({ path: url.pathname, ifNoneMatch });
      const etag = `"${url.pathname}"`;
      if (ifNoneMatch === etag) return new Response(null, { status: 304, headers: { etag } });
      const pull = /\/pulls\/(\d+)$/.exec(url.pathname);
      const body = pull
        ? {
            number: Number(pull[1]),
            title: `Pull request ${pull[1]}`,
            state: "open",
            draft: false,
            merged: false,
            mergeable_state: "blocked",
            head: { sha: headSha(pull[1]!) },
            html_url: `https://github.com/acme/app/pull/${pull[1]}`,
          }
        : url.pathname.endsWith("/check-runs")
          ? { total_count: 0, check_runs: [] }
          : url.pathname.endsWith("/status")
            ? { state: "success", statuses: [] }
            : [];
      return Response.json(body, { headers: { etag } });
    },
    { preconnect: fetch.preconnect },
  ) as typeof fetch;
  return { requests, fetchImpl };
}

describe("the watched pull request sweep cache", () => {
  test("sixty watched pull requests still revalidate with If-None-Match", async () => {
    await withTemporaryStorage(async (storage) => {
      await storage.addProject({
        id: PROJECT_ID,
        name: "A",
        gitUrl: "git@github.com:acme/app.git",
        localPath: null,
        addedAt: new Date(0).toISOString(),
        order: 0,
      });
      let now = Date.parse("2026-12-12T10:00:00.000Z");
      const github = gitHubStub();
      const facade = {
        watchedPullRequests: storage.watchedPullRequests,
        getProject: (id: string) => storage.getProject(id),
        loadProjects: () => storage.loadProjects(),
        loadConfig: () => storage.loadConfig(),
        sendAgentMail: async () => {
          throw new Error("nothing changes, so nothing is sent");
        },
        coordinators: {
          listCoordinatorWorkflowAssociations: async () => [],
          getCoordinatorWorkspace: async () => ({ id: "coord-1", conversations: [] }) as never,
        },
      } as unknown as ConstructorParameters<typeof CoordinatorPullRequestWatches>[0]["storage"];
      const watches = new CoordinatorPullRequestWatches({
        storage: facade,
        now: () => now,
        token: async () => "token",
        fetchImpl: github.fetchImpl,
      });
      for (let number = 1; number <= WATCHES; number += 1) {
        await watches.watch(PROJECT_ID, { owner: "acme", repo: "app", number }, "rendered");
      }
      const sweepsPerRound = Math.ceil(WATCHES / WATCHED_PR_MAX_READS_PER_SWEEP);
      // First round: every pull request is read once, in full.
      for (let sweep = 0; sweep < sweepsPerRound; sweep += 1) await watches.sweep();
      const firstRound = github.requests.splice(0);
      const pulls = firstRound.filter((request) => /\/pulls\/\d+$/.test(request.path));
      expect(new Set(pulls.map((request) => request.path)).size).toBe(WATCHES);
      expect(firstRound).toHaveLength(WATCHES * 4);
      expect(firstRound.every((request) => request.ifNoneMatch === null)).toBe(true);

      // Second round: every request revalidates, so every answer is a 304.
      now += WATCHED_PR_POLL_INTERVAL_MS;
      for (let sweep = 0; sweep < sweepsPerRound; sweep += 1) await watches.sweep();
      expect(github.requests).toHaveLength(WATCHES * 4);
      expect(github.requests.filter((request) => request.ifNoneMatch === null)).toEqual([]);
    });
  });
});

describe("a resizable conditional cache", () => {
  test("shrinking it evicts the least recently used entries at once", () => {
    const cache = createGitHubConditionalCache({ maxEntries: 8, maxBytes: 1_000 });
    for (let index = 0; index < 8; index += 1) {
      cache.set(`k${index}`, { etag: `"${index}"`, data: index, link: null, size: 10 });
    }
    cache.get("k0");
    cache.setMaxEntries(2);
    expect(cache.size).toBe(2);
    expect(cache.maxEntries).toBe(2);
    expect(cache.get("k0")?.data).toBe(0);
    expect(cache.get("k7")?.data).toBe(7);
    expect(cache.get("k1")).toBeUndefined();
    // The byte bound still holds after it grows again.
    cache.setMaxEntries(1_000);
    for (let index = 0; index < 200; index += 1) {
      cache.set(`b${index}`, { etag: `"b${index}"`, data: index, link: null, size: 10 });
    }
    expect(cache.size).toBe(100);
  });
});
