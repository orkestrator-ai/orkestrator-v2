import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as shell from "../shell.js";
import {
  PR_BRANCH_BATCH_READING_MAX_AGE_MS,
  PrBranchDiscoveryBatchReader,
  parsePrBranchBatchResponse,
  prBranchBatchQueryArgs,
  type PrBranchMember,
} from "./pr-branch-discovery-batch.js";
import { detectEnvironmentPullRequest } from "./pr-monitor.js";
import type { PrMonitorTarget } from "../git/index.js";

afterEach(() => mock.restore());

const GROUP = { key: "local-gh:github.com:host-cli", host: "github.com" };
const member = (branch: string): PrBranchMember => ({ owner: "acme", repo: "repo", branch });

/** A `gh api graphql` answer listing one merged pull request per branch the arguments name. */
function answer(args: readonly string[], leaveOut?: string): string {
  const data: Record<string, unknown> = {};
  for (let index = 0; ; index++) {
    const branch = args.find((arg) => arg.startsWith(`h${index}=`))?.slice(`h${index}=`.length);
    if (branch === undefined) break;
    data[`b${index}`] =
      branch === leaveOut
        ? null
        : {
            pullRequests: {
              nodes: [
                {
                  url: `https://github.com/acme/repo/pull/${branch.length}`,
                  state: "MERGED",
                  headRefName: branch,
                  baseRefName: "main",
                  isCrossRepository: false,
                  extra: "dropped",
                },
              ],
            },
          };
  }
  return JSON.stringify({ data });
}

describe("branch discovery batch", () => {
  test("names travel as variables and the query lists every state, newest first", () => {
    const args = prBranchBatchQueryArgs("github.com", [member("feature/a"), member("feature/b")]);
    const query = args.find((arg) => arg.startsWith("query="))!;
    expect(query).not.toContain("feature/");
    expect(query).toContain("headRefName: $h1");
    expect(query).toContain("states: [OPEN, CLOSED, MERGED]");
    expect(query).toContain("first: 30");
    expect(args).toContain("h1=feature/b");
    expect(args.slice(0, 4)).toEqual(["api", "graphql", "--hostname", "github.com"]);
  });

  test("a listing keeps `gh pr list` fields only and leaves out a nulled alias", () => {
    const members = [member("feature/a"), member("feature/bb")];
    const listings = parsePrBranchBatchResponse(
      answer(prBranchBatchQueryArgs("github.com", members), "feature/bb"),
      members,
    );
    expect(listings.size).toBe(1);
    expect(Array.from(listings.values())[0]).toEqual([
      {
        url: "https://github.com/acme/repo/pull/9",
        state: "MERGED",
        headRefName: "feature/a",
        baseRefName: "main",
        isCrossRepository: false,
      },
    ]);
    expect(() => parsePrBranchBatchResponse("not json", members)).toThrow();
    expect(() => parsePrBranchBatchResponse(JSON.stringify({ errors: [] }), members)).toThrow();
  });

  test("members due together share one query, and a recent reading answers without one", async () => {
    let clock = 1_000;
    const queries: string[][] = [];
    const reader = new PrBranchDiscoveryBatchReader({
      now: () => clock,
      run: async (_group, args) => {
        queries.push(args);
        return answer(args);
      },
    });
    const branches = Array.from({ length: 10 }, (_, index) => `feature/${index}`);
    // The first round registers each member.
    for (const branch of branches) await reader.read(GROUP, member(branch));
    queries.length = 0;
    clock += 5 * 60_000;
    const listings = await Promise.all(
      branches.map((branch) => reader.read(GROUP, member(branch))),
    );
    expect(queries).toHaveLength(1);
    expect(listings.every((listing) => listing?.length === 1)).toBe(true);
    clock += PR_BRANCH_BATCH_READING_MAX_AGE_MS;
    await reader.read(GROUP, member("feature/3"));
    expect(queries).toHaveLength(1);
    // A container group is never batched here.
    expect(await reader.read({ ...GROUP, containerId: "c1" }, member("feature/3"))).toBeNull();
  });

  test("a left-out branch is listed on its own; a failed batch falls back; a rate limit is rethrown", async () => {
    let mode: "partial" | "broken" | "limited" = "partial";
    const reader = new PrBranchDiscoveryBatchReader({
      now: () => 0,
      run: async (_group, args) => {
        if (mode === "limited") throw new Error("API rate limit exceeded");
        if (mode === "broken") return "<html>";
        return answer(args, "feature/gone");
      },
    });
    expect(await reader.read(GROUP, member("feature/gone"))).toBeNull();
    expect(await reader.read(GROUP, member("feature/gone"))).toBeNull();
    mode = "limited";
    await expect(reader.read({ ...GROUP, key: "other" }, member("feature/new"))).rejects.toThrow(
      "rate limit",
    );
    mode = "broken";
    expect(await reader.read({ ...GROUP, key: "third" }, member("feature/new"))).toBeNull();
  });
});

describe("terminal discovery through the batch", () => {
  const merged: PrMonitorTarget = {
    environmentId: "env-1",
    branch: "feature/login",
    kind: "local",
    worktreePath: "/tmp/project",
    ready: true,
    prUrl: "https://github.com/acme/repo/pull/7",
    prState: "merged",
    hasMergeConflicts: false,
  };

  function stubShell() {
    const gh: string[][] = [];
    spyOn(shell, "runCommand").mockImplementation(async (name, args = []) => {
      if (name === "git") return { stdout: "feature/login\n", stderr: "" };
      gh.push(args);
      return {
        stdout: JSON.stringify([
          {
            url: "https://github.com/acme/repo/pull/7",
            state: "MERGED",
            headRefOid: "a".repeat(40),
            isCrossRepository: false,
            baseRefName: "main",
          },
        ]),
        stderr: "",
      };
    });
    return gh;
  }

  test("a background discovery of a merged PR asks the batch, not `gh pr list`", async () => {
    const gh = stubShell();
    const queries: string[][] = [];
    const branchBatch = new PrBranchDiscoveryBatchReader({
      now: () => 0,
      run: async (group, args) => {
        expect(group.key).toBe("local-gh:github.com:host-cli");
        queries.push(args);
        return answer(args).replace(
          '"url":"https://github.com/acme/repo/pull/13"',
          '"url":"https://github.com/acme/repo/pull/7"',
        );
      },
    });
    const detection = await detectEnvironmentPullRequest(merged, { branchBatch });
    expect(detection).toMatchObject({
      url: "https://github.com/acme/repo/pull/7",
      state: "merged",
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("h0=feature/login");
    expect(gh).toEqual([]);
  });

  test("a fresh read, an open PR or a failed batch still runs `gh` directly", async () => {
    const gh = stubShell();
    const branchBatch = new PrBranchDiscoveryBatchReader({
      now: () => 0,
      run: async () => "<html>",
    });
    await detectEnvironmentPullRequest(merged, { branchBatch, fresh: true });
    expect(gh.at(-1)?.slice(0, 2)).toEqual(["pr", "list"]);
    await detectEnvironmentPullRequest(merged, { branchBatch });
    expect(gh).toHaveLength(2);
    await detectEnvironmentPullRequest({ ...merged, prUrl: null, prState: null }, { branchBatch });
    expect(gh).toHaveLength(3);
  });
});
