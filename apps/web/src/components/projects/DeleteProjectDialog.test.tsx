import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ProjectRemovalSnapshot } from "@orkestrator/protocol/contract/domains/projects";
import { invoke } from "@/lib/native/backend";
import { projectStore } from "@/stores/projectStore";
import { uiStore } from "@/stores/uiStore";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { Project } from "@/types";
import { DeleteProjectDialog } from "./DeleteProjectDialog";

/**
 * The delete dialog only observes a backend-owned removal: it reads the
 * owner's review, submits once under a fresh request ID, and recovers every
 * later state (a lost acknowledgement, progress, partial and interrupted
 * outcomes, a vanished project) by reading that same key.
 */

const nativeInvoke = invoke as ReturnType<typeof mock>;
const project = { id: "project-1", name: "app", gitUrl: "", order: 0 } as unknown as Project;
type Operation = NonNullable<ProjectRemovalSnapshot["operation"]>;

const review: ProjectRemovalSnapshot = {
  installationId: "owner",
  operation: null,
  review: { token: "reviewed", namespace: "ns", count: 2, home: false },
};

function operation(overrides: Partial<Operation> = {}): Operation {
  return {
    operationId: "op-1",
    revision: 2,
    stage: "deleting-environments",
    state: "running",
    actions: ["refresh"],
    total: 2,
    deleted: 1,
    failed: 0,
    results: [],
    omitted: 0,
    ...overrides,
  };
}

/** Answer `get_project_removal`; the first read has no request ID, later ones look up the submission. */
function owner(answer: (requestId: string | undefined, reads: number) => unknown) {
  const submitted: string[] = [];
  const lookups: (string | undefined)[] = [];
  nativeInvoke.mockImplementation(async (command: string, args: Record<string, string>) => {
    if (command === "start_project_removal") {
      submitted.push(args.requestId!);
      return "op-1";
    }
    if (command === "get_project_removal") {
      lookups.push(args.requestId);
      const value = answer(args.requestId, lookups.length);
      if (value instanceof Error) throw value;
      return value;
    }
    return undefined;
  });
  return { submitted, lookups };
}

function renderDialog() {
  const onOpenChange = mock((_open: boolean) => {});
  const rendered = renderInAppCommandScope(
    <DeleteProjectDialog
      open
      onOpenChange={onOpenChange}
      projectId={project.id}
      projectName={project.name}
    />,
  );
  rendered.scope.store(projectStore).getState().setProjects([project]);
  return { ...rendered, onOpenChange };
}

async function confirmDelete() {
  const button = await screen.findByRole("button", { name: "Delete" });
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  await act(async () => {
    fireEvent.click(button);
  });
}

afterEach(() => {
  cleanup();
  nativeInvoke.mockReset();
  nativeInvoke.mockImplementation(() => Promise.resolve());
});

describe("DeleteProjectDialog", () => {
  test("submits with a fallback ID where randomUUID is unavailable, and looks up that ID", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      value: undefined,
      configurable: true,
    });
    try {
      const { submitted, lookups } = owner((requestId) =>
        requestId ? { ...review, review: null, operation: operation() } : review,
      );
      renderDialog();
      await confirmDelete();
      await screen.findByText(/1 of 2 environments removed/);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-/);
      expect(lookups).toContain(submitted[0]);
    } finally {
      if (descriptor) Object.defineProperty(globalThis.crypto, "randomUUID", descriptor);
      else delete (globalThis.crypto as { randomUUID?: unknown }).randomUUID;
    }
  });

  test("a lost acknowledgement is recovered by reading the same request ID", async () => {
    const submitted: string[] = [];
    nativeInvoke.mockImplementation(async (command: string, args: Record<string, string>) => {
      if (command === "start_project_removal") {
        submitted.push(args.requestId!);
        throw new Error("connection reset");
      }
      if (command === "get_project_removal") {
        if (!args.requestId) return review;
        expect(args.requestId).toBe(submitted[0]!);
        return { ...review, review: null, operation: operation() };
      }
    });
    renderDialog();
    await confirmDelete();
    expect(
      await screen.findByText(/You can close this window while removal continues/),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete" }) === null).toBe(true);
    expect(submitted).toHaveLength(1);
  });

  test("a lookup that finds no operation reports it, and Refresh starts a new review", async () => {
    const { submitted, lookups } = owner((requestId) =>
      requestId ? { ...review, operation: null } : review,
    );
    renderDialog();
    await confirmDelete();
    expect(await screen.findByText(/Could not confirm the removal status/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText(/2 environments that will also be deleted/);
    // The refresh read has no request ID: nothing is resubmitted.
    expect(lookups.at(-1)).toBeUndefined();
    expect(submitted).toHaveLength(1);
  });

  test("an answer from another installation is not trusted", async () => {
    owner((requestId) =>
      requestId ? { installationId: "someone-else", review: null, operation: operation() } : review,
    );
    renderDialog();
    await confirmDelete();
    expect(await screen.findByText(/Could not confirm the removal status/)).toBeTruthy();
  });

  test("polls while the removal runs and closes once the project is gone", async () => {
    const { lookups } = owner((requestId, reads) => {
      if (!requestId) return review;
      return reads < 3
        ? { ...review, review: null, operation: operation() }
        : {
            ...review,
            review: null,
            operation: operation({ state: "succeeded", stage: "completed", actions: [] }),
          };
    });
    const { scope, onOpenChange } = renderDialog();
    scope.store(uiStore).getState().selectProject(project.id);
    await confirmDelete();
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false), { timeout: 5_000 });
    expect(lookups.filter((id) => id !== undefined).length).toBeGreaterThanOrEqual(2);
    expect(scope.store(projectStore).getState().projects).toHaveLength(0);
    expect(scope.store(uiStore).getState().selectedProjectId).toBeNull();
  }, 10_000);

  test("a partial outcome keeps the project and lists what did not finish", async () => {
    owner((requestId) =>
      requestId
        ? {
            ...review,
            review: { ...review.review!, count: 1, token: "remaining" },
            operation: operation({
              state: "partial",
              stage: "completed",
              actions: ["review"],
              failed: 1,
              results: [
                { environmentId: "env-a", state: "deleted" },
                { environmentId: "env-b", state: "failed" },
              ],
            }),
          }
        : review,
    );
    const { scope, onOpenChange } = renderDialog();
    await confirmDelete();
    const alert = await screen.findByText(/Removal incomplete/);
    expect(alert.textContent).toContain("1 removed, 1 failed");
    expect(alert.textContent).toContain("env-b (failed)");
    expect(alert.textContent).not.toContain("env-a");
    expect(screen.getByText(/1 environment that will also be deleted/)).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(scope.store(projectStore).getState().projects).toHaveLength(1);
  });

  test("an interrupted removal reports the environment in flight as unknown", async () => {
    owner(() => ({
      ...review,
      operation: operation({
        state: "interrupted",
        actions: ["review"],
        deleted: 0,
        results: [{ environmentId: "env-a", state: "unknown" }],
      }),
    }));
    renderDialog();
    const alert = await screen.findByText(/Removal was interrupted/);
    expect(alert.textContent).toContain("env-a (unknown)");
  });

  test("a node that predates backend removal fails closed with an upgrade notice", async () => {
    const { submitted } = owner(() => new Error("Unknown backend command: get_project_removal"));
    renderDialog();
    expect(await screen.findByText(/runs an older version of Orkestrator/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Refresh" }) === null).toBe(true);
    expect(submitted).toHaveLength(0);
  });
});
