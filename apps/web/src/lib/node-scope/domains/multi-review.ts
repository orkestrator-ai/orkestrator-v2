/**
 * The `multi-review` domain on a `lib/backend` factory's client (plan item
 * 7007): `multiReview(client).cancel_multi_review({ workflowId })`. See
 * `./domain-api.ts` for the adapter choice.
 */
import type { MultiReviewApi } from "@orkestrator/protocol/contract/domains/multi-review";
import type { BackendClient } from "@/lib/backend/client";
import { lazyDomainApi } from "./lazy-domain-api";

export type { MultiReviewApi } from "@orkestrator/protocol/contract/domains/multi-review";

const loadClient = async () =>
  (await import("@orkestrator/protocol/contract/domains/multi-review")).multiReviewClient;

export function multiReview(client: BackendClient): MultiReviewApi {
  return lazyDomainApi(client, loadClient);
}
