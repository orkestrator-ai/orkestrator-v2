import { describe, expect, test } from "bun:test";
import {
  boundedGitHubPullRequestRef,
  gitHubPullRequestKey,
  gitHubPullRequestUrl,
  isGitHubPullRequestRef,
  parseGitHubPullRequestLink,
  recordedGitHubPullRequestRef,
  sameNumberInProjectRepository,
} from "./github-pull-requests.js";

test("a reference another machine sent is checked, bounded and stripped to its three fields", () => {
  const ref = { owner: "Acme", repo: "widget", number: 42 };
  expect(boundedGitHubPullRequestRef({ ...ref, title: "secret" })).toEqual(ref);
  for (const value of [
    null,
    "acme/widget#42",
    { ...ref, owner: "a".repeat(101) },
    { ...ref, repo: "r".repeat(101) },
    { ...ref, owner: "../x" },
    { ...ref, number: 0 },
  ]) {
    expect(boundedGitHubPullRequestRef(value)).toBeNull();
  }
});

test("a recorded URL gives its reference; any other text gives none", () => {
  expect(recordedGitHubPullRequestRef("https://github.com/acme/widget/pull/42")).toEqual({
    owner: "acme",
    repo: "widget",
    number: 42,
  });
  for (const url of [null, undefined, "", "not a url", "https://example.com/acme/widget/pull/42"]) {
    expect(recordedGitHubPullRequestRef(url)).toBeNull();
  }
});

describe("sameNumberInProjectRepository", () => {
  const project = { owner: "Acme", name: "Widget" };

  test.each([
    ["the exact repository", "Acme", "Widget"],
    ["an owner and name that differ only by case", "aCME", "wIDGET"],
    ["another repository of the same owner", "Acme", "gadget"],
    ["another repository of another owner", "ada", "gadget"],
  ])("suggests nothing for %s", (_label, owner, repo) => {
    expect(sameNumberInProjectRepository({ owner, repo, number: 7 }, project)).toBeNull();
  });

  test.each(["Widget", "widget", "WIDGET"])(
    "suggests the project's own casing for %s under another owner",
    (repo) => {
      expect(sameNumberInProjectRepository({ owner: "Ada", repo, number: 7 }, project)).toEqual({
        owner: "Acme",
        repo: "Widget",
        number: 7,
      });
    },
  );
});

describe("parseGitHubPullRequestLink", () => {
  test.each([
    ["https://github.com/acme/repo/pull/1", "summary", 1],
    ["https://github.com/acme/repo/pull/12/", "summary", 12],
    ["https://github.com/acme/repo/pull/1/files", "code", 1],
    ["https://github.com/acme/repo/pull/1/changes", "code", 1],
    ["https://github.com/acme/repo/pull/1/files/abc123", "code", 1],
    ["https://github.com/acme/repo/pull/1/commits", "timeline", 1],
    ["https://github.com/acme/repo/pull/1/commits/abc123", "timeline", 1],
    ["https://github.com/acme/repo/pull/1/checks", "summary", 1],
    ["https://github.com/acme/repo/pull/1#issuecomment-99", "summary", 1],
    ["https://github.com/acme/repo/pull/1/files#diff-abc", "code", 1],
    ["https://www.github.com/acme/my.repo_x-1/pull/42?tab=x", "summary", 42],
    ["https://GitHub.com/acme/repo/pull/3", "summary", 3],
  ] as const)("accepts %s", (href, view, number) => {
    const parsed = parseGitHubPullRequestLink(href);
    expect(parsed).toEqual({
      owner: "acme",
      repo: href.includes("my.repo") ? "my.repo_x-1" : "repo",
      number,
      view,
    });
  });

  test.each([
    "http://github.com/acme/repo/pull/1",
    "https://gitlab.com/acme/repo/pull/1",
    "https://github.com.evil.example/acme/repo/pull/1",
    "https://gist.github.com/acme/repo/pull/1",
    "https://github.com/acme/repo/issues/1",
    "https://github.com/acme/repo/pull/0",
    "https://github.com/acme/repo/pull/01",
    "https://github.com/acme/repo/pull/abc",
    "https://github.com/acme/repo/pull/99999999999999999999",
    "https://user:pass@github.com/acme/repo/pull/1",
    "https://token@github.com/acme/repo/pull/1",
    "https://github.com/acme/repo/pull/1/files/a/b",
    "https://github.com/acme/repo/pull/1/settings",
    "https://github.com/acme/repo/pull",
    "https://github.com/acme/repo",
    "https://github.com/ac%20me/repo/pull/1",
    "not a url",
    "",
  ])("rejects %s", (href) => {
    expect(parseGitHubPullRequestLink(href)).toBeNull();
  });
});

describe("pull request refs", () => {
  test("validates owner, repo and number", () => {
    expect(isGitHubPullRequestRef({ owner: "acme", repo: "repo.js", number: 1 })).toBe(true);
    expect(isGitHubPullRequestRef({ owner: "..", repo: "repo", number: 1 })).toBe(false);
    expect(isGitHubPullRequestRef({ owner: "acme", repo: ".", number: 1 })).toBe(false);
    expect(isGitHubPullRequestRef({ owner: "acme", repo: "a/b", number: 1 })).toBe(false);
    expect(isGitHubPullRequestRef({ owner: "acme", repo: "repo", number: 0 })).toBe(false);
    expect(isGitHubPullRequestRef({ owner: "acme", repo: "repo", number: 1.5 })).toBe(false);
    expect(isGitHubPullRequestRef({ owner: "acme", repo: "repo", number: "1" })).toBe(false);
    expect(isGitHubPullRequestRef(null)).toBe(false);
  });

  test("builds a case-insensitive key and the canonical URL", () => {
    const ref = { owner: "Acme", repo: "Repo", number: 5 };
    expect(gitHubPullRequestKey(ref)).toBe("acme/repo#5");
    expect(gitHubPullRequestUrl(ref)).toBe("https://github.com/Acme/Repo/pull/5");
  });
});
