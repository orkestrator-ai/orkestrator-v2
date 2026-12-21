import { describe, expect, test } from "bun:test";
import { cursorConnection, httpProvider } from "./agent-provider-test-support.js";

describe("Cursor interaction adapter", () => {
  test("a write too large to show is still an answerable file approval", async () => {
    const requestedAt = Date.now();
    // What `approvalsBody` in `bridges/cursor-bridge/src/approvals.ts` serves.
    const approvals = [
      {
        approvalId: "cursor-small",
        requestedAt,
        expiresAt: requestedAt + 60_000,
        hold: { available: true },
        kind: "file-change",
        changes: [{ path: "src/a.ts", kind: "update" }],
        diffs: [{ path: "src/a.ts", diff: "-old\n+new" }],
      },
      {
        approvalId: "cursor-large",
        requestedAt,
        expiresAt: requestedAt + 60_000,
        hold: { available: true },
        kind: "file-change",
        changes: [{ path: "src/big.ts", kind: "update" }],
        diffsOmitted: 1,
      },
    ];
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/approvals")) return Response.json({ approvals, revision: 1 });
      if (url.endsWith("/interactions")) return Response.json({ interactions: [], revision: 1 });
      return Response.json({ resolved: true });
    }, cursorConnection);

    const { requests } = await provider.interactions!.listPendingInteractions("session-1");
    expect(requests.map(({ kind }) => kind)).toEqual(["file-approval", "file-approval"]);
    const [small, large] = requests;
    expect(small!.presentation).toMatchObject({
      title: "Approve file changes",
      confirmDisabled: false,
      fileChanges: [{ path: "src/a.ts", diff: "-old\n+new" }],
    });
    expect(large!.presentation).toMatchObject({
      title: "Approve file changes",
      body: "Change: update: src/big.ts",
      confirmDisabled: false,
      fileChangesOmitted: 1,
    });
    expect(large!.presentation.fileChanges ?? []).toEqual([]);
  });
});
