/**
 * The `files` domain on a `lib/backend` factory's client (plan item 7002):
 * `files(client).read_local_file({ worktreePath, filePath })`. See
 * `./domain-api.ts` for the adapter choice.
 */
import type { FilesApi } from "@orkestrator/protocol/contract/domains/files";
import type { BackendClient } from "@/lib/backend/client";
import { lazyDomainApi } from "./lazy-domain-api";

export type { FilesApi } from "@orkestrator/protocol/contract/domains/files";

const loadClient = async () =>
  (await import("@orkestrator/protocol/contract/domains/files")).filesClient;

export function files(client: BackendClient): FilesApi {
  return lazyDomainApi(client, loadClient);
}
