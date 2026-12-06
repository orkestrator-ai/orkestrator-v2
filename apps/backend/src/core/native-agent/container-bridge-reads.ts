/**
 * The native-agent side of reusing a checked container bridge connection for
 * reads (efficiency report T-1, `container-bridge-connection-memo.ts`).
 */

/**
 * A `fetch` for a container bridge's provider that reports a request the
 * bridge failed: a connection error, a 5xx response, or a 401 (the bridge
 * was replaced and its token changed). The report clears the remembered connection, so the
 * next read runs the full start check and finds the bridge now serving.
 *
 * A request its own caller aborted says nothing about the bridge and is not
 * reported. Resolves `globalThis.fetch` per call, as the provider's default
 * does, so a test's substitute is honoured.
 */
export function fetchReportingBridgeFailures(onFailure: () => void): typeof fetch {
  const reporting = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let response: Response;
    try {
      response = await globalThis.fetch(input, init);
    } catch (error) {
      if (!init?.signal?.aborted) onFailure();
      throw error;
    }
    if (!init?.signal?.aborted && (response.status === 401 || response.status >= 500)) onFailure();
    return response;
  };
  return Object.assign(reporting, {
    preconnect: (url: string | URL) => globalThis.fetch.preconnect?.(url),
  }) as typeof fetch;
}
