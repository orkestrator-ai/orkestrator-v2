import { gunzipSync } from "node:zlib";
import type { Page, Request, TestInfo } from "@playwright/test";
import type { RecoveryCopyList } from "@orkestrator/protocol/container-recovery";
import { invoke } from "./container-wiring-support";

/**
 * What the page's `list_recovery_copies` reads returned, for the rebuild spec
 * (flake case 0953). A missing copy on the page can mean a read that failed,
 * one that came back empty or one that never ended, and the page alone cannot
 * tell them apart. Only counts, reasons, statuses and error text are kept.
 */

const INVOKE_PATH = "/__orkestrator/invoke";
const COMMAND = "list_recovery_copies";
const ANNOTATION = "recovery-copy-reads";
const MAX_READS = 50;
const MAX_ERROR_LENGTH = 300;
/**
 * The longest a failure report waits for the page's state, and then for the
 * backend. Either may be what stopped answering, and the failed assertion must
 * still be reported within the test's own budget.
 */
const PROBE_TIMEOUT_MS = 15_000;

/** Settles with `work`, or rejects after `timeoutMs` when it has not ended. */
async function within<T>(timeoutMs: number, work: Promise<T>): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => expired.reject(new Error(`no answer within ${timeoutMs} ms`)),
    timeoutMs,
  );
  try {
    return await Promise.race([work, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** The arguments of a recovery copy read, or `undefined` for any other request. */
export function recoveryCopyRead(
  request: Pick<Request, "method" | "url" | "postDataBuffer">,
): Record<string, unknown> | undefined {
  if (request.method() !== "POST" || !URL.canParse(request.url())) return undefined;
  if (!new URL(request.url()).pathname.endsWith(INVOKE_PATH)) return undefined;
  try {
    const raw = request.postDataBuffer();
    if (!raw) return undefined;
    // The page sends its command bodies gzip-coded when the gateway takes them.
    const text = (raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw).toString("utf8");
    const body = JSON.parse(text) as { command?: unknown; args?: Record<string, unknown> };
    return body.command === COMMAND ? (body.args ?? {}) : undefined;
  } catch {
    return undefined;
  }
}

/** One answer in words: the copies it held, or the error it carried. */
export function describeAnswer(status: number, payload: unknown): string {
  const { result, error } = (payload ?? {}) as {
    result?: Partial<RecoveryCopyList>;
    error?: unknown;
  };
  if (status !== 200 || error !== undefined) {
    return `failed with HTTP ${status}: ${String(error ?? "no error text").slice(0, MAX_ERROR_LENGTH)}`;
  }
  if (!Array.isArray(result?.copies)) return `HTTP ${status} without a list`;
  const copies = result.copies.map(
    (copy) => `${copy.reason} (${copy.presence}, ${copy.sizeBytes === null ? "no size" : "sized"})`,
  );
  return `HTTP ${status}, revision ${result.revision}, ${copies.length} copies${copies.length > 0 ? `: ${copies.join(", ")}` : ""}`;
}

interface PageRead {
  readonly kind: "list" | "sizes";
  readonly startedAt: number;
  outcome: string | null;
  failed: boolean;
}

export interface RecoveryCopyReads {
  /** One line per read since the watch started, unanswered ones included. */
  lines(): string[];
  /**
   * Runs an assertion about the shown copies. When it fails, the error also
   * says what every read returned, what the page showed and what the backend
   * answers now. The page's part is also annotated before the backend is
   * asked. The assertion itself is not changed or repeated.
   */
  explain(environmentId: string, assertion: () => Promise<void>): Promise<void>;
}

export function watchRecoveryCopyReads(
  page: Page,
  testInfo: Pick<TestInfo, "annotations">,
  readBackend: typeof invoke = invoke,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
): RecoveryCopyReads {
  const watchedSince = Date.now();
  const reads = new Map<Request, PageRead>();
  const settle = (request: Request, outcome: string, failed: boolean) => {
    const read = reads.get(request);
    if (!read || read.outcome !== null) return;
    read.outcome = `${outcome} after ${Date.now() - read.startedAt} ms`;
    read.failed = failed;
  };
  page.on("request", (request) => {
    const args = recoveryCopyRead(request);
    if (!args || reads.size >= MAX_READS) return;
    reads.set(request, {
      kind: args.measureSize === true ? "sizes" : "list",
      startedAt: Date.now(),
      outcome: null,
      failed: false,
    });
  });
  page.on("requestfailed", (request) =>
    settle(request, `failed: ${request.failure()?.errorText ?? "unknown error"}`, true),
  );
  page.on("response", (response) => {
    const request = response.request();
    if (!reads.has(request)) return;
    void response.json().then(
      (payload: unknown) => {
        const outcome = describeAnswer(response.status(), payload);
        settle(request, outcome, response.status() !== 200);
      },
      () => settle(request, `HTTP ${response.status()} with an unreadable body`, true),
    );
  });

  const lines = () =>
    [...reads.values()].map(
      (read) =>
        `${read.kind} read at +${read.startedAt - watchedSince} ms: ${read.outcome ?? `no answer after ${Date.now() - read.startedAt} ms`}`,
    );

  // Every state on the page is named: a list can be shown with the warning
  // that a later read failed. The texts match exactly, because that warning
  // contains the failure notice's text.
  const shown = async () => {
    const states = [
      ["the failure notice", "Recovery copies could not be read"],
      ["Checking recovery copies…", "Checking recovery copies…"],
      ["the list", "Recovery copies"],
      [
        "the out-of-date warning",
        "The recovery copies could not be read again. This list may be out of date.",
      ],
    ] as const;
    const found: string[] = [];
    for (const [name, text] of states) {
      if ((await page.getByText(text, { exact: true }).count()) > 0) found.push(name);
    }
    return found.length > 0
      ? found.join(" and ")
      : "none of the list, the failure notice and Checking recovery copies…";
  };

  const backendAnswer = async (environmentId: string) => {
    const startedAt = Date.now();
    const answer = await within(
      probeTimeoutMs,
      readBackend<RecoveryCopyList>(COMMAND, { environmentId }, { timeoutMs: probeTimeoutMs }),
    ).then(
      (result) => describeAnswer(200, { result }),
      (error: unknown) =>
        `failed: ${(error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH)}`,
    );
    return `${answer} after ${Date.now() - startedAt} ms`;
  };

  return {
    lines,
    explain: async (environmentId, assertion) => {
      try {
        await assertion();
      } catch (error) {
        const pageReport = [
          "Recovery copy reads of the page:",
          ...(reads.size > 0 ? lines() : ["none was sent"]).map((line) => `- ${line}`),
          `The page showed: ${await within(probeTimeoutMs, shown()).catch(() => "unknown (the page did not answer)")}`,
        ].join("\n");
        testInfo.annotations.push({ type: ANNOTATION, description: pageReport });
        const report = `${pageReport}\nThe backend answers now: ${await backendAnswer(environmentId)}`;
        throw new Error(`${error instanceof Error ? error.message : String(error)}\n\n${report}`, {
          cause: error,
        });
      }
      // A read the page recovered from is still worth seeing in a passing run.
      if ([...reads.values()].some((read) => read.failed)) {
        testInfo.annotations.push({
          type: ANNOTATION,
          description: lines().join("\n"),
        });
      }
    },
  };
}
