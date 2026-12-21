/**
 * Google Antigravity (`agy acp`) specifics, kept out of the shared ACP code.
 *
 * The original quirks were observed on 1.5.12
 * binary (`initialize` answered with a throwaway `HOME`, 2026-11-22) or in
 * T3 Code's Antigravity adapter (pingdotgg/t3code@bc13afa, cited per item).
 * Standard ACP behaviour stays in the shared modules; only a quirk belongs
 * here. See docs/architecture/agent-engines.md, "Antigravity".
 */
import { createHash } from "node:crypto";

// Local copies rather than imports: `acp-context.ts` imports this module.
type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const ANTIGRAVITY_PROVIDER_ID = "antigravity";

// agy 1.6.1 advertises turnUsage at initialize. Only import the token
// breakdown. The ACP envelope owns occupancy, context size and cost.
export function antigravityTurnUsage(meta: unknown): JsonObject | undefined {
  if (!isObject(meta) || !isObject(meta.antigravity)) return;
  const usage = meta.antigravity.turnUsage;
  if (!isObject(usage)) return;
  const {
    inputTokens,
    outputTokens,
    totalTokens,
    thoughtTokens,
    cachedReadTokens,
    cachedWriteTokens,
  } = usage;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    thoughtTokens,
    cachedReadTokens,
    cachedWriteTokens,
  };
}

/**
 * How long `authenticate` may take when the backend names a method
 * (`ORKESTRATOR_ANTIGRAVITY_AUTH_METHOD`: an API key or Agent Platform login).
 *
 * The bridge never calls `authenticate` for the Google login. With no login,
 * agy 1.5.12 does not fail it: it starts an interactive browser sign-in and
 * waits (it answered `-32800 Sign-in was cancelled` only when stdin closed,
 * and `-32603 No browser is available` on a machine without a display). A
 * session request without a login fails at once with `-32000 Authentication
 * required` instead, which is what reports sign-in required. The login itself
 * is the one `agy acp --login` stores on the machine.
 */
export const ANTIGRAVITY_AUTHENTICATE_TIMEOUT_MS = 20_000;

export const ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE =
  "Antigravity isn't signed in on this machine. Sign in with agy acp --login in a terminal, then try again.";

export const ANTIGRAVITY_SIGN_IN_HINT = "Open a terminal and run agy acp --login.";

/**
 * Whether an `authenticate` failure means "nobody is signed in" rather than a
 * transport fault. agy answers `-32000 Authentication required` to a session
 * request without a login and `-32800 Sign-in was cancelled` to an abandoned
 * interactive sign-in (both observed on 1.5.12).
 */
export function isAntigravitySignInFailure(error: unknown, method?: string): boolean {
  const code = isObject(error) && typeof error.code === "number" ? error.code : undefined;
  const message = error instanceof Error ? error.message : isObject(error) ? error.message : "";
  if (code === -32800 && method === "authenticate") return true;
  // `-32603 No browser is available here ... Run \`agy acp --login\`` is the
  // answer to `authenticate` on a machine without a display (1.5.12).
  return (
    typeof message === "string" &&
    /authentication required|sign-?in was cancel|agy acp --login/i.test(message)
  );
}

/**
 * Whether `initialize` offers Antigravity's own session-instruction carrier,
 * `agentCapabilities._meta.antigravity.systemPrompt.append` (true on 1.5.12;
 * the standard `sessionCapabilities.systemPrompt` is not advertised).
 */
export function antigravityAppendsSystemPrompt(initialized: JsonObject): boolean {
  const capabilities = isObject(initialized.agentCapabilities)
    ? initialized.agentCapabilities
    : undefined;
  const meta = isObject(capabilities?._meta) ? capabilities._meta : undefined;
  const antigravity = isObject(meta?.antigravity) ? meta.antigravity : undefined;
  const systemPrompt = isObject(antigravity?.systemPrompt) ? antigravity.systemPrompt : undefined;
  return systemPrompt?.append === true;
}

/** The `_meta` a session request carries the instructions in (T3 `AntigravityAcpSupport.ts`). */
export function antigravitySystemPromptMeta(instructions: string): JsonObject {
  return { antigravity: { systemPrompt: { append: instructions } } };
}

/**
 * Names every client MCP server in a session request as eager for agy.
 *
 * From 1.5.26 agy connects a session's client MCP servers lazily: their tools
 * reach the model only once something asks for them, so a first prompt could
 * not see the Orkestrator tools. `_meta.antigravity.eagerMcpServers` (a list of
 * exact server names; the 1.5.29 binary also accepts one string and ignores
 * non-string entries) loads the named servers with the session. It merges into
 * any `_meta` the request already carries, such as `systemPrompt.append`.
 * Other providers' requests are returned unchanged.
 */
export function withAntigravityEagerMcpServers<T extends JsonObject>(
  providerId: string,
  params: T,
): T {
  if (providerId !== ANTIGRAVITY_PROVIDER_ID) return params;
  const servers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
  const names = servers.flatMap((server) =>
    isObject(server) && typeof server.name === "string" && server.name ? [server.name] : [],
  );
  if (names.length === 0) return params;
  const meta = isObject(params._meta) ? params._meta : {};
  const antigravity = isObject(meta.antigravity) ? meta.antigravity : {};
  return {
    ...params,
    _meta: { ...meta, antigravity: { ...antigravity, eagerMcpServers: names } },
  };
}

/**
 * The line agy prints on stdout, outside JSON-RPC, when it starts an
 * interactive sign-in (T3 `antigravityAuthSupport.ts`). The bridge treats it
 * as "sign-in required" instead of a malformed frame, and never records or
 * logs the line: it carries a sign-in link.
 */
export const ANTIGRAVITY_AUTH_STDOUT_PREFIX =
  "Open the following link to authenticate the ACP server: ";

export function isAntigravityLoginBanner(line: string): boolean {
  return line.trimStart().startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX);
}

/** One fixed-choice question agy sends as a permission request. */
export interface AntigravityQuestion {
  question: string;
  options: Array<{ id: string; label: string }>;
}

const QUESTION_PREFIX = "interaction_";
const MAX_QUESTION_TEXT = 4_096;
const MAX_OPTION_LABEL = 512;
const MAX_OPTION_ID = 512;
const MAX_OPTIONS = 32;

/**
 * Whether a `session/request_permission` is a human question, not an approval.
 *
 * agy sends its fixed-choice questions through the permission method with a
 * tool-call id beginning `interaction_` (T3 `AntigravityProtocol.ts`). They
 * must be recognised before any approval policy runs: an auto-approving
 * session would otherwise pick an answer for the person.
 */
export function isAntigravityQuestionRequest(params: JsonObject): boolean {
  const toolCall = isObject(params.toolCall) ? params.toolCall : undefined;
  return (
    typeof toolCall?.toolCallId === "string" && toolCall.toolCallId.startsWith(QUESTION_PREFIX)
  );
}

/**
 * The question in a question-shaped permission request, or `undefined` when
 * it is malformed: no options, a blank or duplicate option id, or more
 * options than a card can show. A malformed question is cancelled, never
 * handed to the approval policy.
 */
export function antigravityQuestion(params: JsonObject): AntigravityQuestion | undefined {
  if (!isAntigravityQuestionRequest(params)) return undefined;
  const toolCall = params.toolCall as JsonObject;
  const rawOptions = Array.isArray(params.options) ? params.options : [];
  if (rawOptions.length === 0 || rawOptions.length > MAX_OPTIONS) return undefined;
  const seen = new Set<string>();
  const options: AntigravityQuestion["options"] = [];
  for (const raw of rawOptions) {
    if (!isObject(raw) || typeof raw.optionId !== "string") return undefined;
    const id = raw.optionId;
    if (!id.trim() || id.length > MAX_OPTION_ID || seen.has(id)) return undefined;
    seen.add(id);
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
    options.push({ id, label: name.slice(0, MAX_OPTION_LABEL) });
  }
  const title =
    typeof toolCall.title === "string" && toolCall.title.trim()
      ? toolCall.title.trim()
      : "Choose an option.";
  return { question: title.slice(0, MAX_QUESTION_TEXT), options };
}

/**
 * The permission response for a question card's answer: exactly one of the
 * offered option ids, once; anything else (several, none, an unknown id, a
 * cancel) cancels the request.
 */
export function antigravityQuestionResponse(
  question: AntigravityQuestion,
  result: JsonObject,
): JsonObject {
  if (result.outcome === "accepted" && isObject(result.answers)) {
    const values = Object.values(result.answers).flatMap((value) =>
      Array.isArray(value) ? value : [],
    );
    const [only] = values;
    if (
      values.length === 1 &&
      typeof only === "string" &&
      question.options.some((option) => option.id === only)
    ) {
      return { outcome: { outcome: "selected", optionId: only } };
    }
  }
  return { outcome: { outcome: "cancelled" } };
}

/**
 * Native session modes that are approval policies, not conversation modes.
 *
 * agy's documented modes include `auto` and `accept-edits` beside
 * `default` and `plan`. Shown as ordinary Build/Plan choices they would let a
 * mode switch bypass Orkestrator's own permission selector, so they are left
 * out of the composer's modes. Build is `default`, Plan is `plan`.
 */
const APPROVAL_POLICY_MODE_IDS: ReadonlySet<string> = new Set([
  "auto",
  "accept-edits",
  "acceptEdits",
  "accept_edits",
  "yolo",
  "bypassPermissions",
]);

export function isAntigravityApprovalPolicyMode(modeId: string): boolean {
  return APPROVAL_POLICY_MODE_IDS.has(modeId);
}

/**
 * The shell exit code an Antigravity tool call's `rawOutput` reports, from
 * `exitCode` or `exit_code` (T3 `AntigravityProtocol.ts`, pingdotgg/t3code@6f037a7).
 * agy reports a `run_command` call as ACP `completed` even when the command
 * exited non-zero; the code is the only sign it failed.
 */
export function antigravityCommandExitCode(rawOutput: unknown): number | undefined {
  if (!isObject(rawOutput)) return undefined;
  for (const value of [rawOutput.exitCode, rawOutput.exit_code]) {
    if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  }
  return undefined;
}

/**
 * The exit code to show an Antigravity command card as failed with: a
 * finished (`completed`) `execute` call whose output reported a non-zero
 * code. Undefined for a zero or missing code, a call still running, an
 * explicit failure and any other kind of tool, which keep their own state.
 * Only the card fails; the turn's outcome is the agent's to report.
 */
export function antigravityCommandFailureCode(source: {
  kind?: string;
  toolState?: "success" | "failure" | "pending";
  commandExitCode?: number;
}): number | undefined {
  if (source.kind !== "execute" || source.toolState !== "success") return undefined;
  const code = source.commandExitCode;
  return code === undefined || code === 0 ? undefined : code;
}

const COMMAND_EXIT_ERROR_PREFIX = "Command exited with code ";

export function antigravityCommandExitError(code: number): string {
  return `${COMMAND_EXIT_ERROR_PREFIX}${code}`;
}

/** Recover cards saved before the bridge persisted the derived exit code. */
export function restoreAntigravityCommandFailureCode(
  error: string | undefined,
  output: string | undefined,
): number | undefined {
  if (!error?.startsWith(COMMAND_EXIT_ERROR_PREFIX) || error === output) return undefined;
  const code = Number(error.slice(COMMAND_EXIT_ERROR_PREFIX.length));
  return Number.isInteger(code) && code !== 0 && antigravityCommandExitError(code) === error
    ? code
    : undefined;
}

/** Titles agy gives its native checklist tool (`Run update_steps`). */
const UPDATE_STEPS_TITLES: ReadonlySet<string> = new Set(["Run update_steps", "update_steps"]);
/** `update_steps` calls remembered per session; the oldest is forgotten first. */
export const MAX_ANTIGRAVITY_STEP_CALLS = 128;
const MAX_UPDATE_STEPS = 512;
const STEP_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "in_progress",
  "completed",
  "cancelled",
]);

/**
 * Whether a `tool_call` / `tool_call_update` frame names agy's native
 * checklist tool: titled `Run update_steps`, with no kind or `other`.
 */
export function isAntigravityUpdateStepsCall(update: JsonObject): boolean {
  const title = typeof update.title === "string" ? update.title.trim() : "";
  return (
    UPDATE_STEPS_TITLES.has(title) &&
    (update.kind === undefined || update.kind === null || update.kind === "other")
  );
}

/**
 * `rawInput.steps` as ACP plan entries: each step's `title` is the entry,
 * agy's `done` is `completed`, and an unknown status is `pending`. Undefined
 * when the frame carries no step list at all, which is not an empty plan.
 */
export function antigravityUpdateStepsEntries(rawInput: unknown): JsonObject[] | undefined {
  if (!isObject(rawInput) || !Array.isArray(rawInput.steps)) return undefined;
  const entries: JsonObject[] = [];
  for (const step of rawInput.steps.slice(0, MAX_UPDATE_STEPS)) {
    if (!isObject(step) || typeof step.title !== "string") continue;
    const status =
      step.status === "done"
        ? "completed"
        : typeof step.status === "string" && STEP_STATUSES.has(step.status)
          ? step.status
          : "pending";
    entries.push({ content: step.title, status });
  }
  return entries;
}

/**
 * What to do with a tool frame when it belongs to a native `update_steps`
 * call: `undefined` when it does not (render it as a tool call), otherwise
 * the plan entries it carries, or no entries for a frame that only names the
 * call (its id-only completion tail), which adds nothing.
 *
 * A call stays remembered after completion for its id-only tail. A new
 * initial frame claims the id, including when it starts an ordinary tool.
 */
export function antigravityUpdateStepsFrame(
  calls: Map<string, number>,
  update: JsonObject,
  isInitial: boolean,
  currentTurnStart: () => number,
): { turnStart: number; entries?: JsonObject[] } | undefined {
  const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
  if (!id) return undefined;
  const isChecklist = isAntigravityUpdateStepsCall(update);
  if (!isChecklist && calls.size === 0) return undefined;
  // Hash the exact JS string, including lone surrogates. Truncating a key
  // would alias calls whose oversized IDs share a prefix.
  const key = createHash("sha256").update(id, "utf16le").digest("hex");
  if (isInitial) calls.delete(key);
  let owner = calls.get(key);
  if (owner === undefined) {
    if (!isChecklist) return undefined;
    if (calls.size >= MAX_ANTIGRAVITY_STEP_CALLS) {
      const oldest = calls.keys().next().value;
      if (oldest !== undefined) calls.delete(oldest);
    }
    owner = currentTurnStart();
    calls.set(key, owner);
  }
  const entries = antigravityUpdateStepsEntries(update.rawInput);
  return { turnStart: owner, entries };
}
