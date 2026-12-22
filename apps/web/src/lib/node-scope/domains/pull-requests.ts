/**
 * The `pull-requests` domain on a `lib/backend` factory's client (plan item
 * 7006): `pullRequests(client).get_github_pull_request({ owner, repo,
 * number })`. See `./domain-api.ts` for the adapter choice: a node that
 * advertises `pull-requests` gets version 1 (the envelope travels with the
 * call, results are decoded with the command's schema); any other node, or a
 * client without negotiation, gets version 0, today's call.
 * `lib/backend/github-pull-requests.ts`, `lib/backend/config-integrations.ts`
 * and `lib/backend/files-sessions.ts` call it.
 */
import type { PullRequestsApi } from "@orkestrator/protocol/contract/domains/pull-requests";
import type { BackendClient } from "@/lib/backend/client";
import { lazyDomainApi } from "./lazy-domain-api";

export type { PullRequestsApi } from "@orkestrator/protocol/contract/domains/pull-requests";

// The shell needs only this binding; the contract loads with the first call.
const loadClient = async () =>
  (await import("@orkestrator/protocol/contract/domains/pull-requests")).pullRequestsClient;

export function pullRequests(client: BackendClient): PullRequestsApi {
  return lazyDomainApi(client, loadClient);
}
