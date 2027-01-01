import { expect, test } from "bun:test";

import { CommandFailedError, type runCommand } from "../shell.js";
import { GitHubSignInCheck } from "./github-sign-in-check.js";

/** What gh 2.102 prints for a token github.com no longer takes. */
const REFUSED = new CommandFailedError("gh failed", {
  stderr: "gh: Bad credentials (HTTP 401)\n",
  exitCode: 1,
});

function checker(answer: () => unknown) {
  const calls: Array<{ args: readonly string[]; token?: string }> = [];
  let now = 1_000;
  const run = (async (_command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ args, token: options.env?.GH_TOKEN });
    const value = await answer();
    if (value instanceof Error) throw value;
    return { stdout: "", stderr: "" };
  }) as unknown as typeof runCommand;
  const check = new GitHubSignInCheck(run, () => now);
  return { check, calls, advance: (ms: number) => (now += ms) };
}

test("github.com's own answer decides, and the token travels by environment only", async () => {
  const accepted = checker(() => undefined);
  expect(await accepted.check.check("gho_one", undefined)).toEqual({
    state: "accepted",
    checkedAt: "1970-01-01T00:00:01.000Z",
  });
  expect(accepted.calls).toEqual([
    { args: ["api", "--hostname", "github.com", "rate_limit", "--silent"], token: "gho_one" },
  ]);
  const refused = checker(() => REFUSED);
  expect((await refused.check.check("gho_one", undefined)).state).toBe("rejected");
});

test("no network, a timeout, a missing gh or another status is no verdict", async () => {
  for (const error of [
    new CommandFailedError("x", { stderr: "error connecting to api.github.com", exitCode: 1 }),
    new CommandFailedError("x", { stderr: "HTTP 401", timedOut: true }),
    new CommandFailedError("x", { executableMissing: true }),
    new CommandFailedError("x", { stderr: "gh: Forbidden (HTTP 403)", exitCode: 1 }),
    new Error("HTTP 401"),
  ]) {
    const { check } = checker(() => error);
    expect(await check.check("gho_one", undefined)).toEqual({
      state: "unverified",
      checkedAt: null,
    });
  }
});

test("one answer serves later and concurrent reads of the same login, a refusal only briefly", async () => {
  let answer: unknown;
  const { check, calls, advance } = checker(() => answer);
  await Promise.all([check.check("gho_one", undefined), check.check("gho_one", undefined)]);
  advance(9 * 60_000);
  await check.check("gho_one", undefined);
  expect(calls).toHaveLength(1);
  // Another login is never answered with this one's verdict.
  answer = REFUSED;
  expect((await check.check("gho_two", undefined)).state).toBe("rejected");
  advance(31_000);
  answer = undefined;
  expect((await check.check("gho_two", undefined)).state).toBe("accepted");
  expect(calls).toHaveLength(3);
});
