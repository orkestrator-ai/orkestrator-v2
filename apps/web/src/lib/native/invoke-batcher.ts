/**
 * Read batching and joining for one node transport (network-bytes 2037,
 * ork-1175). Calls marked batchable are queued for a short window and sent as
 * one `{ batch }` invoke; a lone call goes alone. The queue is bounded by
 * count and bytes. An entry answered `single` is sent alone; a batch refused
 * whole (other than 401) is sent call by call and batching waits for the next
 * hello.
 *
 * Identical calls share one entry. A call also joins an identical read already
 * on its way, but only while nothing has happened that could make that answer
 * older than the caller expects: `fence` ends joining for every read already
 * sent, and the transport calls it when a command of this client completes,
 * when an event arrives, and when a push frame relayed on another node's
 * stream names this one (`endReadJoining`). An aborted caller is rejected at once without failing
 * the others; a read sent alone is cancelled once every caller has gone.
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

/** A read sent this long ago is not joined, whatever happened since. */
const JOIN_MAX_AGE_MS = 2_000;

/** One component waiting for a read. */
interface Waiter {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  stopAbort: () => void;
}

/** One read: its encoded single-invoke body and everyone waiting for it. */
interface QueuedCall {
  readonly body: string;
  readonly bytes: number;
  readonly waiters: Set<Waiter>;
  /** Cancels a request sent for this read alone, once nobody waits for it. */
  readonly cancel: AbortController;
  sentAt: number | null;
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
  /** How long to collect reads before sending them; read once per batch. */
  windowMs?: () => number;
}

const encoder = new TextEncoder();

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

export class InvokeBatcher {
  private queue: QueuedCall[] = [];
  private queuedBytes = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  /** Reads a new identical call may still share: queued, or sent and unfenced. */
  private readonly joinable = new Map<string, QueuedCall>();

  constructor(private readonly options: InvokeBatcherOptions) {}

  /**
   * Queues one call's single-invoke body (`{ command, args, …envelope }`).
   * Answers `null` when the call is too large to batch; the caller sends it
   * alone.
   */
  enqueue(body: string, signal?: AbortSignal): Promise<unknown> | null {
    if (this.disposed) return null;
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    const shared = this.joinable.get(body);
    if (shared) {
      if (shared.sentAt === null || Date.now() - shared.sentAt <= JOIN_MAX_AGE_MS) {
        return this.wait(shared, signal);
      }
      this.joinable.delete(body);
    }
    // A UTF-16 unit is at most three UTF-8 bytes: skip encoding a small body.
    const bytes =
      body.length * 3 <= MAX_INVOKE_BATCH_ENTRY_BYTES
        ? body.length * 3
        : encoder.encode(body).byteLength;
    if (bytes > MAX_INVOKE_BATCH_ENTRY_BYTES) return null;
    if (
      this.queue.length >= MAX_INVOKE_BATCH_ENTRIES ||
      this.queuedBytes + bytes + 1 > MAX_INVOKE_BATCH_BODY_BYTES
    ) {
      this.flush();
    }
    const call: QueuedCall = {
      body,
      bytes,
      waiters: new Set(),
      cancel: new AbortController(),
      sentAt: null,
    };
    this.queue.push(call);
    this.queuedBytes += bytes + 1;
    this.joinable.set(body, call);
    this.flushTimer ??= setTimeout(() => this.flush(), this.options.windowMs?.() ?? 0);
    return this.wait(call, signal);
  }

  /** Ends joining for every read already sent: its answer may now be too old. */
  fence(): void {
    for (const [body, call] of this.joinable) {
      if (call.sentAt !== null) this.joinable.delete(body);
    }
  }

  /** Sends what is queued now. */
  flush(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const calls = this.queue;
    this.queue = [];
    this.queuedBytes = 0;
    if (calls.length === 0) return;
    const now = Date.now();
    for (const call of calls) call.sentAt = now;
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
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const calls = this.queue;
    this.queue = [];
    this.queuedBytes = 0;
    for (const call of calls) this.fail(call, reason);
    this.joinable.clear();
  }

  private wait(call: QueuedCall, signal: AbortSignal | undefined): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, stopAbort: () => undefined };
      call.waiters.add(waiter);
      if (!signal) return;
      const onAbort = () => {
        call.waiters.delete(waiter);
        if (call.waiters.size === 0) this.abandon(call);
        reject(abortReason(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      waiter.stopAbort = () => signal.removeEventListener("abort", onAbort);
    });
  }

  /** Nobody waits for this read any more. */
  private abandon(call: QueuedCall): void {
    this.forget(call);
    const index = this.queue.indexOf(call);
    if (index >= 0) {
      this.queue.splice(index, 1);
      this.queuedBytes -= call.bytes + 1;
    }
    call.cancel.abort();
  }

  private forget(call: QueuedCall): void {
    if (this.joinable.get(call.body) === call) this.joinable.delete(call.body);
  }

  private settle(call: QueuedCall, answer: (waiter: Waiter, index: number) => void): void {
    this.forget(call);
    const waiters = [...call.waiters];
    call.waiters.clear();
    waiters.forEach((waiter, index) => {
      waiter.stopAbort();
      answer(waiter, index);
    });
  }

  private succeed(call: QueuedCall, value: unknown): void {
    // Each caller owns its answer, as it did when each sent its own read.
    this.settle(call, (waiter, index) =>
      waiter.resolve(index === 0 ? value : structuredClone(value)),
    );
  }

  private fail(call: QueuedCall, error: unknown): void {
    this.settle(call, (waiter) => waiter.reject(error));
  }

  private sendAlone(call: QueuedCall): void {
    if (call.waiters.size === 0) return;
    this.options.sendSingle(call.body, call.cancel.signal).then(
      (value) => this.succeed(call, value),
      (error: unknown) => this.fail(call, error),
    );
  }

  private async sendBatch(calls: QueuedCall[]): Promise<void> {
    const body = `{"batch":[${calls.map((call) => call.body).join(",")}]}`;
    let response: Response;
    try {
      response = await this.options.post(body);
    } catch (error) {
      for (const call of calls) this.fail(call, error);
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
      for (const call of calls) this.fail(call, error);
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
        this.fail(call, new GatewayHttpError(status, answer.error, payload as unknown));
      } else {
        this.succeed(call, (answer as { result?: unknown }).result);
      }
    }
  }
}
