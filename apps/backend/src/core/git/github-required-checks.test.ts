import { expect, test } from "bun:test";
import { readUnmetRequiredChecks, requiredChecksMessage } from "./github-required-checks.js";
import type { GitHubFetch } from "./index.js";

const ref = { owner: "acme", repo: "repo", number: 7 };
const sha = "a".repeat(40);

function github(answers: Record<string, () => Response>): GitHubFetch {
  return (async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/pulls/7"))
      return Response.json({ number: 7, state: "open", head: { sha }, base: { ref: "main" } });
    const found = Object.entries(answers).find(([suffix]) => pathname.endsWith(suffix));
    return found ? found[1]() : Response.json({ message: "Not Found" }, { status: 404 });
  }) as GitHubFetch;
}
const run = (name: string, conclusion: string | null) => ({
  id: ["build", "lint", "slow"].indexOf(name) + 1,
  name,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
});
const read = (fetchImpl: GitHubFetch) =>
  readUnmetRequiredChecks("fixture-only", ref, { fetchImpl, cache: null });

test("names what branch protection and rulesets require and the commit does not pass", async () => {
  const unmet = await read(
    github({
      "/rules/branches/main": () =>
        Response.json([
          { type: "pull_request" },
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [
                { context: "e2e" },
                { context: "slow" },
                { context: "lint" },
              ],
            },
          },
        ]),
      "/branches/main": () =>
        Response.json({
          protection: { required_status_checks: { contexts: ["build", "lint"] } },
        }),
      "/check-runs": () =>
        Response.json({
          check_runs: [run("build", "success"), run("lint", "failure"), run("slow", null)],
        }),
      "/status": () => Response.json({ statuses: [] }),
    }),
  );
  expect(unmet).toEqual({
    headSha: sha,
    failed: ["lint"],
    missing: ["e2e"],
    pending: ["slow"],
    running: true,
    latestCheckAt: null,
    createdAt: null,
  });
  expect(requiredChecksMessage(unmet)).toBe(
    "The branch protection on GitHub requires checks this pull request does not pass: “lint” failed; “e2e” did not run; “slow” did not finish yet.",
  );
  expect(requiredChecksMessage({ failed: [], missing: [], pending: [] })).toBeNull();
});

test("says when checks last moved, and that one of the two sources did not answer", async () => {
  const unmet = await read(
    github({
      "/rules/branches/main": () => Response.json({ message: "Server Error" }, { status: 502 }),
      "/branches/main": () =>
        Response.json({ protection: { required_status_checks: { contexts: ["gate"] } } }),
      "/check-runs": () =>
        Response.json({
          check_runs: [
            { ...run("build", "success"), completed_at: "2026-01-01T00:05:00Z" },
            { ...run("lint", "success"), completed_at: "2026-01-01T00:03:00Z" },
          ],
        }),
      "/status": () =>
        Response.json({
          statuses: [{ context: "docs", state: "success", updated_at: "2026-01-01T00:04:00Z" }],
        }),
    }),
  );
  expect(unmet).toMatchObject({
    missing: ["gate"],
    running: false,
    latestCheckAt: "2026-01-01T00:05:00Z",
  });
  expect(unmet.unread).toMatchObject({ status: 502 });
});
