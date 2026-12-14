import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { MoveIntent, MoveSnapshot } from "@orkestrator/protocol/contract/domains/kanban";
import { LINEAR_MOVE_LIMIT } from "@orkestrator/protocol/contract/domains/kanban/linear-order";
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
  /**
   * A whole drop is one backend batch: the backend saves every card before
   * this resolves and moves them all whether or not the board stays open, so
   * its progress and its retry always cover the entire drop.
   */
  const observeMove = useCallback(
    async (intent: MoveIntent) => {
      const signal = lifetime.current?.signal;
      if (!signal || signal.aborted) throw new Error("Board is unavailable");
      if (intent.issueIds.length > LINEAR_MOVE_LIMIT)
        throw new Error(`Move at most ${LINEAR_MOVE_LIMIT} issues at once`);
      sequence.current++;
      local.current.add(intent.requestId);
      try {
        let first;
        try {
          first = await api.startLinearMove(intent);
        } catch (error) {
          first = await api.getLinearMove(projectId, intent.requestId).catch(() => null);
          if (!first) throw error;
        }
        // Interrupted observation returns the running batch; it carries on in the backend.
        return await follow(first, signal);
      } finally {
        local.current.delete(intent.requestId);
      }
    },
    [api, projectId, follow],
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
