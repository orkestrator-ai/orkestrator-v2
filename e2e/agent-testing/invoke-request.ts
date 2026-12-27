import { gunzipSync } from "node:zlib";
import type { Request } from "@playwright/test";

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
