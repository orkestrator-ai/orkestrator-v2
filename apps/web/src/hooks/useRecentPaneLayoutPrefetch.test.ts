import { describe, expect, test } from "bun:test";
import { environmentKey, type BackendId } from "@orkestrator/protocol/federation";
import type { Environment } from "@/types";
import {
  IDLE_PANE_LAYOUT_PREFETCH_COUNT,
  recentPaneLayoutPrefetchCandidates,
} from "./useRecentPaneLayoutPrefetch";

function local(
  id: string,
  lastActivityAt: string,
  worktreePath: string | null = "/w",
): Environment {
  return {
    id,
    projectId: "project",
    name: id,
    branch: id,
    containerId: null,
    status: "running",
    createdAt: "2026-12-01T00:00:00.000Z",
    lastActivityAt,
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    worktreePath: worktreePath ?? undefined,
  } as Environment;
}

function container(
  id: string,
  status: Environment["status"],
  containerId: string | null,
): Environment {
  return {
    ...local(id, "2026-12-07T00:00:00.000Z"),
    environmentType: "containerized",
    worktreePath: undefined,
    containerId,
    status,
  } as Environment;
}

const key = (environmentId: string, backendId = "local") =>
  environmentKey({ backendId: backendId as BackendId, environmentId });

describe("recentPaneLayoutPrefetchCandidates", () => {
  test("takes this node's recents first, then the most recently active", () => {
    const environments = [
      local("old", "2026-12-01T00:00:00.000Z"),
      local("busy", "2026-12-07T00:00:00.000Z"),
      local("recent", "2026-11-01T00:00:00.000Z"),
      local("quiet", "2026-12-02T00:00:00.000Z"),
    ];
    expect(
      recentPaneLayoutPrefetchCandidates(
        environments,
        [key("recent"), key("busy", "other-node"), key("recent")],
        "local",
        null,
      ),
    ).toEqual(["recent", "busy", "quiet"]);
  });

  test("skips the selected environment and any whose panes would not hydrate", () => {
    const environments = [
      local("selected", "2026-12-07T00:00:00.000Z"),
      local("no-worktree", "2026-12-07T00:00:00.000Z", null),
      container("stopped", "stopped", "c1"),
      container("no-container", "running", null),
      container("running", "running", "c2"),
      local("ok", "2026-12-01T00:00:00.000Z"),
    ];
    expect(
      recentPaneLayoutPrefetchCandidates(
        environments,
        [key("selected"), key("stopped")],
        "local",
        "selected",
      ),
    ).toEqual(["running", "ok"]);
  });

  test("is bounded", () => {
    const environments = Array.from({ length: 10 }, (_, index) =>
      local(`env-${index}`, `2026-12-0${(index % 9) + 1}T00:00:00.000Z`),
    );
    expect(recentPaneLayoutPrefetchCandidates(environments, [], "local", null)).toHaveLength(
      IDLE_PANE_LAYOUT_PREFETCH_COUNT,
    );
    expect(recentPaneLayoutPrefetchCandidates(environments, [], "local", null, 0)).toEqual([]);
  });
});
