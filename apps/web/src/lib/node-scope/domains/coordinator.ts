/**
 * The `coordinator` domain on a `lib/backend` factory's client (plan item 7009):
 * `coordinatorApi(client).<command>(args)`. See `./domain-api.ts` for the adapter
 * choice (version 1 with the envelope for a node that advertises the domain,
 * today's untyped call otherwise).
 */
import type { CoordinatorApi } from "@orkestrator/protocol/contract/domains/coordinator";
import type { BackendClient } from "@/lib/backend/client";
import { lazyDomainApi } from "./lazy-domain-api";

export type { CoordinatorApi } from "@orkestrator/protocol/contract/domains/coordinator";

// The shell needs only this binding; the contract loads with the first call.
const loadClient = async () =>
  (await import("@orkestrator/protocol/contract/domains/coordinator")).coordinatorClient;

export function coordinatorApi(client: BackendClient): CoordinatorApi {
  return lazyDomainApi(client, loadClient);
}
