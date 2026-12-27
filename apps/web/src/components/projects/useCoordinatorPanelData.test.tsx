// The panel loads this contract with its first call, which takes longer than
// `settle` waits. Loaded here, every test starts from the same place.
import "@orkestrator/protocol/contract/domains/coordinator";
import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { forgetRememberedCoordinators } from "@/test/coordinator-snapshots";
import { appCommandStore } from "@/test/app-command-store";
import { coordinatorSnapshotStore } from "@/stores/coordinatorSnapshotStore";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import type { CoordinatorSnapshot, ProjectGitStatus } from "@orkestrator/protocol/coordinator";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { READ_RETRY_MAX_MS, resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import {
  dispatchResourceChange,
  requestViewSafetyChecks,
  resetResourceSync,
} from "@/lib/resource-sync";
import {
  flushMicrotasks,
  installFakeReadCoordinator,
  type FakeReadEnvironment,
} from "@/lib/testing/read-coordinator";
import {
  COORDINATOR_FOCUS_PROBE_MIN_INTERVAL_MS,
  GIT_STATUS_PROBE_INTERVAL_MS,
  COORDINATOR_VIEW_POLL_INTERVAL_MS,
  useCoordinatorPanelData,
  type CoordinatorPanelData,
} from "./useCoordinatorPanelData";

const nativeInvokeMock = nativeInvoke as ReturnType<typeof mock>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function git(projectId: string, revision: number, branch = "main"): ProjectGitStatus {
  return { projectId, revision, branch, operationState: "idle" } as unknown as ProjectGitStatus;
}

function coordinator(
  projectId: string,
  title: string,
  repositoryStatus?: ProjectGitStatus,
): CoordinatorSnapshot {
  return {
    workspace: {
      id: `coordinator-${projectId}`,
      projectId,
      conversations: [{ id: "c1", title }],
      ...(repositoryStatus ? { repositoryStatus } : {}),
    },
    projectPath: `/work/${projectId}`,
    providerAvailability: {},
    controlMcp: { enabled: true, running: true, error: null },
    workflows: [],
  } as unknown as CoordinatorSnapshot;
}

/** Stand-in backend: one body per project, stamped by body identity. */
class FakeBackend {
  bodies = new Map<string, CoordinatorSnapshot>();
  statuses = new Map<string, ProjectGitStatus>();
  revisions = new Map<string, { body: CoordinatorSnapshot; revision: number }>();
  nextRevision = 0;
  calls: Array<{ command: string; projectId: string; known?: number }> = [];
  ensureGate: Map<string, Promise<void>> = new Map();
  viewGate: Promise<void> | null = null;

  count(command: string, projectId?: string): number {
    return this.calls.filter(
      (call) => call.command === command && (!projectId || call.projectId === projectId),
    ).length;
  }

  async invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
    const projectId = String(args.projectId ?? "");
    this.calls.push({
      command,
      projectId,
      ...(typeof args.knownRevision === "number" ? { known: args.knownRevision } : {}),
    });
    switch (command) {
      case "ensure_project_coordinator": {
        // Captured when the request is served, like the real command.
        const body = this.bodies.get(projectId);
        await this.ensureGate.get(projectId);
        return body;
      }
      case "get_project_coordinator":
        return this.bodies.get(projectId) ?? null;
      case "get_project_coordinator_view": {
        const gate = this.viewGate;
        const body = this.bodies.get(projectId)!;
        await gate;
        let tracked = this.revisions.get(projectId);
        if (!tracked || tracked.body !== body) {
          tracked = { body, revision: (this.nextRevision += 1) };
          this.revisions.set(projectId, tracked);
        }
        if (args.knownGeneration === "gen" && args.knownRevision === tracked.revision) {
          return { status: "unchanged", generation: "gen", revision: tracked.revision };
        }
        return {
          status: "snapshot",
          generation: "gen",
          revision: tracked.revision,
          snapshot: body,
        };
      }
      case "get_project_git_status":
      case "fetch_project_git":
        return this.statuses.get(projectId);
      default:
        return undefined;
    }
  }
}

let reads: FakeReadEnvironment;
let fake: FakeBackend;
let latest: CoordinatorPanelData;
let renders = 0;

function Harness({ projectId }: { projectId: string }) {
  const data = useCoordinatorPanelData(projectId);
  // Recorded per commit: every render of this harness commits.
  useLayoutEffect(() => {
    latest = data;
    renders += 1;
  });
  return null;
}

async function settle(ms = 0) {
  await act(async () => {
    await flushMicrotasks();
    await reads.clock.advance(ms);
  });
}

/** Resource changes are delivered after resource-sync's real 50 ms coalescing. */
async function announce(projectId: string) {
  dispatchResourceChange({
    resource: "coordinator",
    id: projectId,
    projectId,
    revision: Date.now(),
  } as never);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  await settle();
}

beforeEach(() => {
  reads = installFakeReadCoordinator();
  fake = new FakeBackend();
  renders = 0;
  for (const id of ["p1", "p2"]) {
    fake.bodies.set(id, coordinator(id, `${id} first`));
    fake.statuses.set(id, git(id, 1));
  }
  nativeInvokeMock.mockReset();
  nativeInvokeMock.mockImplementation((command: string, args: Record<string, unknown> = {}) =>
    fake.invoke(command, args),
  );
});

afterEach(() => {
  cleanup();
  resetReadCoordinatorForTests();
  resetResourceSync();
});

beforeEach(forgetRememberedCoordinators);

describe("useCoordinatorPanelData", () => {
  test("Orkestrator rehydrates across project switches without probing home as a Git checkout", async () => {
    const id = ORKESTRATOR_WORKSPACE_ID;
    fake.bodies.set(id, coordinator(id, "Orkestrator"));
    const { rerender } = render(<Harness projectId={id} />);
    await settle();
    expect(latest.snapshot?.workspace.projectId).toBe(id);
    rerender(<Harness projectId="p1" />);
    await settle();
    expect(latest.snapshot?.workspace.projectId).toBe("p1");
    rerender(<Harness projectId={id} />);
    await settle();
    await settle(GIT_STATUS_PROBE_INTERVAL_MS);
    expect(latest.snapshot?.workspace.projectId).toBe(id);
    expect(fake.count("get_project_git_status", "p1")).toBeGreaterThan(0);
    expect(fake.count("get_project_git_status", id)).toBe(0);
    expect(fake.count("fetch_project_git", id)).toBe(0);
  });

  describe("freshness", () => {
    /** Fails the named background read, then lets each read and retry run. */
    async function failReads(command: string, rounds: number) {
      nativeInvokeMock.mockImplementation((name: string, args: Record<string, unknown> = {}) => {
        if (name === command) return Promise.reject(new Error("read failed"));
        return fake.invoke(name, args);
      });
      for (let round = 0; round < rounds; round += 1) {
        if (command === "get_project_coordinator_view") await announce("p1");
        else await settle(GIT_STATUS_PROBE_INTERVAL_MS);
        await settle(READ_RETRY_MAX_MS);
      }
    }

    function recoverReads() {
      nativeInvokeMock.mockImplementation((name: string, args: Record<string, unknown> = {}) =>
        fake.invoke(name, args),
      );
    }

    test("says nothing in normal use or for one failure the retry can settle", async () => {
      render(<Harness projectId="p1" />);
      await settle();
      await waitFor(() => expect(latest.snapshot).not.toBeNull());
      expect(latest.freshness).toBeNull();

      nativeInvokeMock.mockImplementation((name: string, args: Record<string, unknown> = {}) => {
        if (name === "get_project_coordinator_view") {
          nativeInvokeMock.mockImplementation((next: string, nextArgs = {}) =>
            fake.invoke(next, nextArgs as Record<string, unknown>),
          );
          return Promise.reject(new Error("read failed"));
        }
        return fake.invoke(name, args);
      });
      await announce("p1");
      expect(latest.freshness).toBeNull();
      await settle(READ_RETRY_MAX_MS);
      expect(latest.freshness).toBeNull();
    });

    test("a failing coordinator read is stale in view-freshness words, keeps the last state, and clears", async () => {
      render(<Harness projectId="p1" />);
      await settle();
      await waitFor(() => expect(latest.snapshot).not.toBeNull());
      const held = latest.snapshot;

      await failReads("get_project_coordinator_view", 2);
      expect(latest.freshness?.kind).toMatch(/stale|degraded/);
      expect(latest.freshness?.label).toMatch(/out of date/i);
      expect(latest.freshness?.detail).toContain("the Coordinator");
      expect(latest.snapshot).toBe(held);

      recoverReads();
      await settle(READ_RETRY_MAX_MS);
      await announce("p1");
      await waitFor(() => expect(latest.freshness).toBeNull());
    });

    test("a failing repository read is named as the repository status", async () => {
      render(<Harness projectId="p1" />);
      await settle();
      await waitFor(() => expect(latest.snapshot).not.toBeNull());
      await failReads("get_project_git_status", 2);
      expect(latest.freshness?.detail).toContain("the repository status");
      recoverReads();
      await settle(READ_RETRY_MAX_MS + GIT_STATUS_PROBE_INTERVAL_MS);
      await waitFor(() => expect(latest.freshness).toBeNull());
    });

    test.each(["get_project_coordinator_view", "get_project_git_status"])(
      "both failed reads are named together when %s has more failures",
      async (first) => {
        render(<Harness projectId="p1" />);
        await settle();
        await waitFor(() => expect(latest.snapshot).not.toBeNull());
        await failReads(first, 2);
        nativeInvokeMock.mockImplementation((name: string, args: Record<string, unknown> = {}) => {
          if (name === "get_project_coordinator_view" || name === "get_project_git_status") {
            return Promise.reject(new Error("read failed"));
          }
          return fake.invoke(name, args);
        });
        await announce("p1");
        await settle(GIT_STATUS_PROBE_INTERVAL_MS);
        await settle(READ_RETRY_MAX_MS);
        expect(latest.freshness?.detail).toContain("the Coordinator and repository status");
        recoverReads();
        await settle(READ_RETRY_MAX_MS + GIT_STATUS_PROBE_INTERVAL_MS);
        await announce("p1");
        await waitFor(() => expect(latest.freshness).toBeNull());
      },
    );

    test("another project starts with no notice", async () => {
      const { rerender } = render(<Harness projectId="p1" />);
      await settle();
      await waitFor(() => expect(latest.snapshot).not.toBeNull());
      await failReads("get_project_coordinator_view", 2);
      expect(latest.freshness).not.toBeNull();
      recoverReads();
      rerender(<Harness projectId="p2" />);
      await settle();
      expect(latest.freshness).toBeNull();
    });
  });

  test("a change announced while hydrating is read once the view is live", async () => {
    const gate = deferred<void>();
    fake.ensureGate.set(
      "p1",
      gate.promise.then(() => undefined),
    );
    render(<Harness projectId="p1" />);
    fake.bodies.set("p1", coordinator("p1", "changed during ensure"));
    await announce("p1");
    expect(fake.count("get_project_coordinator_view")).toBe(0);
    gate.resolve();
    await settle();
    await waitFor(() => expect(fake.count("get_project_coordinator_view")).toBe(1));
    await settle();
    expect(latest.snapshot?.workspace.conversations[0]?.title).toBe("changed during ensure");
  });

  test("another client's change arrives by event; an unchanged answer costs no render", async () => {
    render(<Harness projectId="p1" />);
    await settle();
    await waitFor(() => expect(latest.snapshot).not.toBeNull());
    expect(fake.count("get_project_coordinator_view")).toBe(0);

    fake.bodies.set("p1", coordinator("p1", "from another client"));
    await announce("p1");
    expect(fake.count("get_project_coordinator_view")).toBe(1);
    expect(latest.snapshot?.workspace.conversations[0]?.title).toBe("from another client");

    // An event for another project is ignored; a duplicate hint is unchanged.
    await announce("p2");
    expect(fake.count("get_project_coordinator_view")).toBe(1);
    const held = latest.snapshot;
    const rendersBefore = renders;
    await announce("p1");
    expect(fake.count("get_project_coordinator_view")).toBe(2);
    expect(fake.calls.at(-1)?.known).toBeDefined();
    expect(latest.snapshot).toBe(held);
    expect(renders).toBe(rendersBefore);
  });

  test("a missed final event is recovered by the resource-sync safety check", async () => {
    render(<Harness projectId="p1" />);
    await settle();
    await waitFor(() => expect(latest.snapshot).not.toBeNull());
    // The change happened, but its event was lost.
    fake.bodies.set("p1", coordinator("p1", "missed"));
    act(() => requestViewSafetyChecks("interval"));
    await settle();
    expect(fake.count("get_project_coordinator_view")).toBe(1);
    expect(latest.snapshot?.workspace.conversations[0]?.title).toBe("missed");
    // The periodic conditional read also covers live fields without events.
    await settle(60_000);
    expect(fake.count("get_project_coordinator_view")).toBe(2);
  });

  test("a live control MCP change is observed on the one-minute read", async () => {
    render(<Harness projectId="p1" />);
    await settle();
    await waitFor(() => expect(latest.snapshot).not.toBeNull());
    const changed = coordinator("p1", "p1 first");
    changed.controlMcp = { enabled: true, running: false, error: "stopped" };
    fake.bodies.set("p1", changed);
    await settle(60_000);
    expect(fake.count("get_project_coordinator_view")).toBe(1);
    expect(latest.snapshot?.controlMcp.error).toBe("stopped");
  });

  test("switching projects while the old project's reads are in flight never applies them", async () => {
    const gate = deferred<void>();
    fake.ensureGate.set("p1", gate.promise);
    const view = render(<Harness projectId="p1" />);
    view.rerender(<Harness projectId="p2" />);
    await settle();
    await waitFor(() => expect(latest.snapshot?.workspace.projectId).toBe("p2"));
    gate.resolve();
    await settle();
    expect(latest.snapshot?.workspace.projectId).toBe("p2");
    expect(latest.git?.projectId).toBe("p2");

    // A view read for p2 still in flight when switching back to p1 is dropped.
    const viewGate = deferred<void>();
    fake.viewGate = viewGate.promise;
    fake.bodies.set("p2", coordinator("p2", "late"));
    await announce("p2");
    fake.ensureGate.delete("p1");
    view.rerender(<Harness projectId="p1" />);
    await settle();
    await waitFor(() => expect(latest.snapshot?.workspace.projectId).toBe("p1"));
    fake.viewGate = null;
    viewGate.resolve();
    await settle();
    expect(latest.snapshot?.workspace.projectId).toBe("p1");
  });

  test("focus and visibility probe once, and not again within the guard window", async () => {
    let now = 1_000_000;
    const nowSpy = spyOn(Date, "now").mockImplementation(() => now);
    try {
      render(<Harness projectId="p1" />);
      await settle();
      await waitFor(() => expect(latest.git).not.toBeNull());
      const gitReads = fake.count("get_project_git_status");
      now += COORDINATOR_FOCUS_PROBE_MIN_INTERVAL_MS + 1;
      act(() => {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
      });
      await settle(1_000);
      expect(fake.count("get_project_git_status")).toBe(gitReads + 1);
      expect(fake.count("get_project_coordinator_view")).toBe(1);
      now += 1_000;
      act(() => window.dispatchEvent(new Event("focus")));
      await settle(1_000);
      expect(fake.count("get_project_git_status")).toBe(gitReads + 1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test("repository status: low-frequency visible probe and no fetch per status read", async () => {
    render(<Harness projectId="p1" />);
    await settle();
    await waitFor(() => expect(latest.git).not.toBeNull());
    expect(fake.count("fetch_project_git")).toBe(1);
    const gitReads = fake.count("get_project_git_status");
    fake.statuses.set("p1", git("p1", 2, "external-checkout"));
    await settle(GIT_STATUS_PROBE_INTERVAL_MS);
    expect(fake.count("get_project_git_status")).toBe(gitReads + 1);
    expect(latest.git?.branch).toBe("external-checkout");
    act(() => reads.document.setVisibility("hidden"));
    await settle(GIT_STATUS_PROBE_INTERVAL_MS * 5);
    expect(fake.count("get_project_git_status")).toBe(gitReads + 1);
    // Status reads never fetch.
    expect(fake.count("fetch_project_git")).toBe(1);
  });

  test("a newer status persisted by any client arrives inside the coordinator snapshot", async () => {
    render(<Harness projectId="p1" />);
    await settle();
    await waitFor(() => expect(latest.git?.revision).toBe(1));
    fake.bodies.set("p1", coordinator("p1", "same", git("p1", 5, "switched-elsewhere")));
    await announce("p1");
    expect(latest.git?.branch).toBe("switched-elsewhere");
    // An older persisted status never rolls the panel back.
    fake.bodies.set("p1", coordinator("p1", "same", git("p1", 3, "older")));
    await announce("p1");
    expect(latest.git?.branch).toBe("switched-elsewhere");
  });

  test("a direct answer applied during a view read discards that read's body", async () => {
    render(<Harness projectId="p1" />);
    await settle();
    await waitFor(() => expect(latest.snapshot).not.toBeNull());
    const viewGate = deferred<void>();
    fake.viewGate = viewGate.promise;
    await announce("p1");
    expect(fake.count("get_project_coordinator_view")).toBe(1);
    const direct = coordinator("p1", "from a mutation");
    act(() => latest.applySnapshot(direct));
    fake.bodies.set("p1", direct);
    fake.viewGate = null;
    viewGate.resolve();
    await settle();
    // The stale body was not applied; a fresh conditional read followed.
    expect(fake.count("get_project_coordinator_view")).toBe(2);
    expect(latest.snapshot?.workspace.conversations[0]?.title).toBe("from a mutation");
  });

  test("re-reads the conditional view on the safety cadence", async () => {
    render(<Harness projectId="p1" />);
    await settle();
    await waitFor(() => expect(latest.snapshot).not.toBeNull());
    await announce("p1");
    const before = fake.count("get_project_coordinator_view");
    fake.bodies.set("p1", coordinator("p1", "missed change"));
    await settle(COORDINATOR_VIEW_POLL_INTERVAL_MS);
    expect(fake.count("get_project_coordinator_view")).toBe(before + 1);
    expect(latest.snapshot?.workspace.conversations[0]?.title).toBe("missed change");
    expect(fake.count("get_project_coordinator")).toBe(0);
  });
});

describe("useCoordinatorPanelData remembered view (plan item 2003)", () => {
  async function showOnce(projectId: string) {
    const view = render(<Harness projectId={projectId} />);
    await settle();
    await waitFor(() => expect(latest.snapshot?.workspace.projectId).toBe(projectId));
    await waitFor(() => expect(latest.loading).toBe(false));
    view.unmount();
  }

  test("a project with nothing kept starts on the spinner", () => {
    const gate = deferred<void>();
    fake.ensureGate.set("p1", gate.promise);
    render(<Harness projectId="p1" />);
    expect(latest.loading).toBe(true);
    expect(latest.snapshot).toBeNull();
    expect(latest.git).toBeNull();
    gate.resolve();
  });

  test("returning draws the last snapshot before the ensure call resolves, then the answer", async () => {
    await showOnce("p1");
    fake.bodies.set("p1", coordinator("p1", "after return"));
    fake.statuses.set("p1", git("p1", 2, "feature"));
    const gate = deferred<void>();
    fake.ensureGate.set("p1", gate.promise);

    render(<Harness projectId="p1" />);
    // The first commit already holds what was shown before.
    expect(latest.loading).toBe(true);
    expect(latest.snapshot?.workspace.conversations[0]?.title).toBe("p1 first");
    expect(latest.git?.branch).toBe("main");
    expect(fake.count("ensure_project_coordinator", "p1")).toBe(2);

    gate.resolve();
    await settle();
    await waitFor(() =>
      expect(latest.snapshot?.workspace.conversations[0]?.title).toBe("after return"),
    );
    await waitFor(() => expect(latest.git?.branch).toBe("feature"));
    expect(latest.loading).toBe(false);
  });

  test("switching projects draws the other's kept view and drops the late answer", async () => {
    await showOnce("p2");
    const gate = deferred<void>();
    fake.ensureGate.set("p1", gate.promise);
    fake.ensureGate.set("p2", deferred<void>().promise);
    const view = render(<Harness projectId="p1" />);
    expect(latest.snapshot).toBeNull();
    view.rerender(<Harness projectId="p2" />);
    expect(latest.snapshot?.workspace.projectId).toBe("p2");

    // p1's ensure answers after the switch: nothing of it is shown.
    gate.resolve();
    await settle();
    expect(latest.snapshot?.workspace.projectId).toBe("p2");
    expect(latest.git?.projectId).toBe("p2");
  });

  test("an ensure failure drops a view this mount never confirmed", async () => {
    await showOnce("p1");
    nativeInvokeMock.mockImplementation((name: string, args: Record<string, unknown> = {}) =>
      name === "ensure_project_coordinator"
        ? Promise.reject(new Error("checkout disappeared"))
        : fake.invoke(name, args),
    );
    render(<Harness projectId="p1" />);
    expect(latest.snapshot?.workspace.projectId).toBe("p1");
    await settle();
    await waitFor(() => expect(latest.error).toBe("checkout disappeared"));
    expect(latest.snapshot).toBeNull();
    expect(latest.git).toBeNull();
    cleanup();

    // Nothing is kept for it any more: the next mount starts on the spinner.
    fake.ensureGate.set("p1", deferred<void>().promise);
    nativeInvokeMock.mockImplementation((name: string, args: Record<string, unknown> = {}) =>
      fake.invoke(name, args),
    );
    render(<Harness projectId="p1" />);
    expect(latest.snapshot).toBeNull();
  });

  test("a failed switch back forgets the snapshot confirmed during the previous visit", async () => {
    const view = render(<Harness projectId="p1" />);
    await settle();
    expect(latest.snapshotConfirmed).toBe(true);
    view.rerender(<Harness projectId="p2" />);
    await settle();
    expect(latest.snapshot?.workspace.projectId).toBe("p2");

    nativeInvokeMock.mockImplementation((name: string, args: Record<string, unknown> = {}) =>
      name === "ensure_project_coordinator" && args.projectId === "p1"
        ? Promise.reject(new Error("checkout disappeared"))
        : fake.invoke(name, args),
    );
    view.rerender(<Harness projectId="p1" />);
    expect(latest.snapshot?.workspace.projectId).toBe("p1");
    expect(latest.snapshotConfirmed).toBe(false);
    await settle();
    expect(latest.error).toBe("checkout disappeared");
    expect(latest.snapshot).toBeNull();
    expect(appCommandStore(coordinatorSnapshotStore).getState().remembered.has("p1")).toBe(false);
  });

  test("an obsolete ensure failure cannot erase a later visit's cache", async () => {
    const gate = deferred<void>();
    nativeInvokeMock.mockImplementationOnce(async () => {
      await gate.promise;
      throw new Error("obsolete failure");
    });
    const old = render(<Harness projectId="p1" />);
    old.unmount();
    render(<Harness projectId="p1" />);
    await settle();
    const store = appCommandStore(coordinatorSnapshotStore);
    const current = store.getState().remembered.get("p1");
    expect(current?.snapshot.workspace.projectId).toBe("p1");

    gate.resolve();
    await settle();
    expect(store.getState().remembered.get("p1")).toBe(current);
  });

  test("an obsolete Git reply cannot overwrite a later visit or start a fetch", async () => {
    const gate = deferred<ProjectGitStatus>();
    let held = false;
    nativeInvokeMock.mockImplementation((name: string, args: Record<string, unknown> = {}) => {
      if (name === "get_project_git_status" && !held) {
        held = true;
        return gate.promise;
      }
      return fake.invoke(name, args);
    });
    const old = render(<Harness projectId="p1" />);
    await settle();
    expect(held).toBe(true);
    old.unmount();
    fake.statuses.set("p1", git("p1", 2, "new branch"));
    render(<Harness projectId="p1" />);
    await settle();
    const store = appCommandStore(coordinatorSnapshotStore);
    expect(store.getState().remembered.get("p1")?.git?.branch).toBe("new branch");

    gate.resolve(git("p1", 1, "old branch"));
    await settle();
    expect(store.getState().remembered.get("p1")?.git?.branch).toBe("new branch");
    expect(fake.count("fetch_project_git", "p1")).toBe(1);
  });

  test("a deleted workspace is forgotten", async () => {
    render(<Harness projectId="p1" />);
    await settle();
    await waitFor(() => expect(latest.loading).toBe(false));
    act(() => latest.applySnapshot(coordinator("p1", "kept")));
    expect(appCommandStore(coordinatorSnapshotStore).getState().remembered.has("p1")).toBe(true);
    nativeInvokeMock.mockImplementation((name: string, args: Record<string, unknown> = {}) =>
      name === "get_project_coordinator_view"
        ? Promise.resolve({ status: "deleted", generation: "gen", revision: 99 })
        : fake.invoke(name, args),
    );
    await announce("p1");
    await waitFor(() => expect(latest.snapshot).toBeNull());
    expect(appCommandStore(coordinatorSnapshotStore).getState().remembered.has("p1")).toBe(false);
  });
});
