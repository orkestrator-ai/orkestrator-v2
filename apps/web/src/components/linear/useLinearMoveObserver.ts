import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { MoveIntent, MoveSnapshot } from "@orkestrator/protocol/contract/domains/kanban";
import { LINEAR_MOVE_BATCH_LIMIT } from "@orkestrator/protocol/contract/domains/kanban/linear-order";
import type { ScopeBackend } from "@/lib/backend/scope-backend";

type MoveApi = Pick<ScopeBackend, "getLinearMove" | "startLinearMove" | "retryLinearMove">;

function pause(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, 750);
    signal.addEventListener("abort", finish, { once: true });
  });
}
const token = (row: MoveSnapshot) => `${row.installationId}\0${row.operationId}\0${row.revision}`;

/**
 * A drop larger than one batch is sent as consecutive batches. A drop after a
 * card continues after the previous batch's last card; before a card or at the
 * lane's end, the same anchor already follows it.
 */
function chunks(intent: MoveIntent): MoveIntent[] {
  if (intent.issueIds.length <= LINEAR_MOVE_BATCH_LIMIT) return [intent];
  const parts: MoveIntent[] = [];
  let anchor = intent.anchor;
  for (let at = 0; at < intent.issueIds.length; at += LINEAR_MOVE_BATCH_LIMIT) {
    const issueIds = intent.issueIds.slice(at, at + LINEAR_MOVE_BATCH_LIMIT);
    parts.push({
      ...intent,
      requestId: at ? `${intent.requestId}:${at / LINEAR_MOVE_BATCH_LIMIT}` : intent.requestId,
      issueIds,
      ...(anchor !== undefined ? { anchor } : {}),
    });
    if (anchor && !anchor.before) anchor = { issueId: issueIds.at(-1)!, before: false };
  }
  return parts;
}
/** One result for a chunked drop; issues of batches never started failed. */
function merge(rows: MoveSnapshot[], unsent: string[]): MoveSnapshot {
  const last = rows.at(-1)!;
  const issues = [
    ...rows.flatMap((row) => row.issues),
    ...unsent.map((issueId) => ({ issueId, outcome: "failed" as const })),
  ];
  const moved = issues.filter((i) => i.outcome === "moved").length;
  const state =
    moved === issues.length
      ? "succeeded"
      : issues.some((i) => i.outcome === "unknown")
        ? "unknown"
        : moved
          ? "partial"
          : "failed";
  return { ...last, issues, state, stage: state };
}

/** Only observation belongs to the mounted board. A lost response is a read by key. */
export function useLinearMoveObserver(
  api: MoveApi,
  projectId: string,
  linked: boolean,
  refresh: () => void,
) {
  const [progress, setProgress] = useState<MoveSnapshot | null>(null);
  const sequence = useRef(0);
  const lifetime = useRef<AbortController | null>(null);
  const local = useRef(new Set<string>());
  // The last settled batch this board has seen, so one that settles between
  // two reads still refreshes the board once.
  const seen = useRef<string | null>(null);
  // A new refresh callback must not restart observation.
  const refreshBoard = useRef(refresh);
  useEffect(() => {
    refreshBoard.current = refresh;
  }, [refresh]);
  const follow = useCallback(
    async function observe(first: MoveSnapshot, signal: AbortSignal) {
      const epoch = sequence.current;
      let row = first;
      const publish = (row: MoveSnapshot) => {
        if (!signal.aborted && sequence.current === epoch)
          setProgress((previous) =>
            previous?.installationId === row.installationId &&
            previous.operationId === row.operationId &&
            previous.revision >= row.revision
              ? previous
              : row,
          );
      };
      publish(row);
      while (row.actions.includes("refresh") && !signal.aborted) {
        await pause(signal);
        if (signal.aborted) break;
        const next = await api.getLinearMove(projectId, row.requestId);
        if (
          !next ||
          next.installationId !== row.installationId ||
          next.operationId !== row.operationId
        )
          throw new Error("Move status unavailable");
        if (next.revision > row.revision) {
          row = next;
          publish(row);
        }
      }
      if (!row.actions.includes("refresh")) seen.current = token(row);
      return row;
    },
    [api, projectId],
  );
  useEffect(() => {
    if (!linked) return;
    const controller = new AbortController();
    lifetime.current = controller;
    const { signal } = controller;
    let reading = false;
    let first = true;
    const recover = async () => {
      if (reading) return;
      reading = true;
      try {
        const epoch = sequence.current;
        const row = await api.getLinearMove(projectId);
        if (signal.aborted || epoch !== sequence.current || local.current.size) return;
        if (!row) {
          // Nothing on this board (or it was relinked): drop the old banner.
          setProgress(null);
          return;
        }
        const known = seen.current;
        const final = await follow(row, signal);
        if (signal.aborted) return;
        const settled = !final.actions.includes("refresh");
        // A batch seen running, or settled since this board last looked,
        // changed Linear behind the loaded issues.
        if (row.actions.includes("refresh") || (settled && !first && known !== token(final)))
          refreshBoard.current();
      } catch {
        /* Older or offline owner. A start still fails closed; the next read retries. */
      } finally {
        first = false;
        reading = false;
      }
    };
    void recover();
    const timer = setInterval(() => void recover(), 15000);
    window.addEventListener("online", recover);
    window.addEventListener("focus", recover);
    return () => {
      clearInterval(timer);
      controller.abort();
      window.removeEventListener("online", recover);
      window.removeEventListener("focus", recover);
    };
  }, [api, projectId, linked, follow]);
  const observeOne = useCallback(
    async (intent: MoveIntent, signal: AbortSignal) => {
      let first;
      try {
        first = await api.startLinearMove(intent);
      } catch (error) {
        first = await api.getLinearMove(projectId, intent.requestId).catch(() => null);
        if (!first) throw error;
      }
      return follow(first, signal);
    },
    [api, projectId, follow],
  );
  const observeMove = useCallback(
    async (intent: MoveIntent) => {
      const signal = lifetime.current?.signal;
      if (!signal || signal.aborted) throw new Error("Board is unavailable");
      sequence.current++;
      local.current.add(intent.requestId);
      try {
        const parts = chunks(intent);
        const rows: MoveSnapshot[] = [];
        for (const [index, part] of parts.entries()) {
          let row: MoveSnapshot;
          try {
            row = await observeOne(part, signal);
          } catch (error) {
            if (!rows.length) throw error;
            return merge(
              rows,
              parts.slice(index).flatMap((rest) => rest.issueIds),
            );
          }
          // Interrupted: the batches keep running in the backend.
          if (row.actions.includes("refresh")) return row;
          rows.push(row);
        }
        return rows.length === 1 ? rows[0]! : merge(rows, []);
      } finally {
        local.current.delete(intent.requestId);
      }
    },
    [observeOne],
  );
  const retryMove = async () => {
    const signal = lifetime.current?.signal;
    if (!progress || !signal || signal.aborted) return;
    sequence.current++;
    try {
      const row = await api.retryLinearMove(projectId, progress.operationId, progress.revision);
      await follow(row, signal);
      if (!signal.aborted) refresh();
    } catch (error) {
      toast.error("Could not retry the Linear move", {
        description: error instanceof Error ? error.message : undefined,
      });
      const row = await api.getLinearMove(projectId, progress.requestId).catch(() => null);
      if (row && !signal.aborted) await follow(row, signal).catch(() => undefined);
    }
  };
  return { observeMove, progress: linked ? progress : null, retryMove };
}
