import { describe, expect, test } from "bun:test";
import type { Environment } from "./models.js";
import { checkPullRequestMerge } from "./pull-request-merge-preflight.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const MOVED = "c".repeat(40);

/**
 * A scripted shell: `ls-remote` answers come from per-ref queues, the merge
 * check prints `mergeResult`, and every other Git call succeeds.
 */
function scripted(options: { remote: Record<string, string[]>; mergeResult?: string }) {
  const calls: string[][] = [];
  const shell = {
    git: async (_environment: Environment, args: string[]) => {
      calls.push(["git", ...args]);
      return args.includes("check-ref-format") ? "" : `${options.mergeResult ?? "clean"}\n`;
    },
    remoteGit: async (_environment: Environment, command: string, args: string[]) => {
      calls.push([command, ...args]);
      if (command !== "ls-remote") return "";
      const ref = args.at(-1)!;
      const next = options.remote[ref]?.shift();
      if (next === undefined) throw new Error(`unexpected ls-remote ${ref}`);
      return next;
    },
  };
  return { calls, target: { shell, environment: { branch: "work" } as Environment } };
}

const line = (sha: string, ref: string) => `${sha}\t${ref}\n`;

describe("checkPullRequestMerge", () => {
  test("checks the exact advertised base commit, fetched without touching tracking refs", async () => {
    const { calls, target } = scripted({
      remote: { "refs/heads/main": [line(BASE, "refs/heads/main"), line(BASE, "refs/heads/main")] },
      mergeResult: "conflict",
    });
    expect(await checkPullRequestMerge(target, "main", "work", HEAD, false)).toBe("conflict");
    expect(calls).toContainEqual([
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--refmap=",
      "origin",
      BASE,
    ]);
  });

  test("refuses a short or malformed workspace commit before asking the remote", async () => {
    const { calls, target } = scripted({ remote: {} });
    await expect(checkPullRequestMerge(target, "main", "work", "abc123", false)).rejects.toThrow(
      "full workspace commit",
    );
    expect(calls).toEqual([]);
  });

  test("fails closed when the base moves during the check", async () => {
    const { target } = scripted({
      remote: {
        "refs/heads/main": [line(BASE, "refs/heads/main"), line(MOVED, "refs/heads/main")],
      },
    });
    await expect(checkPullRequestMerge(target, "main", "work", HEAD, false)).rejects.toThrow(
      "base branch moved",
    );
  });

  test("a pushed check requires origin's head to be the workspace commit before and after", async () => {
    const before = scripted({ remote: { "refs/heads/work": [line(MOVED, "refs/heads/work")] } });
    await expect(checkPullRequestMerge(before.target, "main", "work", HEAD, true)).rejects.toThrow(
      "no longer matches",
    );
    const after = scripted({
      remote: {
        "refs/heads/work": [line(HEAD, "refs/heads/work"), line(MOVED, "refs/heads/work")],
        "refs/heads/main": [line(BASE, "refs/heads/main"), line(BASE, "refs/heads/main")],
      },
    });
    await expect(checkPullRequestMerge(after.target, "main", "work", HEAD, true)).rejects.toThrow(
      "published head moved",
    );
  });

  test.each([
    ["an abbreviated commit", `${BASE.slice(0, 12)}\trefs/heads/main\n`],
    ["another ref", line(BASE, "refs/heads/main-old")],
    ["extra fields", `${BASE}\trefs/heads/main\textra\n`],
    ["nothing", ""],
  ])("refuses an ls-remote answer with %s", async (_name, answer) => {
    const { target } = scripted({ remote: { "refs/heads/main": [answer] } });
    await expect(checkPullRequestMerge(target, "main", "work", HEAD, false)).rejects.toThrow(
      "exact branch commit",
    );
  });

  test("refuses an unexpected merge check result", async () => {
    const { target } = scripted({
      remote: { "refs/heads/main": [line(BASE, "refs/heads/main")] },
      mergeResult: "maybe",
    });
    await expect(checkPullRequestMerge(target, "main", "work", HEAD, false)).rejects.toThrow(
      "Unexpected merge check result",
    );
  });

  test.each(["release/1+hotfix", "team@stable"])(
    "accepts the pull-request target name %s",
    async (base) => {
      const ref = `refs/heads/${base}`;
      const { target } = scripted({ remote: { [ref]: [line(BASE, ref), line(BASE, ref)] } });
      expect(await checkPullRequestMerge(target, base, "work", HEAD, false)).toBe("clean");
    },
  );

  test.each(["work", "-main", "release..x", "a@{b}", "trailing/"])(
    "refuses the base %s",
    async (base) => {
      const { target } = scripted({ remote: {} });
      await expect(checkPullRequestMerge(target, base, "work", HEAD, false)).rejects.toThrow(
        "valid base",
      );
    },
  );
});
