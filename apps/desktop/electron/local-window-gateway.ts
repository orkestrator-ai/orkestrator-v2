import { LOCAL_CONNECTION_ID } from "@orkestrator/protocol/connections";
import type { BackendHttpClient } from "./backend-process.js";

/** The part of a local backend client a Local window's gateway uses. */
export type LocalWindowGatewayClient = Pick<
  BackendHttpClient,
  "origin" | "directTransportAuthorization" | "directTransportBlocked"
>;

export interface LocalWindowGatewayOptions {
  /**
   * The Local backend main has attached (`backend` in `main.ts`): set once
   * the start or a service recovery finished, null before then and after a
   * failed start.
   */
  attached: () => LocalWindowGatewayClient | null;
  /**
   * The client the backend process holds now (`backendProcess.currentClient`),
   * which can be a service client still reconnecting before `attached` is set.
   */
  current: () => LocalWindowGatewayClient | null;
}

/**
 * Which local client a Local window's direct gateway transport is handed and
 * held to. `main.ts` uses these for the gateway snapshot and for each window's
 * request hook, so the three rules are tested here rather than only through
 * main:
 *
 * - The snapshot hands a Local document the current client's origin, even
 *   while a service is reconnecting: a document that loads then still gets its
 *   transport, and its requests wait in the cancel rule below.
 * - The bearer comes only from the attached client: nothing that has not
 *   finished starting or recovering is authorized.
 * - Cancellation asks the attached client, else the current one, so a
 *   document handed a reconnecting client's origin is held to that client's
 *   suspended and retired origins.
 */
export function createLocalWindowGateway(options: LocalWindowGatewayOptions): {
  /** `localGatewayBaseUrl` for a document on `connectionId`, if any. */
  baseUrl: (connectionId: string) => string | undefined;
  authorization: (url: string) => string | null;
  blocked: (url: string) => boolean;
} {
  return {
    baseUrl: (connectionId) =>
      connectionId === LOCAL_CONNECTION_ID ? options.current()?.origin : undefined,
    authorization: (url) => options.attached()?.directTransportAuthorization(url) ?? null,
    blocked: (url) =>
      (options.attached() ?? options.current())?.directTransportBlocked(url) ?? false,
  };
}
