import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import type { Page, Request } from "@playwright/test";
import { describeAnswer, recoveryCopyRead, watchRecoveryCopyReads } from "./recovery-copy-reads";

const URL_ = "http://127.0.0.1:51234/__orkestrator/invoke";

function request(body: unknown, options: { gzip?: boolean; url?: string; failure?: string } = {}) {
  const text = Buffer.from(JSON.stringify(body));
  return {
    method: () => "POST",
    url: () => options.url ?? URL_,
    postDataBuffer: () => (options.gzip ? gzipSync(text) : text),
    failure: () => (options.failure ? { errorText: options.failure } : null),
  } as unknown as Request;
}

const listRead = (args: Record<string, unknown> = {}) => ({
  command: "list_recovery_copies",
  args: { environmentId: "env", ...args },
});

const answered = {
  environmentId: "env",
  revision: 7,
  limit: 16,
  copies: [{ reason: "rebuild-source", presence: "present", sizeBytes: null }],
};

/** A page that only relays events and shows texts, matched the way Playwright matches them. */
function fakePage(...shownTexts: string[]) {
  const listeners = new Map<string, (value: unknown) => void>();
  const page = {
    on: (event: string, listener: (value: unknown) => void) => listeners.set(event, listener),
    getByText: (text: string, options: { exact?: boolean } = {}) => ({
      count: async () =>
        shownTexts.filter((shown) =>
          options.exact ? shown === text : shown.toLowerCase().includes(text.toLowerCase()),
        ).length,
    }),
  } as unknown as Page;
  const respond = async (to: Request, status: number, payload: unknown) => {
    listeners.get("response")!({
      request: () => to,
      status: () => status,
      json: async () => payload,
    });
    await Promise.resolve();
    await Promise.resolve();
  };
  return { page, emit: (event: string, value: unknown) => listeners.get(event)!(value), respond };
}

/** The error `explain` throws for an assertion that failed with `original`. */
function explained(reads: ReturnType<typeof watchRecoveryCopyReads>, original: Error) {
  return reads
    .explain("env", () => Promise.reject(original))
    .then(
      () => null,
      (caught: Error) => caught,
    );
}

describe("recoveryCopyRead", () => {
  test("recognises plain and gzip-coded reads, and nothing else", () => {
    expect(recoveryCopyRead(request(listRead()))).toEqual({ environmentId: "env" });
    expect(recoveryCopyRead(request(listRead({ measureSize: true }), { gzip: true }))).toEqual({
      environmentId: "env",
      measureSize: true,
    });
    expect(recoveryCopyRead(request({ command: "get_config", args: {} }))).toBeUndefined();
    expect(
      recoveryCopyRead(request(listRead(), { url: "http://127.0.0.1:51234/other" })),
    ).toBeUndefined();
  });
});

describe("describeAnswer", () => {
  test("tells a list, an empty list and an error apart", () => {
    expect(describeAnswer(200, { result: answered })).toBe(
      "HTTP 200, revision 7, 1 copies: rebuild-source (present, no size)",
    );
    expect(describeAnswer(200, { result: { ...answered, copies: [] } })).toBe(
      "HTTP 200, revision 7, 0 copies",
    );
    expect(describeAnswer(500, { error: "Docker is busy" })).toBe(
      "failed with HTTP 500: Docker is busy",
    );
  });
});

describe("watchRecoveryCopyReads", () => {
  test("a failed assertion says what the reads returned, what was shown and what the backend has", async () => {
    const { page, emit, respond } = fakePage("Recovery copies could not be read");
    const annotations: Array<{ type: string; description?: string }> = [];
    const reads = watchRecoveryCopyReads(page, { annotations }, (async () => answered) as never);
    const lost = request(listRead(), { failure: "net::ERR_NETWORK_CHANGED" });
    const empty = request(listRead());
    for (const sent of [lost, empty, request(listRead({ measureSize: true }))]) {
      emit("request", sent);
    }
    emit("requestfailed", lost);
    await respond(empty, 200, { result: { ...answered, copies: [] } });
    const original = new Error("expected to be visible");
    const error = await explained(reads, original);
    expect(error?.cause).toBe(original);
    expect(error?.message).toContain("expected to be visible");
    expect(error?.message).toMatch(/list read at \+\d+ ms: failed: net::ERR_NETWORK_CHANGED after/);
    expect(error?.message).toContain("HTTP 200, revision 7, 0 copies after");
    expect(error?.message).toMatch(/sizes read at \+\d+ ms: no answer after/);
    expect(error?.message).toContain("The page showed: the failure notice\n");
    expect(error?.message).toContain("The backend answers now: HTTP 200, revision 7, 1 copies");
    expect(annotations).toHaveLength(1);
    expect(annotations[0]?.description).toContain("net::ERR_NETWORK_CHANGED");
  });

  test("a list shown with its out-of-date warning is not reported as the failure notice", async () => {
    const { page } = fakePage(
      "Recovery copies",
      "The recovery copies could not be read again. This list may be out of date.",
    );
    const reads = watchRecoveryCopyReads(
      page,
      { annotations: [] },
      (async () => answered) as never,
    );
    const error = await explained(reads, new Error("expected to be visible"));
    expect(error?.message).toContain("The page showed: the list and the out-of-date warning\n");
  });

  test("a backend or a page that never answers does not hold back the failure", async () => {
    const never = () => new Promise<never>(() => undefined);
    const { page, emit } = fakePage();
    page.getByText = (() => ({ count: never })) as never;
    const annotations: Array<{ type: string; description?: string }> = [];
    let annotatedBeforeBackend = 0;
    const readBackend = () => {
      annotatedBeforeBackend = annotations.length;
      return never();
    };
    const reads = watchRecoveryCopyReads(page, { annotations }, readBackend as never, 20);
    const lost = request(listRead(), { failure: "net::ERR_NETWORK_CHANGED" });
    emit("request", lost);
    emit("requestfailed", lost);
    const original = new Error("expected to be visible");
    const error = await explained(reads, original);
    expect(error?.cause).toBe(original);
    expect(error?.message).toContain("expected to be visible");
    expect(error?.message).toContain("failed: net::ERR_NETWORK_CHANGED after");
    expect(error?.message).toContain("The page showed: unknown (the page did not answer)");
    expect(error?.message).toContain("The backend answers now: failed: no answer within 20 ms");
    expect(annotatedBeforeBackend).toBe(1);
  });

  test("a passing assertion notes only a read that failed", async () => {
    const { page, emit, respond } = fakePage();
    const annotations: Array<{ type: string; description?: string }> = [];
    const reads = watchRecoveryCopyReads(page, { annotations });
    const good = request(listRead());
    emit("request", good);
    await respond(good, 200, { result: answered });
    await reads.explain("env", async () => undefined);
    expect(annotations).toEqual([]);

    const lost = request(listRead(), { failure: "net::ERR_NETWORK_CHANGED" });
    emit("request", lost);
    emit("requestfailed", lost);
    await reads.explain("env", async () => undefined);
    expect(annotations).toHaveLength(1);
    expect(annotations[0]?.description).toContain("net::ERR_NETWORK_CHANGED");
  });
});
