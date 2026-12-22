import { useCallback, useEffect, useState } from "react";
import type { BackendId } from "@orkestrator/protocol/federation";
import type {
  RemoteAccessView,
  RemoteAccessChange,
} from "@orkestrator/protocol/contract/domains/nodes";
import { remoteAccessApi } from "./portal-store";

type Change = Omit<RemoteAccessChange, "nodeId">;
/** What the user asked for, and why the backend refused it when it said so. */
export type RemoteAccessFailure = Pick<Change, "action" | "id"> & { reason?: string };

/** The backend's own words. A `TypeError` is a lost connection, not an answer. */
function refusal(error: unknown): string | undefined {
  if (!(error instanceof Error) || error instanceof TypeError) return undefined;
  return error.message.slice(0, 300) || undefined;
}

// A missed notification, remount or second window always recovers the current
// queue. Never retry a decision or save after an unknown outcome.
export function useRemoteAccess(machine?: BackendId, pendingOnly = false) {
  const [view, setView] = useState<RemoteAccessView>();
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  /** The change that could not be confirmed, until the user acts again. */
  const [failure, setFailure] = useState<RemoteAccessFailure | null>(null);
  const reread = useCallback(() => setRevision((n) => n + 1), []);
  const refresh = useCallback(() => {
    setFailure(null);
    reread();
  }, [reread]);
  useEffect(() => {
    if (saving) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const result = await remoteAccessApi(machine).get_remote_access({ pendingOnly });
        if (!result || !Array.isArray(result.sessions) || (machine && result.nodeId !== machine))
          throw new Error();
        if (live) {
          setView(result);
          setError(false);
        }
      } catch {
        if (live) setError(true);
      } finally {
        if (live) timer = setTimeout(read, 3000);
      }
    }
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [machine, pendingOnly, saving, revision]);
  const change = async (update: Change) => {
    if (!view || saving) return;
    setSaving(true);
    setFailure(null);
    try {
      await remoteAccessApi(machine).manage_remote_access({ ...update, nodeId: view.nodeId });
      if (pendingOnly) setView(undefined);
    } catch (error) {
      setFailure({ action: update.action, id: update.id, reason: refusal(error) });
    } finally {
      setSaving(false);
      reread();
    }
  };
  return { view, error, saving, change, refresh, failure };
}
