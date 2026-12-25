import { useEffect, useState } from "react";
import type { ListKeptTestResults } from "@orkestrator/protocol/kept-test-results";
import { useScopeApi } from "@/hooks/useScopeBackend";
import * as keptTestResults from "@/lib/backend/kept-test-results";

/**
 * The results kept of an open ticket's deleted builds and Multi Reviews, or
 * null while there are none. A backend that does not know the command keeps
 * none, so a failed read says no more than that. `buildId` is the ticket's
 * build: once it goes with its environment, the results are read again.
 */
export function useKeptTestResults(
  ticket: { id: string; projectId: string } | null | undefined,
  buildId: string | undefined,
  open: boolean,
): ListKeptTestResults | null {
  const api = useScopeApi(keptTestResults.createKeptTestResultsApi, keptTestResults);
  const ticketId = open ? ticket?.id : undefined;
  const projectId = ticket?.projectId;
  const [read, setRead] = useState<{ ticketId: string; kept: ListKeptTestResults } | null>(null);
  useEffect(() => {
    if (!ticketId || !projectId) return;
    let current = true;
    api.listKeptTestResults(projectId, ticketId).then(
      (kept) => {
        if (current) setRead(kept?.results?.length ? { ticketId, kept } : null);
      },
      () => {
        if (current) setRead(null);
      },
    );
    return () => {
      current = false;
    };
  }, [api, buildId, projectId, ticketId]);
  return read && read.ticketId === ticketId ? read.kept : null;
}
