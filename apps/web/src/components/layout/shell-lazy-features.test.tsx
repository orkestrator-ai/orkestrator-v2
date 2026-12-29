/**
 * Plan item 3003 (LA-7): the files panel, the bug-report sheet and the host
 * folder, project copy and GitHub sign-in dialogs left the startup bundle.
 * These smoke tests exercise the wrappers with their shared module registry.
 * The browser's lazy-startup-dialogs spec holds the actual network request
 * to check the visible delay, cancellation, and reminder failure.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { LazyBugReportSheetHost } from "@/components/bug-report/LazyBugReportSheetHost";
import { LazyCommandHandoverDialog } from "@/components/federation/LazyCommandHandoverDialog";
import { LazyFileTransfersDialog } from "@/components/federation/LazyFileTransfersDialog";
import { LazyProjectCopyDialog } from "@/components/federation/LazyProjectCopyDialog";
import { LazyFilesPanel } from "@/components/files-panel/LazyFilesPanel";
import { LazyGitHubCliSetup } from "@/components/github/LazyGitHubCliSetup";
import { LazyHostPathPickerDialog } from "@/components/host-path/LazyHostPathPickerDialog";
import { TerminalProvider } from "@/contexts/TerminalContext";
import { requestCommandHandover } from "@/lib/command-handover";
import { pickHostPath, useHostPathPickerStore } from "@/lib/host-path-picker";
import { useBugReportStore } from "@/stores/bugReportStore";
import { useFileTransfersStore } from "@/stores/fileTransfersStore";
import { useProjectCopyStore } from "@/stores/projectCopyStore";
import {
  cleanupNodeScopes,
  FAKE_NODE_ID,
  FakeNodeClient,
  renderInAppCommandScope,
  renderInNodeScope,
} from "@/test/render-in-node-scope";

afterEach(() => {
  act(() => {
    useHostPathPickerStore.getState().settle(null);
    useProjectCopyStore.getState().close();
    useFileTransfersStore.getState().setOpen(false);
    useBugReportStore.setState({ sheetOpen: false, sheetNodeId: null });
  });
  cleanup();
  cleanupNodeScopes();
});

describe("features loaded on demand (3003, LA-7)", () => {
  test("the files panel shows its placeholder while cold, then the panel", async () => {
    // The shell renders the panel inside its TerminalProvider, as here.
    renderInAppCommandScope(
      <TerminalProvider>
        <LazyFilesPanel />
      </TerminalProvider>,
    );
    expect(screen.getByRole("status", { name: "Loading files panel" })).toBeTruthy();
    // Await that load itself: on a busy host it can outlast the wait's timeout.
    await act(async () => {
      await import("@/components/layout/shell-features");
    });
    await waitFor(() =>
      expect(screen.queryByRole("status", { name: "Loading files panel" }) === null).toBe(true),
    );
    expect(screen.getByRole("tablist", { name: "Files panel views" })).toBeTruthy();
  });

  test("the host folder picker opens from a request, behind the loading fallback while cold", async () => {
    const client = new FakeNodeClient({
      nodeId: FAKE_NODE_ID,
      invoke: {
        list_host_directory: () => ({
          path: "/home/me",
          parent: "/home",
          home: "/home/me",
          roots: ["/"],
          entries: [],
          truncated: false,
        }),
      },
    });
    renderInNodeScope(<LazyHostPathPickerDialog />, { client });
    expect(screen.queryByTestId("lazy-dialog-loading") === null).toBe(true);
    let picked: Promise<string | null> = Promise.resolve(null);
    act(() => {
      picked = pickHostPath({ title: "Choose a folder", nodeId: FAKE_NODE_ID, mode: "directory" });
    });
    expect(screen.getByTestId("lazy-dialog-loading")).toBeTruthy();
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.queryByTestId("lazy-dialog-loading") === null).toBe(true);
    act(() => useHostPathPickerStore.getState().settle(null));
    expect(await picked).toBeNull();
  });

  test("the project copy dialog opens from its request, behind the loading fallback while cold", async () => {
    renderInAppCommandScope(<LazyProjectCopyDialog />);
    expect(screen.queryByTestId("lazy-dialog-loading") === null).toBe(true);
    act(() =>
      useProjectCopyStore.getState().open({
        source: { nodeId: FAKE_NODE_ID, projectId: "project-1" },
      }),
    );
    expect(screen.getByTestId("lazy-dialog-loading")).toBeTruthy();
    expect(await screen.findByTestId("project-copy-dialog")).toBeTruthy();
  });

  test("the file transfer list opens from its request", async () => {
    renderInAppCommandScope(<LazyFileTransfersDialog />);
    act(() => useFileTransfersStore.getState().setOpen(true));
    expect(await screen.findByTestId("file-transfers-dialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(useFileTransfersStore.getState().open).toBe(false);
  });

  test("the command node handover opens from a request made while cold, and again after a cancel", async () => {
    const previous = window.orkestrator;
    const previewed: string[] = [];
    window.orkestrator = {
      connections: {
        // Never answers, so the dialog stays on its checking step.
        previewCommandHandover: (id: string) => {
          previewed.push(id);
          return new Promise(() => undefined);
        },
        handOverCommand: () => Promise.reject(new Error("not expected")),
      },
    } as unknown as typeof window.orkestrator;
    try {
      renderInAppCommandScope(<LazyCommandHandoverDialog />);
      expect(screen.queryByTestId("lazy-dialog-loading") === null).toBe(true);
      act(() => requestCommandHandover({ name: "Machine B", connectionId: "b" }));
      expect(screen.getByTestId("lazy-dialog-loading")).toBeTruthy();
      const dialog = await screen.findByTestId("command-handover-dialog");
      expect(dialog.textContent).toContain("Make Machine B the command node");
      expect(screen.queryByTestId("lazy-dialog-loading") === null).toBe(true);

      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() =>
        expect(screen.queryByTestId("command-handover-dialog") === null).toBe(true),
      );
      act(() => requestCommandHandover({ name: "Machine C", connectionId: "c" }));
      expect((await screen.findByTestId("command-handover-dialog")).textContent).toContain(
        "Make Machine C the command node",
      );
      expect(previewed).toEqual(["b", "c"]);
    } finally {
      cleanup();
      window.orkestrator = previous;
    }
  });

  test("the GitHub sign-in panel shows its placeholder while cold, then the panel", async () => {
    renderInAppCommandScope(<LazyGitHubCliSetup onStatusChange={() => {}} />);
    expect(screen.getByRole("status", { name: "Loading GitHub sign-in" })).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole("status", { name: "Loading GitHub sign-in" }) === null).toBe(true),
    );
  });

  test("the bug-report sheet opens from its button before the window was idle, behind the loading fallback", async () => {
    renderInAppCommandScope(<LazyBugReportSheetHost />);
    // Not mounted yet: the window has not been idle, and nobody opened it.
    expect(screen.queryByTestId("lazy-dialog-loading") === null).toBe(true);
    act(() => useBugReportStore.getState().openSheet());
    expect(screen.getByTestId("lazy-dialog-loading")).toBeTruthy();
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.queryByTestId("lazy-dialog-loading") === null).toBe(true);
  });
});
