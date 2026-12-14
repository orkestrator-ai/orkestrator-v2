import type { MoveIntent, MoveSnapshot } from "@orkestrator/protocol/contract/domains/kanban";
import { planLinearDrop } from "@orkestrator/protocol/contract/domains/kanban/linear-order";
import type { LinearIssueListItem } from "@/types/linear";

// Simulate a completed backend batch over the fixture board.
export async function fakeMove(
  intent: MoveIntent,
  list: LinearIssueListItem[],
  write: (
    project: string,
    id: string,
    fields: { sortOrder?: number; stateId?: string },
  ) => Promise<{ updatedAt?: string; sortOrder?: number; id: string }>,
): Promise<MoveSnapshot> {
  const { stateId, issueIds, anchor } = intent;
  const status = stateId === "s-done" ? "Done" : stateId === "s-todo" ? "Todo" : "In Review";
  const lane = list.filter((i) => i.status === status);
  const dropped = issueIds.map((id) => list.find((i) => i.id === id)!);
  const orders = anchor === undefined ? null : planLinearDrop({ issues: lane }, dropped, anchor);
  const ids = new Set([...issueIds, ...(orders?.keys() ?? [])]);
  const issues = await Promise.all(
    Array.from(ids, async (issueId) => {
      const item = list.find((i) => i.id === issueId)!;
      const sortOrder = orders?.get(issueId);
      try {
        const result = await write(intent.projectId, issueId, {
          ...(item.status === status ? {} : { stateId }),
          ...(sortOrder === undefined ? {} : { sortOrder }),
        });
        return {
          issueId,
          outcome: "moved" as const,
          sortOrder: result.sortOrder ?? sortOrder,
          updatedAt: result.updatedAt,
        };
      } catch {
        return { issueId, outcome: "failed" as const };
      }
    }),
  );
  return {
    operationId: "op",
    installationId: "node",
    revision: 2,
    stage: "done",
    state: issues.some((i) => i.outcome === "failed") ? "partial" : "succeeded",
    actions: [],
    requestId: intent.requestId,
    issues,
  };
}
