import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { RecoveryCopyList } from "@orkestrator/protocol/container-recovery";

import { invoke as nativeInvoke } from "@/lib/native/backend";
import type { Environment } from "@/types";
import { formatBytes } from "@/components/docker/docker-stats-format";
import {
  EnvironmentRecoveryCopies,
  LIST_RETRY_MS,
  RECORD_CHECK_MS,
} from "./EnvironmentRecoveryCopies";
import {
  mockToastSuccess,
  mockToastWarning,
  resetSonnerMocks,
} from "../../../../../tests/mocks/sonner";

import { installFakeReadCoordinator } from "@/lib/testing/read-coordinator";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";

const invokeMock = nativeInvoke as unknown as ReturnType<typeof mock>;

function install(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  invokeMock.mockClear();
  invokeMock.mockImplementation(async (command: string, args: Record<string, unknown> = {}) =>
    handlers[command]?.(args),
  );
}

const environment = {
  id: "env-copies",
  environmentType: "containerized",
  containerId: "current",
} as unknown as Environment;

const list: RecoveryCopyList = {
  environmentId: "env-copies",
  revision: 12,
  limit: 16,
  copies: [
    {
      copyId: "legacy",
      kind: "legacy-runtime",
      reason: "migrate-source",
      retainedAt: "2026-09-01T00:00:00.000Z",
      operationId: null,
      containerId: "legacy",
      storageSetId: null,
      volumes: [],
      workspaceGeneration: null,
      presence: "present",
      sizeBytes: 1024,
      restorable: true,
    },
    {
      copyId: "failed",
      kind: "storage-set",
      reason: "failed-candidate",
      retainedAt: null,
      operationId: null,
      containerId: null,
      storageSetId: "failed",
      volumes: ["v"],
      workspaceGeneration: 1,
      presence: "partial",
      sizeBytes: null,
      restorable: false,
    },
  ],
};

describe("environment recovery copies", () => {
  afterEach(() => {
    cleanup();
    resetReadCoordinatorForTests();
    invokeMock.mockImplementation(() => Promise.resolve());
  });

  test("restores a copy bound to the reviewed container and revision", async () => {
    const restore = mock((_args: Record<string, unknown>) => undefined);
    install({
      list_recovery_copies: () => list,
      restore_recovery_copy: restore,
      sync_environment_status: () => environment,
    });
    render(
      <EnvironmentRecoveryCopies
        environment={environment}
        dockerAvailable
        onUpdate={() => undefined}
        onClose={() => undefined}
      />,
    );
    await screen.findByText("Container before moving to persistent storage");
    expect(screen.getByText(/Some of its Docker resources no longer exist/)).toBeTruthy();
    const restoreButtons = screen.getAllByRole("button", { name: "Restore…" });
    expect((restoreButtons[1] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(restoreButtons[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
    expect(restore.mock.calls[0]?.[0]).toEqual({
      environmentId: "env-copies",
      copyId: "legacy",
      expectedContainerId: "current",
      expectedRevision: 12,
    });
  });

  test("deleting a copy asks first and sends the reviewed revision", async () => {
    const discard = mock((_args: Record<string, unknown>) => ({
      copyId: "failed",
      discarded: true,
      kept: { containerId: null, volumes: [] },
    }));
    install({ list_recovery_copies: () => list, discard_recovery_copy: discard });
    render(
      <EnvironmentRecoveryCopies
        environment={environment}
        dockerAvailable
        onUpdate={() => undefined}
        onClose={() => undefined}
      />,
    );
    await screen.findByText("Incomplete rebuild (cannot be restored)");
    fireEvent.click(screen.getAllByRole("button", { name: "Delete…" })[1]!);
    expect(discard).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Delete copy" }));
    await waitFor(() => expect(discard).toHaveBeenCalledTimes(1));
    expect(discard.mock.calls[0]?.[0]).toEqual({
      environmentId: "env-copies",
      copyId: "failed",
      expectedRevision: 12,
    });
  });

  test("a restore is reported from the backend's record, not from the call returning", async () => {
    const snapshot = (status: string) => ({
      revision: 13,
      supported: true,
      runtimeGeneration: 3,
      imageId: null,
      storageFormat: "volume-v1",
      workspaceGeneration: 1,
      operation: null,
      lastOutcome: { operationId: "op", kind: "restore", status, finishedAt: "x" },
      bootPhase: null,
    });
    for (const [status, expected] of [
      ["succeeded", mockToastSuccess],
      ["failed", mockToastWarning],
    ] as const) {
      resetSonnerMocks();
      install({
        list_recovery_copies: () => list,
        restore_recovery_copy: () => undefined,
        sync_environment_status: () => environment,
        get_container_lifecycle_snapshot: () => snapshot(status),
      });
      render(
        <EnvironmentRecoveryCopies
          environment={environment}
          dockerAvailable
          onUpdate={() => undefined}
          onClose={() => undefined}
        />,
      );
      await screen.findByText("Container before moving to persistent storage");
      fireEvent.click(screen.getAllByRole("button", { name: "Restore…" })[0]!);
      fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
      await waitFor(() => expect(expected).toHaveBeenCalledTimes(1));
      cleanup();
      resetReadCoordinatorForTests();
    }
  });

  test("a copy produced while the list is open appears when the record changes", async () => {
    const { clock, document: visibility, coordinator } = installFakeReadCoordinator();
    let revision = 12;
    let copies: RecoveryCopyList = { ...list, copies: [] };
    install({
      list_recovery_copies: () => copies,
      get_container_lifecycle_snapshot: () => ({ revision }),
    });
    render(
      <EnvironmentRecoveryCopies
        environment={environment}
        dockerAvailable
        onUpdate={() => undefined}
        onClose={() => undefined}
      />,
    );
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "get_container_lifecycle_snapshot",
        expect.anything(),
      ),
    );
    expect(screen.queryAllByText("Recovery copies")).toHaveLength(0);
    // A rebuild elsewhere commits: a new revision and a new copy.
    const count = () =>
      invokeMock.mock.calls.filter(([command]) => command === "get_container_lifecycle_snapshot")
        .length;
    const initial = count();
    visibility.setVisibility("hidden");
    await act(async () => {
      await clock.advance(30_000);
    });
    expect(count()).toBe(initial);
    copies = list;
    revision = 13;
    visibility.setVisibility("visible");
    await act(async () => {
      await clock.advance(500);
    });
    await screen.findByText("Container before moving to persistent storage", undefined, {
      timeout: 5_000,
    });
    expect(count()).toBe(initial + 1);
    cleanup();
    await clock.advance(30_000);
    expect(count()).toBe(initial + 1);
    expect(coordinator.getDiagnostics().entries).toEqual([]);
  });

  /** Renders the section on a manual clock; `answer` handles each list or size read. */
  function setupReads(answer: (args: Record<string, unknown>) => unknown) {
    const reads = installFakeReadCoordinator();
    const record = { revision: 12 };
    install({
      list_recovery_copies: answer,
      get_container_lifecycle_snapshot: () => ({ revision: record.revision }),
    });
    const section = (shown: Environment) => (
      <EnvironmentRecoveryCopies
        environment={shown}
        dockerAvailable
        onUpdate={() => undefined}
        onClose={() => undefined}
      />
    );
    const view = render(section(environment));
    return {
      record,
      show: (shown: Environment) => view.rerender(section(shown)),
      lists: () =>
        invokeMock.mock.calls.filter(
          ([command, args]) =>
            command === "list_recovery_copies" &&
            (args as Record<string, unknown>).measureSize !== true,
        ).length,
      // In steps, so React renders between timers as it does on a real clock.
      advance: async (ms: number) => {
        for (let left = ms; left >= 0; left -= 1_000) {
          await act(async () => {
            await reads.clock.advance(Math.min(left, 1_000));
          });
        }
      },
    };
  }
  const FAILED = "Recovery copies could not be read";
  const COPY = "Container before moving to persistent storage";
  const fail = () => {
    throw new TypeError("Failed to fetch");
  };

  test("a failed read is shown and is read again on Try again", async () => {
    let failing = true;
    const h = setupReads(() => (failing ? fail() : list));
    await h.advance(0);
    expect(screen.getByRole("alert").textContent).toContain(FAILED);
    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await h.advance(0);
    expect(screen.getByText(COPY)).toBeTruthy();
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("a failed read is tried again by itself until the copies appear", async () => {
    let failing = true;
    const h = setupReads(() => (failing ? fail() : list));
    await h.advance(0);
    expect(screen.getByText(FAILED)).toBeTruthy();
    failing = false;
    await h.advance(LIST_RETRY_MS[0]);
    expect(screen.getByText(COPY)).toBeTruthy();
    expect(screen.queryByText(FAILED) === null).toBe(true);
    // Nothing is left to retry.
    const settled = h.lists();
    await h.advance(90_000);
    expect(h.lists()).toBe(settled);
  });

  test("automatic retries are limited, and Try again or a new revision starts them over", async () => {
    const h = setupReads(fail);
    await h.advance(0);
    expect(h.lists()).toBe(1);
    await h.advance(90_000);
    expect(h.lists()).toBe(1 + LIST_RETRY_MS.length);
    expect(screen.getByText(FAILED)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await h.advance(90_000);
    expect(h.lists()).toBe(2 * (1 + LIST_RETRY_MS.length));

    h.record.revision = 13;
    await h.advance(90_000);
    expect(h.lists()).toBe(3 * (1 + LIST_RETRY_MS.length));
    cleanup();
    await h.advance(90_000);
    expect(h.lists()).toBe(3 * (1 + LIST_RETRY_MS.length));
  });

  test("a shown list stays when a later read fails", async () => {
    let failing = false;
    const h = setupReads(() => (failing ? fail() : list));
    await h.advance(0);
    expect(screen.getByText(COPY)).toBeTruthy();
    failing = true;
    h.record.revision = 13;
    await h.advance(RECORD_CHECK_MS);
    expect(screen.getByText(COPY)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("may be out of date");
    failing = false;
    await h.advance(LIST_RETRY_MS[0]);
    expect(screen.getByText(COPY)).toBeTruthy();
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("an environment without copies shows nothing and asks for no sizes", async () => {
    const h = setupReads(() => ({ ...list, copies: [] }));
    await h.advance(0);
    expect(document.body.textContent).toBe("");
    expect(
      invokeMock.mock.calls.filter(([command]) => command === "list_recovery_copies"),
    ).toHaveLength(1);
  });

  test("copies are listed while their sizes are measured, and without them when that fails", async () => {
    const sizes = Promise.withResolvers<RecoveryCopyList>();
    const unmeasured = {
      ...list,
      copies: list.copies.map((copy) => ({ ...copy, sizeBytes: null })),
    };
    let measuring: () => unknown = () => sizes.promise;
    const h = setupReads((args) => (args.measureSize === true ? measuring() : unmeasured));
    await h.advance(0);
    expect(screen.getByText(COPY)).toBeTruthy();
    expect(document.body.textContent).not.toContain(formatBytes(1024));
    await act(async () => sizes.reject(new Error("Docker did not answer")));
    expect(screen.getByText(COPY)).toBeTruthy();
    expect(screen.queryByRole("alert") === null).toBe(true);

    // A later measurement adds the size, and a failed one after that keeps it.
    measuring = () => list;
    h.record.revision = 13;
    await h.advance(RECORD_CHECK_MS);
    const measured = formatBytes(1024);
    expect(document.body.textContent).toContain(measured);
    measuring = fail;
    h.record.revision = 14;
    await h.advance(RECORD_CHECK_MS);
    expect(document.body.textContent).toContain(measured);
  });

  test("a partly deleted copy does not keep the size of the whole one", async () => {
    const [legacy, failed] = list.copies;
    const whole = {
      ...failed!,
      volumes: ["workspace", "state"],
      presence: "present" as const,
      sizeBytes: 4096,
    };
    let copies = [legacy!, whole];
    let measurable = true;
    const h = setupReads((args) => ({
      ...list,
      copies: copies.map((copy) => ({
        ...copy,
        sizeBytes: args.measureSize === true && measurable ? copy.sizeBytes : null,
      })),
    }));
    await h.advance(0);
    expect(document.body.textContent).toContain(formatBytes(4096));

    // An unchanged copy keeps its size when Docker cannot measure it again.
    measurable = false;
    h.record.revision = 13;
    await h.advance(RECORD_CHECK_MS);
    expect(document.body.textContent).toContain(formatBytes(4096));

    // Deleting one of the volumes keeps the copy's id.
    copies = [legacy!, { ...whole, volumes: ["state"] }];
    h.record.revision = 14;
    await h.advance(RECORD_CHECK_MS);
    expect(document.body.textContent).not.toContain(formatBytes(4096));
    expect(document.body.textContent).toContain(formatBytes(1024));

    // So does a resource removed outside the app, which changes no volume list.
    copies = [{ ...legacy!, presence: "missing" }];
    h.record.revision = 15;
    await h.advance(RECORD_CHECK_MS);
    expect(screen.getByText(COPY)).toBeTruthy();
    expect(document.body.textContent).not.toContain(formatBytes(1024));
  });

  test("sizes measured for an older list do not replace a newer one", async () => {
    const older = { ...list, copies: [list.copies[0]!] };
    const newer = { ...list, revision: 13, copies: [list.copies[1]!] };
    const NEWER_COPY = "Incomplete rebuild (cannot be restored)";
    const measurements: Array<ReturnType<typeof Promise.withResolvers<RecoveryCopyList>>> = [];
    let current = older;
    const h = setupReads((args) => {
      if (args.measureSize !== true) return current;
      const measurement = Promise.withResolvers<RecoveryCopyList>();
      measurements.push(measurement);
      return measurement.promise;
    });
    await h.advance(0);
    expect(screen.getByText(COPY)).toBeTruthy();
    current = newer;
    h.record.revision = 13;
    await h.advance(RECORD_CHECK_MS);
    expect(screen.getByText(NEWER_COPY)).toBeTruthy();
    expect(measurements).toHaveLength(2);

    // The first list's measurement ends late; then the shown list's own one
    // answers with the older revision.
    for (const measurement of measurements) {
      await act(async () => measurement.resolve(older));
      expect(screen.getByText(NEWER_COPY)).toBeTruthy();
      expect(screen.queryByText(COPY) === null).toBe(true);
    }
  });

  test("sizes still being measured for another environment do not replace the shown list", async () => {
    const measurement = Promise.withResolvers<RecoveryCopyList>();
    // A lower revision, so only the environment switch can rule the answer out.
    const other = {
      ...list,
      environmentId: "env-other",
      revision: 3,
      copies: [{ ...list.copies[1]!, sizeBytes: 2048 }],
    };
    const h = setupReads((args) => {
      if (args.environmentId !== environment.id) return other;
      return args.measureSize === true ? measurement.promise : list;
    });
    await h.advance(0);
    expect(screen.getByText(COPY)).toBeTruthy();
    h.show({ ...environment, id: "env-other" });
    await h.advance(0);
    const shown = document.body.textContent;
    expect(shown).toContain(formatBytes(2048));
    await act(async () => measurement.resolve(list));
    expect(screen.queryByText(COPY) === null).toBe(true);
    expect(document.body.textContent).toBe(shown);
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("another environment's failed read does not keep the previous one's list", async () => {
    const h = setupReads((args) => (args.environmentId === environment.id ? list : fail()));
    await h.advance(0);
    expect(screen.getByText(COPY)).toBeTruthy();
    h.show({ ...environment, id: "env-other" });
    await h.advance(0);
    expect(screen.queryByText(COPY) === null).toBe(true);
    expect(screen.getByText(FAILED)).toBeTruthy();
  });
});
