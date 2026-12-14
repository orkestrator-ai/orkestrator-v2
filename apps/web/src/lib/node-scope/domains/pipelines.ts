/**
 * The `pipelines` domain on a `lib/backend` factory's client (plan item 7007):
 * `pipelines(client).pause_build_pipeline({ pipelineId })`. See
 * `./domain-api.ts` for the adapter choice: a node that advertises the domain
 * gets the negotiated version (envelope, decoded results), any other node today's call by
 * name.
 */
import type { PipelinesApi } from "@orkestrator/protocol/contract/domains/pipelines";
import type { BackendClient } from "@/lib/backend/client";
import { lazyDomainApi } from "./lazy-domain-api";

export type { PipelinesApi } from "@orkestrator/protocol/contract/domains/pipelines";

const loadClient = async () =>
  (await import("@orkestrator/protocol/contract/domains/pipelines")).pipelinesClient;

export function pipelines(client: BackendClient): PipelinesApi {
  return lazyDomainApi(client, loadClient);
}
