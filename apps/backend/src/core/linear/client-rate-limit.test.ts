import { afterEach, expect, test } from "bun:test";
import { LinearRateLimit, linearGraphql } from "./client.js";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
function answer(response: () => Response) {
  globalThis.fetch = (async () => response()) as unknown as typeof fetch;
}
async function refusal() {
  const error = await linearGraphql("key", "query Q { viewer { id } }").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(LinearRateLimit);
  return error as LinearRateLimit;
}

test("a RATELIMITED GraphQL error on HTTP 200 is a rate limit, not a failed write", async () => {
  const before = Date.now();
  answer(() =>
    Response.json({ errors: [{ message: "Too many", extensions: { code: "RATELIMITED" } }] }),
  );
  const limit = await refusal();
  // No Retry-After: a conservative minute.
  expect(limit.until).toBeGreaterThanOrEqual(before + 60_000);
});

test("Retry-After is read as seconds or as an HTTP date", async () => {
  const at = new Date(Date.now() + 120_000);
  at.setMilliseconds(0);
  answer(() => new Response(null, { status: 429, headers: { "retry-after": at.toUTCString() } }));
  expect((await refusal()).until).toBe(at.getTime());
  const before = Date.now();
  answer(() => new Response(null, { status: 429, headers: { "retry-after": "30" } }));
  const seconds = (await refusal()).until;
  expect(seconds).toBeGreaterThanOrEqual(before + 30_000);
  expect(seconds).toBeLessThan(before + 40_000);
  // A date in the past still waits at least a second.
  const now = Date.now();
  answer(
    () =>
      new Response(null, {
        status: 429,
        headers: { "retry-after": new Date(now - 60_000).toUTCString() },
      }),
  );
  expect((await refusal()).until).toBeGreaterThanOrEqual(now + 1000);
});

test("an extreme Retry-After is capped at one hour", async () => {
  const hour = 60 * 60 * 1000;
  let before = Date.now();
  answer(() => new Response(null, { status: 429, headers: { "retry-after": "999999999" } }));
  let until = (await refusal()).until;
  expect(until).toBeGreaterThanOrEqual(before + hour);
  expect(until).toBeLessThanOrEqual(Date.now() + hour);
  before = Date.now();
  answer(
    () =>
      new Response(null, {
        status: 429,
        headers: { "retry-after": new Date("9999-12-31T00:00:00Z").toUTCString() },
      }),
  );
  until = (await refusal()).until;
  expect(until).toBeGreaterThanOrEqual(before + hour);
  expect(until).toBeLessThanOrEqual(Date.now() + hour);
});
