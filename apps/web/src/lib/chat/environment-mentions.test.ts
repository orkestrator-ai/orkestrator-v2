import { describe, expect, test } from "bun:test";
import {
  MAX_ENVIRONMENT_MENTION_RESULTS,
  describeEnvironmentMention,
  isEnvironmentMention,
  mentionableEnvironments,
  searchEnvironmentMentions,
  withEnvironmentMentions,
} from "./environment-mentions";
import type { FileCandidate } from "@/types";

function environment(
  id: string,
  name: string,
  overrides: Partial<{
    projectId: string;
    branch: string;
    deletionRequestedAt: string;
    lifecycleOperation: "deleting";
  }> = {},
) {
  return { id, name, projectId: "project-1", branch: `branch-${id}`, ...overrides };
}

describe("mentionableEnvironments", () => {
  const environments = [
    environment("a", "checkout-fix"),
    environment("b", "other-project", { projectId: "project-2" }),
    environment("c", "this-tab"),
    environment("d", "being-deleted", { lifecycleOperation: "deleting" }),
    environment("e", "deletion-requested", { deletionRequestedAt: "2026-12-10T00:00:00Z" }),
    environment("f", "   "),
    environment("g", "docs-refresh", { branch: "" }),
  ];

  test("offers the project's live environments other than the tab's own, in order", () => {
    expect(
      mentionableEnvironments(environments, {
        projectId: "project-1",
        excludeEnvironmentId: "c",
      }),
    ).toEqual([
      { id: "a", name: "checkout-fix", branch: "branch-a" },
      { id: "g", name: "docs-refresh" },
    ]);
  });

  test("offers nothing without a project", () => {
    expect(mentionableEnvironments(environments, { projectId: undefined })).toEqual([]);
  });
});

describe("searchEnvironmentMentions", () => {
  const targets = [
    { id: "1", name: "web-checkout", branch: "feature/payments" },
    { id: "2", name: "checkout-api", branch: "main" },
    { id: "3", name: "docs", branch: "fix/checkout-copy" },
    { id: "4", name: "unrelated", branch: "main" },
  ];

  test("ranks a name prefix, then a name match, then a branch match", () => {
    expect(searchEnvironmentMentions(targets, "Checkout").map((target) => target.id)).toEqual([
      "2",
      "1",
      "3",
    ]);
  });

  test("puts an exact name ahead of more than eight longer prefixes", () => {
    const prefixes = Array.from({ length: 10 }, (_, index) => ({
      id: `env-${index}`,
      name: `api-${index}`,
    }));
    const exact = { id: "exact", name: "API" };
    const results = searchEnvironmentMentions([...prefixes, exact], "api");
    expect(results).toEqual([exact, ...prefixes.slice(0, 7)]);
  });

  test("keeps order for an empty query and honours the limit", () => {
    expect(searchEnvironmentMentions(targets, "").map((target) => target.id)).toEqual([
      "1",
      "2",
      "3",
      "4",
    ]);
    const many = Array.from({ length: 20 }, (_, index) => ({
      id: `${index}`,
      name: `env-${index}`,
    }));
    expect(searchEnvironmentMentions(many, "")).toHaveLength(MAX_ENVIRONMENT_MENTION_RESULTS);
    expect(searchEnvironmentMentions(many, "env", 0)).toEqual([]);
  });
});

describe("withEnvironmentMentions", () => {
  const files: FileCandidate[] = [{ filename: "web.ts", relativePath: "src/web.ts" }];
  const searchFiles = (query: string) =>
    files.filter((file) => file.filename.includes(query.toLowerCase()));

  test("lists matching environments ahead of the files", () => {
    const search = withEnvironmentMentions(searchFiles, [{ id: "env-1", name: "web-app" }]);
    expect(search("web")).toEqual([
      {
        filename: "web-app",
        relativePath: "",
        environment: { id: "env-1", name: "web-app" },
      },
      files[0]!,
    ]);
    expect(search("src")).toEqual([]);
  });

  test("returns the file search itself when there is no environment to offer", () => {
    expect(withEnvironmentMentions(searchFiles, [])).toBe(searchFiles);
  });
});

describe("describeEnvironmentMention", () => {
  test("names the environment, its id and branch for the agent", () => {
    expect(describeEnvironmentMention({ id: "env-1", name: "web-app", branch: "feat/x" })).toBe(
      "@web-app (Orkestrator environment in this project; environment id: env-1; branch: feat/x)",
    );
    expect(describeEnvironmentMention({ id: "env-2", name: "docs" })).toBe(
      "@docs (Orkestrator environment in this project; environment id: env-2)",
    );
  });
});

describe("isEnvironmentMention", () => {
  test("accepts only a well-formed environment", () => {
    expect(isEnvironmentMention({ environment: { id: "env-1", name: "web" } })).toBe(true);
    expect(isEnvironmentMention({})).toBe(false);
    expect(isEnvironmentMention({ environment: { id: "", name: "web" } })).toBe(false);
    expect(
      isEnvironmentMention({ environment: { id: "env-1", name: 3 } as unknown as never }),
    ).toBe(false);
  });
});
