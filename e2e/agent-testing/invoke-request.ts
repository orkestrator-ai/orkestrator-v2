import { gunzipSync } from "node:zlib";
import type { Request, Response } from "@playwright/test";

/**
 * A gateway command's request body, as the page sent it: `{ command, args }`,
 * or `{ batch }` for reads that share one request.
 *
 * Use it instead of Playwright's `request.postDataJSON()`, which throws on a
 * body the renderer compressed. A body of 16 KiB or more goes gzip-coded
 * (`gzipInvokeBody` in `node-transport.ts`), so a spec that reads every
 * command fails only once a case sends something large, such as an imported
 * graph.
 */
// The shape depends on the command, exactly as with `postDataJSON()`.
// oxlint-disable-next-line typescript/no-explicit-any
export function invokeRequestBody<Body = any>(
  request: Pick<Request, "postDataBuffer">,
): Body | null {
  const body = request.postDataBuffer();
  if (!body) return null;
  // gzip's magic number; no JSON text starts with it.
  const coded = body[0] === 0x1f && body[1] === 0x8b;
  return JSON.parse((coded ? gunzipSync(body) : body).toString("utf8")) as Body;
}

/**
 * What the gateway answered `command` in this response, sent alone or as one
 * entry of a batch, or `undefined` when the request did not carry it, it
 * failed, or the gateway asked for it to be sent alone. Reads such as
 * `get_config` usually share a request with others, so waiting for a request
 * of their own can wait for ever.
 */
export async function invokeResultOf<Result>(
  response: Pick<Response, "url" | "ok" | "json"> & {
    request(): Pick<Request, "postDataBuffer">;
  },
  command: string,
): Promise<Result | undefined> {
  if (!response.url().endsWith("/__orkestrator/invoke")) return undefined;
  const body = invokeRequestBody<{ command?: string; batch?: Array<{ command?: string }> }>(
    response.request(),
  );
  const index = (body?.batch ?? [body]).findIndex((call) => call?.command === command);
  if (index === -1 || !response.ok()) return undefined;
  const answer = (await response.json()) as { result?: Result; results?: { result?: Result }[] };
  return body?.batch ? answer.results?.[index]?.result : answer.result;
}
