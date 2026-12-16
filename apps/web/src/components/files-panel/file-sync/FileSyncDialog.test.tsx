import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type {
  FileSyncComparisons,
  FileSyncMachines,
  FileSyncResults,
} from "@orkestrator/protocol/file-sync";
import { invoke } from "@/lib/native/backend";
import { portalStore } from "@/lib/portal/portal-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { useAsyncUtilHangWatchdog } from "@/test/async-util-hang-watchdog";
import { FederationProvider } from "@/components/federation/FederationProvider";
import type { FileNode } from "@/lib/backend";
import { FileTreeNode } from "../FileTreeNode";
import { FileSyncAcrossMachinesProvider } from "./FileSyncContext";

// Monaco does not run in happy-dom; the preview's own wiring is a thin
// wrapper. Snapshot the real module and restore it for later files.
import * as realPreview from "./FileSyncDiffPreview";
const realPreviewSnapshot = { ...realPreview };
mock.module("./FileSyncDiffPreview", () => ({
  FileSyncDiffPreview: (props: { targetLabel: string; sourceLabel: string; target: string }) => (
    <div data-testid="file-sync-diff-preview">
      {props.targetLabel} | {props.sourceLabel} | {props.target}
    </div>
  ),
}));
afterAll(() => {
  mock.module("./FileSyncDiffPreview", () => realPreviewSnapshot);
});

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const initialPortal = portalStore.store.getState();

useAsyncUtilHangWatchdog();

afterEach(() => {
  cleanup();
  portalStore.store.setState(initialPortal, true);
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
});

const FILE: FileNode = { name: ".env", path: ".env", isDirectory: false };
const FOLDER: FileNode = { name: "config", path: "config", isDirectory: true, children: [] };

function node(nodeId: string) {
  return {
    nodeId,
    view: { displayName: nodeId, connection: { state: "connected", lastError: null } },
    available: true,
    freshness: "current",
    loadedAt: 0,
    truncated: false,
    lastError: null,
    projects: [],
    environments: [],
  };
}

const MACHINES: FileSyncMachines = {
  source: {
    nodeId: "bk_self",
    nodeName: "Desk",
    path: ".env",
    projectName: "site",
    exists: true,
  },
  machines: [
    { nodeId: "bk_a", nodeName: "Build box", projectId: "pa" },
    { nodeId: "bk_b", nodeName: "Laptop", projectId: "pb" },
    {
      nodeId: "bk_old",
      nodeName: "Old box",
      projectId: "po",
      needsUpdate: true,
      unavailableReason: "Update Orkestrator on Old box to sync files to it.",
    },
    {
      nodeId: "bk_off",
      nodeName: "Spare",
      projectId: null,
      unavailableReason: "Spare is not connected.",
    },
  ],
};

const COMPARISONS: Record<string, FileSyncComparisons["comparisons"][number]> = {
  bk_a: { nodeId: "bk_a", status: "text", added: 2, removed: 1, fingerprint: "fa" },
  bk_b: { nodeId: "bk_b", status: "new", added: 3, fingerprint: "absent" },
};

function answer(
  overrides: {
    sync?: (args: Record<string, unknown>) => FileSyncResults;
    nodes?: ReturnType<typeof node>[];
    compare?: (args: Record<string, unknown>) => FileSyncComparisons;
    preview?: (args: Record<string, unknown>) => Promise<unknown>;
  } = {},
) {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    calls.push({ command, args });
    switch (command) {
      case "get_node_summaries":
        return { selfId: "bk_self", nodes: overrides.nodes ?? [node("bk_a"), node("bk_b")] };
      case "get_file_sync_machines":
        return MACHINES;
      case "compare_file_across_machines":
        return (
          overrides.compare?.(args) ?? {
            sourceFingerprint: "src",
            comparisons: (args.nodeIds as string[]).map((nodeId) => COMPARISONS[nodeId]),
          }
        );
      case "read_file_sync_diff":
        return (
          overrides.preview?.(args) ?? {
            nodeId: args.nodeId,
            path: ".env",
            target: "OLD=1\n",
            source: "NEW=1\n",
          }
        );
      case "sync_file_to_machines":
        return overrides.sync?.(args) ?? { results: [] };
      default:
        return undefined;
    }
  });
  return calls;
}

function renderTree(items: FileNode[] = [FILE, FOLDER]) {
  return renderInAppCommandScope(
    <FederationProvider>
      <FileSyncAcrossMachinesProvider
        role="command"
        nodeId="bk_self"
        scope={{ environmentId: "env-1" }}
      >
        {items.map((item) => (
          <FileTreeNode key={item.path} item={item} depth={0} />
        ))}
      </FileSyncAcrossMachinesProvider>
    </FederationProvider>,
  );
}

async function openDialog() {
  fireEvent.contextMenu(screen.getByRole("button", { name: ".env" }));
  fireEvent.click(await screen.findByText("Sync across machines…"));
  const dialog = await screen.findByTestId("file-sync-dialog");
  await waitFor(() => expect(within(dialog).getByRole("list", { name: "Machines" })).toBeTruthy());
  return dialog;
}

function tick(name: string) {
  fireEvent.click(screen.getByRole("checkbox", { name }));
}

describe("Sync across machines…", () => {
  test("is offered on files when other machines are attached, never on folders", async () => {
    answer();
    renderTree();
    await waitFor(() => expect(portalStore.store.getState().nodes.length).toBe(2));
    fireEvent.contextMenu(screen.getByRole("button", { name: ".env" }));
    expect(await screen.findByText("Sync across machines…")).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    cleanup();

    answer();
    renderTree([FOLDER]);
    await waitFor(() => expect(portalStore.store.getState().nodes.length).toBe(2));
    expect(screen.queryByText("Sync across machines…") === null).toBe(true);
  });

  test("is not offered when no other machine is attached", async () => {
    answer({ nodes: [] });
    renderTree();
    await waitFor(() =>
      expect(portalStore.store.getState().selfId as string | null).toBe("bk_self"),
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: ".env" }));
    expect(await screen.findByText("Copy path")).toBeTruthy();
    expect(screen.queryByText("Sync across machines…") === null).toBe(true);
  });

  test("lists machines, disables unavailable ones with the reason, and shows counts once ticked", async () => {
    answer();
    renderTree();
    await waitFor(() => expect(portalStore.store.getState().nodes.length).toBe(2));
    const dialog = await openDialog();
    expect(dialog.textContent).toContain("Sync .env across machines");
    const machines = within(dialog).getByRole("list", { name: "Machines" });
    expect(machines.classList.contains("border-border")).toBe(true);
    const old = screen.getByRole("checkbox", { name: "Old box" }) as HTMLButtonElement;
    expect(old.disabled).toBe(true);
    expect(dialog.textContent).toContain("Update Orkestrator on Old box to sync files to it.");
    expect((screen.getByRole("checkbox", { name: "Spare" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(dialog.textContent).toContain("Spare is not connected.");

    tick("Build box");
    tick("Laptop");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Show the differences on Build box: +2 −1" }),
      ).toBeTruthy(),
    );
    expect(screen.getByTestId("file-sync-row-bk_b").textContent).toContain("New file (+3)");

    fireEvent.click(
      screen.getByRole("button", { name: "Show the differences on Build box: +2 −1" }),
    );
    const preview = await screen.findByTestId("file-sync-diff-preview");
    expect(preview.parentElement?.classList.contains("border-border")).toBe(true);
    expect(preview.textContent).toContain("Build box (now) | Desk (this file) | OLD=1");
  });

  test("confirms before writing; Cancel writes nothing, OK reports each machine", async () => {
    const calls = answer({
      sync: () => ({
        results: [
          {
            nodeId: "bk_a",
            outcome: "changed",
            error: ".env changed on Build box since it was compared.",
          },
          { nodeId: "bk_b", outcome: "created" },
        ],
      }),
    });
    renderTree();
    await waitFor(() => expect(portalStore.store.getState().nodes.length).toBe(2));
    await openDialog();
    tick("Build box");
    tick("Laptop");
    await waitFor(() =>
      expect(screen.getByTestId("file-sync-row-bk_a").textContent).toContain("+2"),
    );
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Sync" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    const confirm = await screen.findByTestId("file-sync-confirm");
    expect(confirm.textContent).toContain(
      "You're about to overwrite 1 file on 1 machine and create the file on 1 machine.",
    );
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("file-sync-confirm") === null).toBe(true));
    expect(calls.some((call) => call.command === "sync_file_to_machines")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    fireEvent.click(
      within(await screen.findByTestId("file-sync-confirm")).getByRole("button", { name: "OK" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("file-sync-row-bk_b").textContent).toContain("Created"),
    );
    const sync = calls.find((call) => call.command === "sync_file_to_machines");
    expect(sync?.args).toMatchObject({
      source: { nodeId: "bk_self", scope: { environmentId: "env-1" } },
      path: ".env",
      sourceFingerprint: "src",
      targets: [
        { nodeId: "bk_a", fingerprint: "fa" },
        { nodeId: "bk_b", fingerprint: "absent" },
      ],
    });
    expect(screen.getByTestId("file-sync-row-bk_a").textContent).toContain(
      "Changed since it was compared; not overwritten",
    );
    // The changed machine can be compared again and synced again.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Compare again" }));
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Show the differences on Build box: +2 −1" }),
      ).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    const retryConfirmation = await screen.findByTestId("file-sync-confirm");
    expect(retryConfirmation.textContent).not.toContain("create the file");
    fireEvent.click(within(retryConfirmation).getByRole("button", { name: "OK" }));
    await waitFor(() =>
      expect(calls.filter((call) => call.command === "sync_file_to_machines")).toHaveLength(2),
    );
    expect(
      calls.filter((call) => call.command === "sync_file_to_machines")[1]?.args.targets,
    ).toEqual([{ nodeId: "bk_a", fingerprint: "fa" }]);
  });

  test("keeps failed comparisons visible after another machine writes", async () => {
    answer({
      compare: ({ nodeIds }) => ({
        sourceFingerprint: "src",
        comparisons: (nodeIds as string[]).map((id) =>
          id === "bk_a"
            ? COMPARISONS[id]!
            : { nodeId: id, status: "error", error: "The machine did not answer." },
        ),
      }),
      sync: () => ({ results: [{ nodeId: "bk_a", outcome: "written" }] }),
    });
    renderTree();
    await waitFor(() => expect(portalStore.store.getState().nodes.length).toBe(2));
    await openDialog();
    tick("Build box");
    tick("Laptop");
    await screen.findByText("The machine did not answer.");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sync" }).hasAttribute("disabled")).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    fireEvent.click(
      within(await screen.findByTestId("file-sync-confirm")).getByRole("button", { name: "OK" }),
    );
    expect(await screen.findByText(/Failed: The machine did not answer/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Compare again" })).toBeTruthy();
  });

  test("re-compares when ticked rows describe different source versions", async () => {
    let compareCount = 0;
    const calls = answer({
      compare: ({ nodeIds }) => ({
        sourceFingerprint: ++compareCount === 1 ? "old" : "new",
        comparisons: (nodeIds as string[]).map((id) => COMPARISONS[id]!),
      }),
    });
    renderTree();
    await waitFor(() => expect(portalStore.store.getState().nodes.length).toBe(2));
    await openDialog();
    tick("Build box");
    await screen.findByText("+2");
    tick("Laptop");
    await screen.findByText("New file (+3)");
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    expect(await screen.findByText(/file changed while the machines were compared/)).toBeTruthy();
    expect(screen.queryByTestId("file-sync-confirm") === null).toBe(true);
    expect(
      calls.filter((call) => call.command === "compare_file_across_machines").at(-1)?.args.nodeIds,
    ).toEqual(["bk_a", "bk_b"]);
  });

  test("includes Same rows for destination revalidation", async () => {
    const calls = answer({
      compare: ({ nodeIds }) => ({
        sourceFingerprint: "src",
        comparisons: (nodeIds as string[]).map((id) =>
          id === "bk_a" ? COMPARISONS[id]! : { nodeId: id, status: "same", fingerprint: "same" },
        ),
      }),
      sync: () => ({
        results: [
          { nodeId: "bk_a", outcome: "written" },
          { nodeId: "bk_b", outcome: "changed" },
        ],
      }),
    });
    renderTree();
    await waitFor(() => expect(portalStore.store.getState().nodes.length).toBe(2));
    await openDialog();
    tick("Build box");
    tick("Laptop");
    await screen.findByText("Same");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sync" }).hasAttribute("disabled")).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    fireEvent.click(
      within(await screen.findByTestId("file-sync-confirm")).getByRole("button", { name: "OK" }),
    );
    await screen.findByText("Changed since it was compared; not overwritten");
    expect(calls.find((call) => call.command === "sync_file_to_machines")?.args.targets).toEqual([
      { nodeId: "bk_a", fingerprint: "fa" },
      { nodeId: "bk_b", fingerprint: "same" },
    ]);
  });

  test("ignores a previous preview response after reopening the same machine", async () => {
    const replies: Array<(answer: unknown) => void> = [];
    const calls = answer({ preview: () => new Promise((resolve) => replies.push(resolve)) });
    renderTree();
    await waitFor(() => expect(portalStore.store.getState().nodes.length).toBe(2));
    await openDialog();
    tick("Build box");
    const open = await screen.findByRole("button", {
      name: "Show the differences on Build box: +2 −1",
    });
    fireEvent.click(open);
    const loading = await screen.findByRole("status", { name: "Loading the comparison" });
    const previewDialog = loading.closest('[role="dialog"]') as HTMLElement;
    fireEvent.click(within(previewDialog).getByRole("button", { name: "Close" }));
    fireEvent.click(open);
    expect(replies).toHaveLength(2);
    expect(
      calls.filter((call) => call.command === "read_file_sync_diff").at(-1)?.args,
    ).toMatchObject({ sourceFingerprint: "src", targetFingerprint: "fa" });
    await act(async () =>
      replies[1]!({ nodeId: "bk_a", path: ".env", target: "new response", source: "source" }),
    );
    const preview = await screen.findByTestId("file-sync-diff-preview");
    await act(async () =>
      replies[0]!({ nodeId: "bk_a", path: ".env", target: "old response", source: "source" }),
    );
    expect(preview.textContent).toContain("new response");
  });
});
