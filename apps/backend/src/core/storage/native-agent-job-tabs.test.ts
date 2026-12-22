import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import {
  mergePersistedPaneLayouts,
  type PaneLayoutMergeInput,
} from "@orkestrator/protocol/pane-layout-merge";
import { StorageService } from "./service.js";

describe("StorageService control job tabs", () => {
  test("keeps a job's completion action on its tab across a later session bind", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "ork-control-job-marker-"));
    const storage = new StorageService(dataDir);
    await storage.init();
    await storage.addEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "Environment",
      branch: "main",
      containerId: null,
      status: "running",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
      worktreePath: dataDir,
    });

    try {
      await storage.ensureNativeAgentJobTab({
        environmentId: "env-1",
        tabId: "agent-job-resolve",
        agent: "codex",
        completionAction: "refresh-pr-after-agent-completion",
      });
      const bound = await storage.ensureNativeAgentJobTab({
        environmentId: "env-1",
        tabId: "agent-job-resolve",
        agent: "codex",
        providerSessionId: "provider-session-1",
      });

      expect(bound.root).toMatchObject({
        tabs: [
          {
            id: "agent-job-resolve",
            jobCompletionAction: "refresh-pr-after-agent-completion",
            nativeAgentData: { sessionId: "provider-session-1" },
          },
        ],
      });
      const base = structuredClone(bound) as unknown as PaneLayoutMergeInput;
      if (base.root.kind !== "leaf") throw new Error("expected one pane");
      const tab = { ...base.root.tabs[0]!, displayTitle: "Renamed resolution" };
      const desired: PaneLayoutMergeInput = {
        ...base,
        activePaneId: "right",
        root: {
          kind: "split",
          id: "split",
          direction: "horizontal",
          sizes: [50, 50],
          children: [
            { kind: "leaf", id: base.root.id, tabs: [], activeTabId: null },
            { kind: "leaf", id: "right", tabs: [tab], activeTabId: tab.id },
          ],
        },
      };
      const merged = mergePersistedPaneLayouts(base, desired, base);
      expect(merged.root).toMatchObject({
        children: [
          { tabs: [] },
          {
            tabs: [
              {
                displayTitle: "Renamed resolution",
                jobCompletionAction: "refresh-pr-after-agent-completion",
              },
            ],
          },
        ],
      });
      // Older renderers omit the backend field when they save their tab shape.
      delete (tab as Record<string, unknown>).jobCompletionAction;
      const moved = await storage.applyPaneLayoutIntent("env-1", base, desired);
      expect(moved.root).toMatchObject({
        children: [
          { tabs: [] },
          {
            tabs: [
              {
                id: tab.id,
                displayTitle: "Renamed resolution",
                jobCompletionAction: "refresh-pr-after-agent-completion",
              },
            ],
          },
        ],
      });
      const saved = await storage.savePaneLayout("env-1", desired, moved.revision);
      expect(saved.root).toEqual(moved.root);
      const restarted = new StorageService(dataDir);
      await restarted.init();
      expect((await restarted.getPaneLayout("env-1"))?.root).toEqual(saved.root);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("a review tab keeps the mode it started with across a retry and an older renderer's save", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "ork-control-review-mode-"));
    const storage = new StorageService(dataDir);
    await storage.init();
    await storage.addEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "Environment",
      branch: "main",
      containerId: null,
      status: "running",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
      worktreePath: dataDir,
    });
    try {
      const job = {
        environmentId: "env-1",
        tabId: "agent-job-review",
        agent: "codex",
        reviewTab: true,
      } as const;
      await storage.ensureNativeAgentJobTab({ ...job, reviewTestCoverage: "strict" });
      const retried = await storage.ensureNativeAgentJobTab({
        ...job,
        reviewTestCoverage: "lenient",
      });
      const strictTab = { tabs: [{ id: job.tabId, reviewTestCoverage: "strict" }] };
      expect(retried.root).toMatchObject(strictTab);

      const desired = structuredClone(retried) as unknown as PaneLayoutMergeInput;
      if (desired.root.kind !== "leaf") throw new Error("expected one pane");
      delete (desired.root.tabs[0] as unknown as Record<string, unknown>).reviewTestCoverage;
      const saved = await storage.savePaneLayout("env-1", desired, retried.revision);
      expect(saved.root).toMatchObject(strictTab);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("retries converge on one durable tab and bind the provider session", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "ork-control-job-tab-"));
    const storage = new StorageService(dataDir);
    await storage.init();
    await storage.addEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "Environment",
      branch: "main",
      containerId: null,
      status: "running",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
      worktreePath: dataDir,
    });

    try {
      const first = await storage.ensureNativeAgentJobTab({
        environmentId: "env-1",
        tabId: "agent-job-stable",
        agent: "codex",
        title: "Independent job",
        isReviewTab: true,
      });
      const second = await storage.ensureNativeAgentJobTab({
        environmentId: "env-1",
        tabId: "agent-job-stable",
        agent: "codex",
        providerSessionId: "provider-session-1",
        title: "Independent job",
      });

      expect(second.revision).toBe(first.revision + 1);
      expect(second.root).toMatchObject({
        kind: "leaf",
        tabs: [
          {
            id: "agent-job-stable",
            type: "agent-native",
            displayTitle: "Independent job",
            isReviewTab: true,
            nativeAgentData: {
              platform: "codex",
              environmentId: "env-1",
              isLocal: true,
              sessionId: "provider-session-1",
            },
          },
        ],
      });
      const root = JSON.parse(JSON.stringify(second.root)) as {
        tabs: Array<{ id: string }>;
      };
      expect(root.tabs.filter(({ id }) => id === "agent-job-stable")).toHaveLength(1);

      await storage.savePaneLayout(
        "env-1",
        {
          version: PANE_LAYOUT_VERSION,
          containerId: null,
          activePaneId: "pane-right",
          root: {
            kind: "split",
            id: "split",
            direction: "horizontal",
            sizes: [50, 50],
            children: [
              {
                kind: "leaf",
                id: "pane-left",
                tabs: [
                  {
                    id: "agent-job-stable",
                    type: "agent-native",
                    isReviewTab: true,
                    nativeAgentData: {
                      platform: "codex",
                      environmentId: "env-1",
                      isLocal: true,
                      sessionId: "provider-session-1",
                    },
                  },
                ],
                activeTabId: "agent-job-stable",
              },
              {
                kind: "leaf",
                id: "pane-right",
                tabs: [{ id: "terminal-active", type: "terminal" }],
                activeTabId: "terminal-active",
              },
            ],
          },
        },
        second.revision,
      );

      const retried = await storage.ensureNativeAgentJobTab({
        environmentId: "env-1",
        tabId: "agent-job-stable",
        agent: "codex",
        providerSessionId: "provider-session-1",
        activate: true,
      });
      expect(retried).toMatchObject({
        activePaneId: "pane-right",
        root: {
          kind: "split",
          children: [
            { kind: "leaf", activeTabId: "agent-job-stable" },
            { kind: "leaf", activeTabId: "terminal-active" },
          ],
        },
      });

      const activated = await storage.ensureNativeAgentJobTab({
        environmentId: "env-1",
        tabId: "agent-job-active",
        agent: "claude",
        title: "Active job",
        activate: true,
      });
      expect(activated).toMatchObject({
        activePaneId: "pane-right",
        root: {
          kind: "split",
          children: [
            { kind: "leaf", activeTabId: "agent-job-stable" },
            { kind: "leaf", activeTabId: "agent-job-active" },
          ],
        },
      });

      const background = await storage.ensureNativeAgentJobTab({
        environmentId: "env-1",
        tabId: "agent-job-background",
        agent: "codex",
      });
      expect(background).toMatchObject({
        activePaneId: "pane-right",
        root: {
          kind: "split",
          children: [
            { kind: "leaf", activeTabId: "agent-job-stable" },
            { kind: "leaf", activeTabId: "agent-job-active" },
          ],
        },
      });

      await storage.ensureNativeAgentJobTab({
        environmentId: "env-1",
        tabId: "multi-review-fix:multi-1:launch-1",
        agent: "claude",
        isReviewTab: true,
      });
      await storage.ensureNativeAgentJobTab({
        environmentId: "env-1",
        tabId: "multi-review-review:multi-1:review-session",
        agent: "claude",
        isReviewTab: true,
      });
      await storage.ensureNativeAgentJobTab({
        environmentId: "env-1",
        tabId: "multi-review-review:multi-10:other-session",
        agent: "claude",
        isReviewTab: true,
      });
      expect(await storage.removeMultiReviewTabs("env-1", "multi-1")).toEqual([
        "multi-review-fix:multi-1:launch-1",
        "multi-review-review:multi-1:review-session",
      ]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
