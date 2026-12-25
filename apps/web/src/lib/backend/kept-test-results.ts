/**
 * What a ticket's tests gave once their environment is gone
 * (`list_kept_test_results`). Its own file, outside the `@/lib/backend`
 * barrel, because only an open ticket reads it.
 */
import type { ListKeptTestResults } from "@orkestrator/protocol/kept-test-results";
import { pipelines } from "@/lib/node-scope/domains/pipelines";
import { commandBackendClient, type BackendClient } from "./client";

export function createKeptTestResultsApi(client: BackendClient) {
  /** `before` is the `nextBefore` of the page read last. */
  function listKeptTestResults(
    projectId: string,
    ticketId: string,
    before?: string,
  ): Promise<ListKeptTestResults> {
    return pipelines(client).list_kept_test_results({
      projectId,
      ticketId,
      ...(before === undefined ? {} : { before }),
    });
  }

  return { listKeptTestResults };
}

export type KeptTestResultsApi = ReturnType<typeof createKeptTestResultsApi>;

/** The window's command-scope binding (the counted shim, plan item 3002). */
export const { listKeptTestResults } = createKeptTestResultsApi(commandBackendClient);
