import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as shell from "../shell.js";
import { detectEnvironmentPullRequest, PR_DETECTION_TIMEOUT_MS } from "../commands/pr-monitor.js";
import { withContainerRuntimeCredential } from "../containers/scripts.js";
import { BackendRuntime } from "../backend-runtime.js";
import { runStoredEnvironmentMerge } from "../commands/review.js";
import { createEnvironment } from "../storage/service.js";
import type { CommandContext } from "../commands/context.js";
import {
  PrViewerPermissionCache,
  PR_VIEWER_PERMISSION_TIMEOUT_MS,
} from "./pr-viewer-permission.js";

const PR = "https://github.com/acme/repo/pull/9";
const target = {
  environmentId: "e1",
  kind: "container" as const,
  containerId: "container-1",
  branch: "feature",
  ready: true,
  prUrl: PR,
  prState: "open" as const,
  hasMergeConflicts: false,
};
const result = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });
afterEach(() => mock.restore());

test("container detection wraps and quotes permission commands with their own timeout and cache scope", async () => {
  const command = spyOn(shell, "runCommand").mockImplementation(async (_name, args) => {
    const script = args!.at(-1)!;
    return result(
      script.includes(".permissions")
        ? '{"push":false}'
        : JSON.stringify({
            url: PR,
            state: "OPEN",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
          }),
    );
  });
  const cache = new PrViewerPermissionCache();
  // A host answer must never satisfy the container's lookup.
  await cache.resolve(
    "local-gh",
    { host: "github.com", owner: "acme", repo: "repo" },
    async () => true,
  );
  expect(await detectEnvironmentPullRequest(target, { viewerPermissions: cache })).toMatchObject({
    viewerCanMerge: false,
  });
  expect(command.mock.calls[0]).toEqual([
    "docker",
    [
      "exec",
      "container-1",
      "bash",
      "-lc",
      withContainerRuntimeCredential(
        `gh pr view '${PR}' --json url,title,state,headRefOid,mergeable,baseRefOid,mergeStateStatus,isDraft,updatedAt,autoMergeRequest,baseRefName`,
      ),
    ],
    expect.objectContaining({ timeoutMs: PR_DETECTION_TIMEOUT_MS }),
  ]);
  expect(command.mock.calls[1]).toEqual([
    "docker",
    [
      "exec",
      "container-1",
      "bash",
      "-lc",
      withContainerRuntimeCredential(
        "'gh' 'api' '--hostname' 'github.com' 'repos/acme/repo' '--jq' '.permissions'",
      ),
    ],
    expect.objectContaining({ timeoutMs: PR_VIEWER_PERMISSION_TIMEOUT_MS }),
  ]);
  expect(await detectEnvironmentPullRequest(target, { viewerPermissions: cache })).toMatchObject({
    viewerCanMerge: false,
  });
  expect(command).toHaveBeenCalledTimes(3);
});

test("container permission timeouts remain unknown without hiding PR metadata", async () => {
  spyOn(shell, "runCommand").mockImplementation(async (_name, args, options) => {
    if (args!.at(-1)!.includes(".permissions")) {
      expect(options?.timeoutMs).toBe(PR_VIEWER_PERMISSION_TIMEOUT_MS);
      throw new shell.CommandFailedError("timed out", { timedOut: true });
    }
    return result(JSON.stringify({ url: PR, state: "OPEN", mergeable: "MERGEABLE" }));
  });
  expect(
    await detectEnvironmentPullRequest(target, {
      viewerPermissions: new PrViewerPermissionCache(),
    }),
  ).toMatchObject({ state: "open", viewerCanMerge: null });
});

test("a container that cannot list its branch's pull requests is answered by the host", async () => {
  const listing = JSON.stringify([
    { url: PR, state: "OPEN", mergeable: "MERGEABLE", isCrossRepository: false },
  ]);
  let refusal = "To get started with GitHub CLI, please run:  gh auth login";
  const host: string[][] = [];
  spyOn(shell, "runCommand").mockImplementation(async (name, args) => {
    if (name === "docker") {
      if (args!.at(-1)!.includes("branch --show-current")) return result("feature\n");
      throw new Error(refusal);
    }
    if (args![1] === "list") host.push(args!);
    return result(listing);
  });
  const storage = {
    getEnvironment: async () => ({ id: "e1", projectId: "p1" }),
    getProject: async () => ({ gitUrl: "git@github.com:acme/repo.git" }),
    loadConfig: async () => ({
      global: { useHostGitHubCredentials: false, githubToken: "fixture-only" },
    }),
  } as unknown as CommandContext["storage"];
  const unknown = { ...target, prUrl: null, prState: null, hasMergeConflicts: null };
  expect(await detectEnvironmentPullRequest(unknown, { storage })).toMatchObject({
    url: PR,
    state: "open",
  });
  expect(host).toHaveLength(1);
  expect(host[0]).toEqual(
    expect.arrayContaining(["--head", "feature", "--repo", "github.com/acme/repo"]),
  );
  // A rate limit is waited out, not passed on to the host's own budget.
  refusal = "API rate limit exceeded";
  await expect(detectEnvironmentPullRequest(unknown, { storage })).rejects.toThrow("rate limit");
  expect(host).toHaveLength(1);
});

for (const [message, invalidated] of [
  ["GraphQL: user does not have the correct permissions to execute MergePullRequest", true],
  ["Pull Request is not mergeable (HTTP 405)", false],
  ["Head branch was modified (HTTP 409)", false],
] as const) {
  test(`container merge cache invalidation: ${message}`, async () => {
    const runtime = new BackendRuntime({ emit: () => undefined });
    const environment = {
      ...createEnvironment("p1", { name: "feature" }),
      environmentType: "containerized" as const,
      containerId: "container-1",
      prUrl: PR,
      prState: "open" as const,
    };
    const context = {
      runtime,
      storage: { updateEnvironment: async () => environment },
    } as unknown as CommandContext;
    const repo = { host: "github.com", owner: "acme", repo: "repo" };
    const cache = runtime.prMonitor.viewerPermissions;
    spyOn(shell, "runCommand").mockImplementation(async (_name, args) => {
      const script = args!.at(-1)!;
      if (script.includes("'merge'")) throw new Error(message);
      return result(script.includes(".isDraft") ? "false" : PR);
    });
    try {
      await cache.resolve("container:container-1", repo, async () => true);
      await cache.resolve("local-gh", repo, async () => true);
      await expect(
        runStoredEnvironmentMerge(environment, "squash", false, context, async () => undefined),
      ).rejects.toThrow(message);
      let calls = 0;
      expect(
        await cache.resolve("container:container-1", repo, async () => {
          calls += 1;
          return false;
        }),
      ).toBe(!invalidated);
      expect(calls).toBe(invalidated ? 1 : 0);
      expect(await cache.resolve("local-gh", repo, async () => false)).toBe(true);
    } finally {
      runtime.shutdown();
    }
  });
}

for (const autoMergeRequest of [null, { enabledAt: "2026-11-03T00:00:00Z" }]) {
  test(`container activity parsing with auto-merge ${autoMergeRequest ? "enabled" : "disabled"}`, async () => {
    spyOn(shell, "runCommand").mockResolvedValue(
      result(
        JSON.stringify({
          url: PR,
          state: "OPEN",
          mergeable: "MERGEABLE",
          updatedAt: "2026-11-03T01:00:00Z",
          autoMergeRequest,
        }),
      ),
    );
    expect(await detectEnvironmentPullRequest(target)).toMatchObject({
      updatedAt: "2026-11-03T01:00:00Z",
      autoMergeRequested: autoMergeRequest !== null,
    });
  });
}
