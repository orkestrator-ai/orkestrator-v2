import { timingCommand, timingId } from "@orkestrator/protocol/open-timing";
import { activeRead, recordTiming, type ReadTiming } from "@orkestrator/protocol/node/open-timing";
import { codedErrorWire } from "@orkestrator/protocol/contract/errors";
import {
  MAX_INVOKE_BATCH_ENTRIES,
  MAX_INVOKE_BATCH_ENTRY_MS,
  MAX_INVOKE_BATCH_RESPONSE_BYTES,
  MAX_INVOKE_BATCH_SLOW_ENTRIES,
  invokeBatchVersionOf,
  parseInvokeBatchBody,
} from "@orkestrator/protocol/invoke-batch";
import { mcpFailure } from "@orkestrator/protocol/mcp-management";
import { PUSH_SET_SUBSCRIPTIONS_COMMAND } from "@orkestrator/protocol/push-events";
import { SET_TERMINAL_STREAM_EVENTS_COMMAND } from "@orkestrator/protocol/gateway-event-stream";
import { parseTerminalInputRequest } from "@orkestrator/protocol/terminal-input-batcher";
import { parseTerminalLifecycleCommand } from "@orkestrator/protocol/terminal-input-sequencer";
import type { CommandInvocation } from "./core/commands/index.js";
import { isSpliceableResult, spliceEncodedJsonBytes } from "./core/native-agent/index.js";
import type { GatewayContext } from "./gateway-context.js";
import {
  INVOKE_COMMAND_BODY_LIMITS,
  METRIC_UNKNOWN_COMMAND_KEY,
  normalizeMetricLabel,
} from "./gateway-internals.js";

/**
 * Batched invokes (network-bytes ticket 2037, `@orkestrator/protocol/invoke-batch`).
 *
 * `{ batch: [entry, …] }` on `/__orkestrator/invoke` runs each entry the way
 * a single invoke runs its body, and answers one entry each, in order. Every
 * check a single invoke makes applies to each entry on its own: the envelope,
 * the credential's command allow-list, the per-command body limit, traffic
 * attribution and the per-command metrics (sizes, counts and ids only). An
 * entry the gateway cannot serve in a batch is answered `{ single: true }`
 * and the client sends it alone. The serialized answer is capped at
 * `MAX_INVOKE_BATCH_RESPONSE_BYTES`.
 */

/** One command's outcome: the HTTP status a single invoke answers and its body. */
export interface GatewayCommandOutcome {
  readonly status: number;
  readonly body: Buffer;
}

type ExecuteContext = Pick<GatewayContext, "backend" | "metrics">;

/**
 * Runs one admitted command and encodes its answer as a single invoke would:
 * `{ result }` with 200, or the coded error body with 500. Records the
 * command's metrics either way. `prepare` runs first inside the same error
 * handling (the single route's terminal drain); when it answers false the
 * caller has responded already and this answers `null`.
 */
export async function executeGatewayCommand(
  ctx: ExecuteContext,
  command: string,
  args: Record<string, unknown>,
  invocation: CommandInvocation | undefined,
  requestBytes: number,
  startedAt: number,
  signal: AbortSignal,
  isRegistered: (command: string, errorMessage: string) => boolean,
  prepare?: () => Promise<boolean>,
  openId?: unknown,
): Promise<GatewayCommandOutcome | null> {
  const name = timingCommand(command);
  const timing: ReadTiming | undefined = name ? { openId: timingId(openId) } : undefined;
  let encodeAt: number | undefined;
  let durationMs = 0;
  function completed(body: Buffer) {
    const end = Date.now();
    durationMs = Math.max(0, end - startedAt);
    if (timing) {
      timing.bytes = body.byteLength;
      if (encodeAt !== undefined) timing.encodeMs = Math.max(0, end - encodeAt);
    }
    return durationMs;
  }
  try {
    if (prepare && !(await prepare())) return null;
    const options = { ...invocation, signal };
    const result = await (timing
      ? activeRead.run(timing, () => ctx.backend.invoke(command, args, options))
      : ctx.backend.invoke(command, args, options));
    if (timing) encodeAt = Date.now();
    // A transcript answer's rows were each encoded already to size and hash
    // them; splice those encodings in rather than serializing them again.
    // Either way the body is encoded to bytes once, here, and its length
    // read from the buffer rather than by scanning the string again.
    const body =
      (isSpliceableResult(result) ? spliceEncodedJsonBytes({ result }) : undefined) ??
      Buffer.from(JSON.stringify({ result }));
    ctx.metrics.recordInvoke(command, requestBytes, body.byteLength, completed(body), true);
    return { status: 200, body };
  } catch (error) {
    if (timing) encodeAt = Date.now();
    const message = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: unknown } | null)?.code;
    // A registered code also names its bounded details (an
    // incompatibility's domain and range, or its critical field), never an
    // argument value (`contract/ipc-error.ts`, `REGISTERED_ERROR_CODES`).
    const body = Buffer.from(
      JSON.stringify(
        codedErrorWire(error) ?? {
          error: message,
          ...(typeof code === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(code) ? { code } : {}),
        },
      ),
    );
    // Never retain the rejected, network-supplied value: a syntactically
    // valid token-like string is just as sensitive as an obviously malformed
    // label. Gate on registry membership rather than on the error text, so a
    // name rejected before the registry is even consulted — during shutdown,
    // say — still cannot become a label.
    const metricCommand = isRegistered(command, message) ? command : METRIC_UNKNOWN_COMMAND_KEY;
    ctx.metrics.recordInvoke(metricCommand, requestBytes, body.byteLength, completed(body), false);
    return { status: 500, body };
  } finally {
    if (timing) {
      if (timing.bytes !== undefined) recordTiming("read.slow", durationMs, timing, name);
      // A timer or observer started by the read can outlive this response.
      timing.openId = undefined;
    }
  }
}

/** The 413 a single invoke answers when a command's own body limit is passed. */
export function commandLimitRefusal(command: string, requestBytes: number): unknown | undefined {
  const commandLimit = Object.hasOwn(INVOKE_COMMAND_BODY_LIMITS, command)
    ? INVOKE_COMMAND_BODY_LIMITS[command]
    : undefined;
  if (commandLimit === undefined || requestBytes <= commandLimit) return undefined;
  // Structured so the MCP settings UI decodes a code rather than a transport failure.
  // Registered code `mcp-management` with its reason; the message keeps
  // the `McpManagementError:invalid-request:` marker for older renderers.
  return codedErrorWire(
    mcpFailure("invalid-request", {
      message: `The change is larger than ${Math.floor(commandLimit / 1024)} KiB.`,
    }),
  );
}

/** Commands the single route handles itself, never run inside a batch. */
const UNBATCHED_COMMANDS: ReadonlySet<string> = new Set([
  SET_TERMINAL_STREAM_EVENTS_COMMAND,
  PUSH_SET_SUBSCRIPTIONS_COMMAND,
  "public_action",
]);

const SINGLE_ENTRY = Buffer.from('{"single":true}');

export interface InvokeBatchOptions {
  readonly refuseCommand?: (command: string, args: Record<string, unknown>) => boolean;
  /** How long one read may hold the batch; tests shorten it. */
  readonly entryMs?: number;
}

const SLOW = Symbol("slow");

/** The read's answer, or {@link SLOW} once it has held the batch for `ms`. */
async function withinTime<T>(work: Promise<T>, ms: number): Promise<T | typeof SLOW> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<typeof SLOW>((resolve) => {
        timer = setTimeout(() => resolve(SLOW), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    // An abandoned read settles unheard.
    work.catch(() => undefined);
  }
}

export interface InvokeBatchDeps {
  readonly ctx: Pick<GatewayContext, "backend" | "metrics" | "traffic">;
  readonly isRegistered: (command: string, errorMessage: string) => boolean;
  readonly invocationFromBody: (body: Record<string, unknown>) => {
    readonly invocation?: CommandInvocation;
    readonly refused?: string;
  };
}

function failureEntry(status: number, payload: unknown): Buffer {
  const record =
    typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
  return Buffer.from(JSON.stringify({ ...record, status }));
}

/**
 * Runs a batch body. Answers `{ status, body }` for the whole request: a 400
 * for a body that is not a batch, else 200 with one answer per entry.
 */
export async function runInvokeBatch(
  deps: InvokeBatchDeps,
  body: Record<string, unknown>,
  options: InvokeBatchOptions,
  signal: AbortSignal,
): Promise<GatewayCommandOutcome> {
  const parsed = parseInvokeBatchBody(body);
  if ("refused" in parsed) {
    return { status: 400, body: Buffer.from(JSON.stringify({ error: parsed.refused })) };
  }
  const { ctx } = deps;
  const runEntry = async (
    entry: Record<string, unknown>,
    entrySignal: AbortSignal,
  ): Promise<Buffer | null> => {
    const command = entry.command as string;
    const args =
      entry.args && typeof entry.args === "object" && !Array.isArray(entry.args)
        ? (entry.args as Record<string, unknown>)
        : {};
    if (
      UNBATCHED_COMMANDS.has(command) ||
      ctx.backend.commandBatchable?.(command) !== true ||
      (parseTerminalInputRequest(command, args) ?? parseTerminalLifecycleCommand(command, args))
    ) {
      return null;
    }
    const requestBytes = Buffer.byteLength(JSON.stringify(entry));
    const envelope = deps.invocationFromBody(entry);
    if (envelope.refused !== undefined) {
      return failureEntry(400, { error: envelope.refused });
    }
    if (options.refuseCommand?.(command, args)) {
      return failureEntry(403, { error: "This credential cannot run that command." });
    }
    const limitRefusal = commandLimitRefusal(command, requestBytes);
    if (limitRefusal !== undefined) return failureEntry(413, limitRefusal);
    // Attribute work when the command starts.
    ctx.traffic.noteInvoke(normalizeMetricLabel(command));
    const outcome = await executeGatewayCommand(
      ctx,
      command,
      args,
      envelope.invocation,
      requestBytes,
      Date.now(),
      entrySignal,
      deps.isRegistered,
      undefined,
      entry.openId,
    );
    if (!outcome) return null;
    if (outcome.status === 200) return outcome.body;
    // The coded error body with its status beside it; it is small and
    // bounded (a message, a code and its bounded details).
    return failureEntry(outcome.status, JSON.parse(outcome.body.toString("utf8")) as unknown);
  };
  const parts: Buffer[] = [Buffer.from('{"results":[')];
  // Reserve every fallback marker, separator and closing byte up front.
  let remaining =
    MAX_INVOKE_BATCH_RESPONSE_BYTES -
    parts[0]!.byteLength -
    2 -
    (parsed.entries.length - 1) -
    parsed.entries.length * SINGLE_ENTRY.byteLength;
  // Leave at least one entry's share of the original budget before starting
  // an unknown-size read. Stop after the first answer that exceeds the budget.
  const minimumHeadroom = MAX_INVOKE_BATCH_RESPONSE_BYTES / MAX_INVOKE_BATCH_ENTRIES;
  let single = 0;
  let slow = 0;
  for (const [index, entry] of parsed.entries.entries()) {
    let part: Buffer = SINGLE_ENTRY;
    if (!signal.aborted && remaining >= minimumHeadroom && slow < MAX_INVOKE_BATCH_SLOW_ENTRIES) {
      // Only the reads version 2 added may compute first; the others keep
      // the batch waiting as they always have.
      const timed = invokeBatchVersionOf(String(entry.command)) > 1;
      const abandoned = new AbortController();
      const work = runEntry(entry, timed ? AbortSignal.any([signal, abandoned.signal]) : signal);
      const answer = timed
        ? await withinTime(work, options.entryMs ?? MAX_INVOKE_BATCH_ENTRY_MS)
        : await work;
      if (answer === SLOW) {
        // The client sends it alone; the others do not wait for it, and this
        // run stops where its handler can.
        abandoned.abort();
        slow += 1;
      } else if (answer) {
        const extraBytes = answer.byteLength - SINGLE_ENTRY.byteLength;
        if (extraBytes <= remaining) {
          part = answer;
          remaining -= extraBytes;
        } else {
          remaining = 0;
        }
      }
    }
    if (part === SINGLE_ENTRY) single += 1;
    if (index > 0) parts.push(Buffer.from(","));
    parts.push(part);
  }
  parts.push(Buffer.from("]}"));
  ctx.metrics.recordInvokeBatch(parsed.entries.length, single);
  return { status: 200, body: Buffer.concat(parts) };
}
