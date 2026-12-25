import { useEffect, useState } from "react";
import type { ListKeptTestResults } from "@orkestrator/protocol/kept-test-results";
import { useScopeApi } from "@/hooks/useScopeBackend";
import * as keptTestResults from "@/lib/backend/kept-test-results";

export interface KeptTests {
  kept: ListKeptTestResults;
  /** Reads the page before the oldest result shown; there is one while `kept.nextBefore` is set. */
  loadEarlier: () => void;
  loadingEarlier: boolean;
  earlierFailed: boolean;
}

interface Read {
  ticketId: string;
  kept: ListKeptTestResults;
  earlier: "idle" | "loading" | "failed";
}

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
): KeptTests | null {
  const api = useScopeApi(keptTestResults.createKeptTestResultsApi, keptTestResults);
  const ticketId = open ? ticket?.id : undefined;
  const projectId = ticket?.projectId;
  const [read, setRead] = useState<Read | null>(null);
  useEffect(() => {
    if (!ticketId || !projectId) return;
    let current = true;
    api.listKeptTestResults(projectId, ticketId).then(
      (kept) => {
        if (current) setRead(kept?.results?.length ? { ticketId, kept, earlier: "idle" } : null);
      },
      () => {
        if (current) setRead(null);
      },
    );
    return () => {
      current = false;
    };
  }, [api, buildId, projectId, ticketId]);
  if (!read || read.ticketId !== ticketId) return null;

  const loadEarlier = () => {
    const before = read.kept.nextBefore;
    if (!projectId || !before || read.earlier === "loading") return;
    const asked: Read = { ...read, earlier: "loading" };
    setRead(asked);
    // A newer read of the ticket replaces this one, and then its answer is dropped.
    const settle = (next: Read) => setRead((now) => (now === asked ? next : now));
    api.listKeptTestResults(projectId, read.ticketId, before).then(
      (page) =>
        settle({
          ...read,
          kept: { ...page, results: [...read.kept.results, ...page.results] },
          earlier: "idle",
        }),
      () => settle({ ...read, earlier: "failed" }),
    );
  };
  return {
    kept: read.kept,
    loadEarlier,
    loadingEarlier: read.earlier === "loading",
    earlierFailed: read.earlier === "failed",
  };
}
