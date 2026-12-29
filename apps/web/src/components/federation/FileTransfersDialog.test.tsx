import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { NodeTransferView } from "@orkestrator/protocol/node-transfers";
import { invoke } from "@/lib/native/backend";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { FileTransfersDialog, timeLeft, transferFacts, transferTitle } from "./FileTransfersDialog";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;

afterEach(() => {
  cleanup();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
});

const GIB = 1024 ** 3;

function transfer(changes: Partial<NodeTransferView> = {}): NodeTransferView {
  return {
    transferId: "t1",
    status: "running",
    from: { nodeId: "bk_a", nodeName: "Desk" },
    to: { nodeId: "bk_b", nodeName: "Build box" },
    paths: ["data/model.bin"],
    pathCount: 1,
    actor: "coordinator c1",
    createdAt: "2026-12-29T10:00:00.000Z",
    files: 1,
    bytes: 8 * GIB,
    filesDone: 0,
    bytesDone: 2 * GIB,
    filesKept: 0,
    bytesPerSecond: 100 * 1024 ** 2,
    secondsLeft: 61,
    route: { kind: "direct" },
    leftOut: 0,
    ...changes,
  };
}

/** Answers the commands; `transfers` is what the command node has now. */
function commandNode(initial: NodeTransferView[]) {
  const state = { transfers: initial, calls: [] as Array<[string, unknown]> };
  invokeMock.mockImplementation(async (command: string, args?: unknown) => {
    if (command === "list_file_transfers") return { transfers: state.transfers };
    if (command !== "cancel_file_transfer" && command !== "retry_file_transfer") return undefined;
    state.calls.push([command, args]);
    const { transferId } = args as { transferId: string };
    state.transfers = state.transfers.map((entry) =>
      entry.transferId === transferId
        ? transfer({
            ...entry,
            status: command === "cancel_file_transfer" ? "cancelled" : "running",
            canRetry: command === "cancel_file_transfer",
          })
        : entry,
    );
    return state.transfers.find((entry) => entry.transferId === transferId);
  });
  return state;
}

describe("the file transfer list", () => {
  test("a running transfer shows its files, sizes, speed, time left and route, and can be cancelled", async () => {
    const node = commandNode([transfer()]);
    renderInAppCommandScope(<FileTransfersDialog onClose={() => undefined} />);
    expect(screen.getByRole("status", { name: "Loading file transfers" })).toBeTruthy();
    const row = await screen.findByRole("listitem", { name: "data/model.bin" });
    expect(within(row).getByText("Desk")).toBeTruthy();
    expect(within(row).getByText("Build box")).toBeTruthy();
    expect(within(row).getByText("2 GB of 8 GB · 100 MB/s · 2 min left · Direct")).toBeTruthy();
    expect(within(row).getByRole("progressbar")).toBeTruthy();

    fireEvent.click(within(row).getByRole("button", { name: "Cancel data/model.bin" }));
    await waitFor(() => expect(row.dataset.status).toBe("cancelled"));
    expect(node.calls).toEqual([["cancel_file_transfer", { transferId: "t1" }]]);

    fireEvent.click(within(row).getByRole("button", { name: "Try again: data/model.bin" }));
    await waitFor(() => expect(row.dataset.status).toBe("running"));
    expect(node.calls.at(-1)).toEqual(["retry_file_transfer", { transferId: "t1" }]);
  });

  test("a relayed transfer names the machine it passes through and why", async () => {
    commandNode([
      transfer({
        route: {
          kind: "relay",
          through: "Hub",
          reason: "The two machines cannot reach each other.",
        },
      }),
    ]);
    renderInAppCommandScope(<FileTransfersDialog onClose={() => undefined} />);
    expect(await screen.findByText(/ · Through Hub$/)).toBeTruthy();
    expect(screen.getByText("Not direct: The two machines cannot reach each other.")).toBeTruthy();
  });

  test("a failed transfer says why, a finished folder what it left out", async () => {
    commandNode([
      transfer({
        transferId: "t2",
        status: "failed",
        message: "Not enough space.",
        canRetry: true,
      }),
      transfer({
        transferId: "t3",
        status: "completed",
        paths: ["src"],
        files: 12,
        filesKept: 2,
        leftOut: 3,
        leftOutPaths: [{ path: "src/.git", reason: "Git data" }],
        finishedAt: "2026-12-29T10:01:00.000Z",
      }),
    ]);
    renderInAppCommandScope(<FileTransfersDialog onClose={() => undefined} />);
    expect(await screen.findByText("Not enough space.")).toBeTruthy();
    const done = screen.getByRole("listitem", { name: "src" });
    expect(done.textContent).toContain("8 GB · 12 files · 2 already there, not replaced");
    expect(within(done).getByText("3 left out")).toBeTruthy();
    expect(done.textContent).toContain("src/.git: Git data");
    expect(done.textContent).toContain("2 more");
    expect(within(done).queryByRole("button") === null).toBe(true);
  });

  test("an unreadable list says so and keeps what it had", async () => {
    commandNode([]);
    const view = renderInAppCommandScope(<FileTransfersDialog onClose={() => undefined} />);
    expect(await screen.findByText("No file transfers yet.")).toBeTruthy();
    view.unmount();

    invokeMock.mockImplementation(async () => {
      throw new Error("Unknown command");
    });
    await act(async () => {
      renderInAppCommandScope(<FileTransfersDialog onClose={() => undefined} />);
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not read the transfers. Unknown command",
    );
  });

  test("wording", () => {
    expect(transferTitle(transfer({ paths: ["a", "b"], pathCount: 1_200 }))).toBe(
      "a and 1,199 more",
    );
    expect(transferTitle(transfer({ paths: ["."] }))).toBe("The whole folder");
    expect([0.2, 59, 61, 3_600, 7_500].map(timeLeft)).toEqual([
      "1 s",
      "59 s",
      "2 min",
      "1 h",
      "2 h 5 min",
    ]);
    expect(transferFacts(transfer({ status: "waiting", files: 3 }))).toBe(
      "2 GB of 8 GB · 0 of 3 files",
    );
  });
});
