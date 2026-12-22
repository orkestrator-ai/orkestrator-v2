import { describe, expect, test } from "bun:test";
import {
  checkFixBlockedReason,
  gitHubActionsJobOf,
  isFailingCheck,
  parseGitHubActionsJobLink,
  projectsOfGitHubRepository,
} from "./github-pull-request-checks.js";

describe("GitHub Actions job links", () => {
  test("reads the run and job of a check's link", () => {
    const base = "https://github.com/Acme/repo/actions/runs/12";
    const run = { owner: "Acme", repo: "repo", runId: 12 };
    expect(parseGitHubActionsJobLink(`${base}/job/34?pr=7`)).toEqual({ ...run, jobId: 34 });
    expect(parseGitHubActionsJobLink(`${base}/attempts/2`)).toEqual(run);
    expect(parseGitHubActionsJobLink(base)).toEqual(run);
  });

  test.each([
    undefined,
    "not a url",
    "http://github.com/acme/repo/actions/runs/12/job/34",
    "https://github.com.evil.example/acme/repo/actions/runs/12/job/34",
    "https://user@github.com/acme/repo/actions/runs/12/job/34",
    "https://github.com/acme/repo/runs/34",
    "https://ci.example/acme/repo/actions/runs/12/job/34",
    "https://github.com/acme/repo/actions/runs/0/job/34",
  ])("refuses %p", (href) => {
    expect(parseGitHubActionsJobLink(href)).toBeNull();
  });

  test("a link into another repository is not this pull request's job", () => {
    const check = {
      detailsUrl: "https://github.com/acme/repo/actions/runs/12/job/34",
      githubActions: true,
    } as const;
    expect(gitHubActionsJobOf({ owner: "ACME", repo: "Repo" }, check)?.jobId).toBe(34);
    expect(gitHubActionsJobOf({ owner: "acme", repo: "other" }, check)).toBeNull();
  });

  test("another CI system's link to a job is not its job", () => {
    const check = { detailsUrl: "https://github.com/acme/repo/actions/runs/12/job/34" };
    expect(gitHubActionsJobOf({ owner: "acme", repo: "repo" }, check)).toBeNull();
  });
});

test("cancelled, timed-out and action-required checks count as failing", () => {
  expect(
    (["failure", "timed-out", "action-required", "cancelled"] as const).every((conclusion) =>
      isFailingCheck({ conclusion }),
    ),
  ).toBe(true);
  expect(
    (["success", "neutral", "skipped", "stale", "pending"] as const).some((conclusion) =>
      isFailingCheck({ conclusion }),
    ),
  ).toBe(false);
});

test("matches projects by their GitHub remote, whatever its form", () => {
  const projects = [
    { id: "ssh", gitUrl: "git@github.com:Acme/Repo.git" },
    { id: "https", gitUrl: "https://github.com/acme/repo" },
    { id: "other", gitUrl: "https://github.com/acme/other" },
    { id: "local", gitUrl: "/srv/repo" },
  ];
  expect(
    projectsOfGitHubRepository({ owner: "acme", repo: "repo" }, projects).map(({ id }) => id),
  ).toEqual(["ssh", "https"]);
});

describe("why Fix with agent is disabled", () => {
  const ready = {
    state: "open",
    checksState: "failure",
    isCrossRepository: false,
    hasProject: true,
  } as const;

  test("an open pull request of a project with failing checks can start", () => {
    expect(checkFixBlockedReason(ready)).toBeNull();
    // An older backend does not report forks in the list; the launch refuses them.
    expect(checkFixBlockedReason({ ...ready, isCrossRepository: undefined })).toBeNull();
  });

  test("names the reason otherwise", () => {
    expect(checkFixBlockedReason({ ...ready, isCrossRepository: true })).toContain("fork");
    expect(checkFixBlockedReason({ ...ready, hasProject: false })).toContain("isn't a project");
    expect(checkFixBlockedReason({ ...ready, state: "merged" })).toContain("not open");
    for (const checksState of ["success", "pending", "none", undefined] as const) {
      expect(checkFixBlockedReason({ ...ready, checksState })).toBe("No checks are failing.");
    }
  });
});
