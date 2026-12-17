/**
 * Transcript artifact and media commands are first used by a transcript.
 * Load their schemas on demand and select the node's negotiated adapter at
 * call time, including after a reconnect.
 */
import type { TranscriptsApi } from "@orkestrator/protocol/contract/domains/transcripts";
import type { BackendClient } from "@/lib/backend/client";
import { lazyDomainApi } from "./lazy-domain-api";

export type { TranscriptsApi } from "@orkestrator/protocol/contract/domains/transcripts";

const loadTranscriptsClient = async () =>
  (await import("@orkestrator/protocol/contract/domains/transcripts")).transcriptsClient;

export function transcripts(client: BackendClient): TranscriptsApi {
  return lazyDomainApi(client, loadTranscriptsClient);
}
