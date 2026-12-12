/**
 * Same-tick read batching for one node transport (network-bytes 2037). Calls
 * marked batchable are queued until the current task ends and sent as one
 * `{ batch }` invoke; a lone call goes alone. The queue is bounded by count
 * and bytes. An entry answered `single` is sent alone; a batch refused whole
 * (other than 401) is sent call by call and batching waits for the next
 * hello. An aborted call is rejected at once without failing the others.
 */
import { GatewayHttpError } from "@/lib/native/gateway-http-error";
import {
  MAX_INVOKE_BATCH_BODY_BYTES,
  MAX_INVOKE_BATCH_ENTRIES,
  MAX_INVOKE_BATCH_ENTRY_BYTES,
  isInvokeBatchFailure,
  isInvokeBatchSingle,
  parseInvokeBatchAnswer,
} from "@orkestrator/protocol/invoke-batch";

/** One queued call: its encoded single-invoke body and how to answer it. */
interface QueuedCall {
  readonly body: string;
  readonly bytes: number;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
  stopAbort: () => void;
}

export interface InvokeBatcherOptions {
  /** POSTs an invoke body (single or batch) and answers the raw response. */
  post(body: string): Promise<Response>;
  /** Reads a gateway response the way a single invoke does: throws on a failure status. */
  readResponse<T>(response: Response, fallback: string): Promise<T>;
  /** Sends one call alone, as a single invoke with its own signal. */
  sendSingle(body: string, signal: AbortSignal | undefined): Promise<unknown>;
  /** Called when the gateway refused a batch whole, so batching stops until the next hello. */
  refused(): void;
  /** Schedules the flush once the current task ends; answers a cancel. */
  schedule?: (flush: () => void) => () => void;
}

const encoder = new TextEncoder();

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function defaultSchedule(flush: () => void): () => void {
  const timer = setTimeout(flush, 0);
  return () => clearTimeout(timer);
}

export class InvokeBatcher {
  private queue: QueuedCall[] = [];
  private queuedBytes = 0;
  private cancelFlush: (() => void) | null = null;
  private disposed = false;
  private readonly schedule: (flush: () => void) => () => void;

  constructor(private readonly options: InvokeBatcherOptions) {
    this.schedule = options.schedule ?? defaultSchedule;
  }

  /**
   * Queues one call's single-invoke body (`{ command, args, …envelope }`).
   * Answers `null` when the call is too large to batch; the caller sends it
   * alone.
   */
  enqueue(body: string, signal?: AbortSignal): Promise<unknown> | null {
    if (this.disposed) return null;
    // A UTF-16 unit is at most three UTF-8 bytes: skip encoding a small body.
    const bytes =
      body.length * 3 <= MAX_INVOKE_BATCH_ENTRY_BYTES
        ? body.length * 3
        : encoder.encode(body).byteLength;
    if (bytes > MAX_INVOKE_BATCH_ENTRY_BYTES) return null;
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (
      this.queue.length >= MAX_INVOKE_BATCH_ENTRIES ||
      this.queuedBytes + bytes + 1 > MAX_INVOKE_BATCH_BODY_BYTES
    ) {
      this.flush();
    }
    return new Promise<unknown>((resolve, reject) => {
      const call: QueuedCall = {
        body,
        bytes,
        signal,
        resolve,
        reject,
        settled: false,
        stopAbort: () => undefined,
      };
      if (signal) {
        const onAbort = () => {
          const index = this.queue.indexOf(call);
          if (index >= 0) {
            this.queue.splice(index, 1);
            this.queuedBytes -= call.bytes + 1;
          }
          this.settle(call, () => reject(abortReason(signal)));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        call.stopAbort = () => signal.removeEventListener("abort", onAbort);
      }
      this.queue.push(call);
      this.queuedBytes += bytes + 1;
      this.cancelFlush ??= this.schedule(() => {
        this.cancelFlush = null;
        this.flush();
      });
    });
  }

  /** Sends what is queued now. */
  flush(): void {
    this.cancelFlush?.();
    this.cancelFlush = null;
    const calls = this.queue;
    this.queue = [];
    this.queuedBytes = 0;
    if (calls.length === 0) return;
    if (calls.length === 1) {
      this.sendAlone(calls[0]!);
      return;
    }
    void this.sendBatch(calls);
  }

  /** Rejects every queued call; calls already sent still answer. */
  dispose(reason: unknown): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelFlush?.();
    this.cancelFlush = null;
    const calls = this.queue;
    this.queue = [];
    this.queuedBytes = 0;
    for (const call of calls) this.settle(call, () => call.reject(reason));
  }

  private settle(call: QueuedCall, answer: () => void): void {
    if (call.settled) return;
    call.settled = true;
    call.stopAbort();
    answer();
  }

  private sendAlone(call: QueuedCall): void {
    if (call.settled) return;
    this.options.sendSingle(call.body, call.signal).then(
      (value) => this.settle(call, () => call.resolve(value)),
      (error: unknown) => this.settle(call, () => call.reject(error)),
    );
  }

  private async sendBatch(calls: QueuedCall[]): Promise<void> {
    const body = `{"batch":[${calls.map((call) => call.body).join(",")}]}`;
    let response: Response;
    try {
      response = await this.options.post(body);
    } catch (error) {
      for (const call of calls) this.settle(call, () => call.reject(error));
      return;
    }
    if (response.status === 401) {
      // The single path's handling: the credential lapsed for every call.
      let error: unknown;
      try {
        await this.options.readResponse(response, "Gateway command failed");
        error = new GatewayHttpError(401, "Gateway command failed with HTTP 401");
      } catch (caught) {
        error = caught;
      }
      for (const call of calls) this.settle(call, () => call.reject(error));
      return;
    }
    let answers: ReturnType<typeof parseInvokeBatchAnswer> = null;
    if (response.ok) {
      answers = parseInvokeBatchAnswer(await response.json().catch(() => null), calls.length);
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
    if (!answers) {
      // Refused whole (an older relay, a body it would not take): every call
      // goes alone, and batching waits for the next hello.
      this.options.refused();
      for (const call of calls) this.sendAlone(call);
      return;
    }
    for (const [index, answer] of answers.entries()) {
      const call = calls[index]!;
      if (isInvokeBatchSingle(answer)) {
        this.sendAlone(call);
      } else if (isInvokeBatchFailure(answer)) {
        const { status, ...payload } = answer;
        this.settle(call, () =>
          call.reject(new GatewayHttpError(status, answer.error, payload as unknown)),
        );
      } else {
        this.settle(call, () => call.resolve((answer as { result?: unknown }).result));
      }
    }
  }
}
