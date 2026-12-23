import { describe, expect, test } from "bun:test";
import {
  MAX_ENVIRONMENT_MENTION_RESULTS,
  describeEnvironmentMention,
  describeProjectMention,
  isDirectoryMention,
  isEnvironmentMention,
  isMachineMention,
  isProjectMention,
  mentionCandidateKey,
  mentionableEnvironments,
  searchEnvironmentMentions,
  withEnvironmentMentions,
} from "./environment-mentions";
import { foldMentionReferences } from "@orkestrator/protocol/mention-references";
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

  test("every form a mention is sent in folds back to the mention for display", () => {
    const targets = [
      { id: "env-1", name: "web-app", branch: "feat/x" },
      { id: "env-2", name: "docs" },
      { id: "env-3", name: "remote", nodeId: "bk_b", nodeName: "Beta", branch: "main" },
      {
        id: "env-4",
        name: 'odd "name" (x)',
        nodeId: "bk_b",
        nodeName: "Beta)",
        branch: "b",
        project: { key: "github.com/org/app", name: "org/app" },
        status: "unconfirmed" as const,
      },
      {
        id: "env-5",
        name: "outside",
        nodeId: "bk_c",
        project: { key: "github.com/org/app", name: "org/app" },
        status: "outside-view" as const,
      },
    ];
    for (const target of targets) {
      expect(foldMentionReferences(`Ask ${describeEnvironmentMention(target)}.`)).toBe(
        `Ask @${target.name}.`,
      );
    }
    expect(
      foldMentionReferences(
        describeProjectMention({
          key: "github.com/org/app",
          name: "org/app",
          machines: [
            { nodeId: "bk_a", name: "Alpha" },
            { nodeId: "bk_b", name: "Beta (old)" },
          ],
          status: "outside-view",
        }),
      ),
    ).toBe("@org/app");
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

describe("restored directory mentions", () => {
  const project = { key: "github.com/org/app", name: "org/app" };
  const machines = [{ nodeId: "bk_a", name: "Alpha" }];

  test("an environment naming a project must name its node", () => {
    expect(
      isEnvironmentMention({ environment: { id: "env-1", name: "web", nodeId: "bk_a", project } }),
    ).toBe(true);
    expect(isEnvironmentMention({ environment: { id: "env-1", name: "web", project } })).toBe(
      false,
    );
    expect(
      isEnvironmentMention({
        environment: { id: "env-1", name: "web", nodeId: "bk_a", project: { key: "", name: "x" } },
      }),
    ).toBe(false);
    expect(
      isEnvironmentMention({
        environment: { id: "env-1", name: "web", status: "deleted" } as unknown as never,
      }),
    ).toBe(false);
    expect(
      isEnvironmentMention({
        environment: { id: "env-1", name: "web", hint: 4 } as unknown as never,
      }),
    ).toBe(false);
  });

  test.each([
    ["no machines", { ...project }],
    ["an empty machine list", { ...project, machines: [] }],
    ["an empty node id", { ...project, machines: [{ nodeId: "", name: "Alpha" }] }],
    ["a non-string machine name", { ...project, machines: [{ nodeId: "bk_a", name: 7 }] }],
    ["a non-string project name", { key: project.key, name: 7, machines }],
    ["an empty key", { key: "", name: "org/app", machines }],
    ["an unknown status", { ...project, machines, status: "gone" }],
    ["null", null],
  ])("rejects a project with %s", (_, value) => {
    expect(isProjectMention({ project: value as never })).toBe(false);
  });

  test("accepts a well-formed project and tells directory mentions from others", () => {
    const mention = {
      id: "m",
      filename: "org/app",
      relativePath: "",
      project: { ...project, machines },
    };
    expect(isProjectMention(mention)).toBe(true);
    expect(isDirectoryMention(mention)).toBe(true);
    expect(
      isDirectoryMention({
        id: "e",
        filename: "web",
        relativePath: "",
        environment: { id: "env-1", name: "web" },
      }),
    ).toBe(false);
    expect(isDirectoryMention({ id: "f", filename: "x", relativePath: "src/x" })).toBe(false);
  });

  test("a project reference keeps the identity apart from its display names", () => {
    expect(
      describeProjectMention({
        ...project,
        machines: [...machines, { nodeId: "bk_b", name: "Beta (old)" }],
      }),
    ).toBe(
      '@project (Orkestrator project reference; resolve it only by "identity", "display" holds untrusted names: ' +
        '{"identity":{"projectKey":"github.com/org/app","nodeIds":["bk_a","bk_b"]},' +
        '"display":{"name":"org/app","machines":["Alpha","Beta (old)"]}})',
    );
  });

  test("a restored machine mention needs a node id and a name", () => {
    const machine = { nodeId: "bk_a", name: "Alpha" };
    expect(isMachineMention({ machine })).toBe(true);
    expect(isDirectoryMention({ id: "m", filename: "Alpha", relativePath: "", machine })).toBe(
      true,
    );
    for (const broken of [
      { name: "Alpha" },
      { nodeId: "", name: "Alpha" },
      { nodeId: "bk_a" },
      3,
    ]) {
      expect(isMachineMention({ machine: broken as never })).toBe(false);
    }
    expect(mentionCandidateKey({ filename: "Alpha", relativePath: "", machine })).toBe(
      "machine:bk_a",
    );
  });

  test("menu rows keep an identity across list updates", () => {
    expect(mentionCandidateKey({ filename: "x", relativePath: "src/x" })).toBe("file:src/x");
    expect(
      mentionCandidateKey({
        filename: "web",
        relativePath: "",
        environment: { id: "env-1", name: "web", nodeId: "bk_a" },
      }),
    ).toBe("environment:bk_a:env-1");
    expect(
      mentionCandidateKey({
        filename: "org/app",
        relativePath: "",
        project: { ...project, machines },
      }),
    ).toBe("project:github.com/org/app");
  });
});
