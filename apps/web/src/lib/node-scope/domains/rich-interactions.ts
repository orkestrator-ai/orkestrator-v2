/**
 * The `rich-interactions` domain on a `lib/backend` factory's client:
 * `richInteractions(client)().rich_interaction_submit({...})`. The adapter is
 * picked per call from the node's negotiated `domains` (`domainApi`).
 */
import type { RichInteractionsApi } from "@orkestrator/protocol/contract/domains/rich-interactions";
import type { BackendClient } from "@/lib/backend/client";
import { lazyDomainApi } from "./lazy-domain-api";

export type { RichInteractionsApi } from "@orkestrator/protocol/contract/domains/rich-interactions";

// The interaction kinds' schemas load with the first interaction call, not
// with the shell (plan item 2003).
const loadRichInteractionsClient = async () =>
  (await import("@orkestrator/protocol/contract/domains/rich-interactions")).richInteractionsClient;

export function richInteractions(client: BackendClient): () => RichInteractionsApi {
  const api = lazyDomainApi(client, loadRichInteractionsClient);
  return () => api;
}
