/**
 * The `graphs` domain on a `lib/backend` factory's client (plan item 7007):
 * `graphs(client).graph_run_get({ runId })`. See `./domain-api.ts` for the
 * adapter choice. The machine-aware graph functions aim the client first
 * (`graphsOn`), so a call routed to another machine, or to the command node
 * over the portal, carries no negotiated range and goes unnegotiated: today's
 * call by name.
 */
import type { GraphsApi } from "@orkestrator/protocol/contract/domains/graphs";
import type { AccountMachine, BackendClient } from "@/lib/backend/client";
import { lazyDomainApi } from "./lazy-domain-api";
import { machineBackendClient } from "@/lib/backend/client";

export type { GraphsApi } from "@orkestrator/protocol/contract/domains/graphs";

// The graph contract (schemas for templates, runs and compile results) is the
// largest single domain, and first paint makes no graph call (plan item 2003).
const loadGraphsClient = async () =>
  (await import("@orkestrator/protocol/contract/domains/graphs")).graphsClient;

export function graphs(client: BackendClient): GraphsApi {
  return lazyDomainApi(client, loadGraphsClient);
}

/** The `graphs` API on `machine` (`AccountMachine`; `undefined` is `client`'s own node). */
export function graphsOn(client: BackendClient, machine: AccountMachine): GraphsApi {
  return graphs(machineBackendClient(client, machine));
}
