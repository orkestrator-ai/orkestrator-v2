/**
 * Extension dialogs as interaction cards.
 *
 * Pi's `ctx.ui.select()`, `confirm()` and `input()` wait on a person. Since
 * Pi 1.6.1 each takes `blockedKind`, what the dialog waits for: `permission`
 * (the default for `confirm`), `question` (the default for `select` and
 * `input`) or `auth`. That kind picks the card:
 *
 * - a `confirm` marked `permission` parks in `state.approvals` as a
 *   `permission` approval, so it shares the tool gate's deadline, pause and
 *   deny-on-everything rules, and approving answers `true`;
 * - everything else is a `question` on `/interactions`: a `select` offers its
 *   choices, an `input` takes free text (secret for `auth`), and a `confirm`
 *   that is a question or a sign-in offers Yes and No. A `select` marked
 *   `permission` stays a question, because an approve/deny card cannot carry
 *   its choices.
 *
 * Nothing answers by default: a timeout, a closing session, a turn ending and
 * an unparseable answer all give the extension "no answer" (`undefined`, or
 * `false` for `confirm`), which is what Pi's headless context answered before.
 * A session whose policy denies approvals has nobody to ask and keeps that
 * headless answer at once.
 */
import { randomBytes } from "node:crypto";
import type {
  AgentSession,
  ExtensionUIContext,
  ExtensionUIDialogOptions,
} from "@earendil-works/pi-coding-agent";
import { InteractionDeadline } from "@orkestrator/protocol/agent-interaction-deadline";
import { approvalTimeoutMs, MAX_PENDING_APPROVALS } from "./config.js";
import { revisionChanged } from "./observation.js";
import {
  nonBlank,
  turnCancellationRequested,
  type JsonObject,
  type PendingDialog,
  type PiDialogBlockedKind,
  type SessionState,
} from "./state.js";

/** Bounds on what an extension's dialog may put on a card. */
const MAX_DIALOG_TEXT = 2_000;
const MAX_DIALOG_OPTIONS = 32;
const MAX_ANSWER_TEXT = 16_384;
const YES = "Yes";
const NO = "No";
/** The one question a dialog card asks. */
export const DIALOG_QUESTION_ID = "answer";

function bounded(text: string | undefined, limit = MAX_DIALOG_TEXT): string | undefined {
  if (!nonBlank(text)) return undefined;
  const trimmed = text.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

function blockedKind(
  opts: ExtensionUIDialogOptions | undefined,
  fallback: PiDialogBlockedKind,
): PiDialogBlockedKind {
  const kind = opts?.blockedKind;
  return kind === "permission" || kind === "question" || kind === "auth" ? kind : fallback;
}

function parkedCount(state: SessionState): number {
  return state.approvals.size + (state.dialogs?.size ?? 0);
}

/** Nobody can answer: the policy denies, the turn is being cancelled, or too much is parked. */
function cannotAsk(state: SessionState, opts: ExtensionUIDialogOptions | undefined): boolean {
  return (
    state.policy?.approvals === "deny" ||
    turnCancellationRequested(state) ||
    opts?.signal?.aborted === true ||
    parkedCount(state) >= MAX_PENDING_APPROVALS
  );
}

function deadlineFor(
  state: SessionState,
  opts: ExtensionUIDialogOptions | undefined,
  onExpire: () => void,
): InteractionDeadline {
  const requestedAt = Date.now();
  // The extension's own timeout is a deadline it keeps; a pause never holds past it.
  const extensionLimit =
    typeof opts?.timeout === "number" && opts.timeout > 0 ? requestedAt + opts.timeout : undefined;
  return new InteractionDeadline({
    requestedAt,
    onExpire,
    windowMs: Math.min(approvalTimeoutMs(), opts?.timeout ?? Number.POSITIVE_INFINITY),
    providerLimitAt: () => {
      const turn = state.turnDeadlineAt;
      if (turn === undefined) return extensionLimit;
      return extensionLimit === undefined ? turn : Math.min(turn, extensionLimit);
    },
    unref: true,
  });
}

/** Ask a question on `/interactions` and resolve with the answer, or `undefined`. */
function askQuestion(
  state: SessionState,
  dialog: Omit<PendingDialog, "id" | "createdAt" | "deadline" | "settle">,
  opts: ExtensionUIDialogOptions | undefined,
): Promise<string | undefined> {
  if (cannotAsk(state, opts)) return Promise.resolve(undefined);
  const id = randomBytes(12).toString("hex");
  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    const settle = (answer: string | undefined) => {
      if (settled) return;
      settled = true;
      deadline.settle();
      opts?.signal?.removeEventListener("abort", onAbort);
      state.dialogs?.delete(id);
      revisionChanged(state);
      resolve(answer);
    };
    const onAbort = () => settle(undefined);
    const deadline = deadlineFor(state, opts, () => settle(undefined));
    const dialogs = (state.dialogs ??= new Map());
    dialogs.set(id, { ...dialog, id, createdAt: deadline.requestedAt, deadline, settle });
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    revisionChanged(state);
  });
}

/** Park a `confirm` marked `permission` as an approval card. */
function askPermission(
  state: SessionState,
  title: string,
  message: string | undefined,
  opts: ExtensionUIDialogOptions | undefined,
): Promise<boolean> {
  if (cannotAsk(state, opts)) return Promise.resolve(false);
  const id = randomBytes(12).toString("hex");
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (decision: "allow" | "deny") => {
      if (settled) return;
      settled = true;
      deadline.settle();
      opts?.signal?.removeEventListener("abort", onAbort);
      state.approvals.delete(id);
      revisionChanged(state);
      resolve(decision === "allow");
    };
    const onAbort = () => settle("deny");
    const deadline = deadlineFor(state, opts, () => settle("deny"));
    state.approvals.set(id, {
      id,
      toolCallId: "",
      toolName: "extension-dialog",
      input: {},
      createdAt: deadline.requestedAt,
      deadline,
      settle,
      dialog: { title, ...(message ? { message } : {}) },
    });
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    revisionChanged(state);
  });
}

/**
 * The UI context bound to a session's extensions: Pi's own headless context
 * (`base`, read before binding) with its three answerable dialogs routed to
 * cards. Every other method keeps the headless behaviour, getters included.
 */
export function dialogUIContext(state: SessionState, base: ExtensionUIContext): ExtensionUIContext {
  const context = Object.defineProperties(
    {},
    Object.getOwnPropertyDescriptors(base),
  ) as ExtensionUIContext;
  context.select = async (title, options, opts) => {
    const choices = options
      .filter((option): option is string => typeof option === "string" && option.length > 0)
      .slice(0, MAX_DIALOG_OPTIONS);
    if (choices.length === 0) return undefined;
    const answer = await askQuestion(
      state,
      {
        method: "select",
        blockedKind: blockedKind(opts, "question"),
        title: bounded(title) ?? "Choose an option",
        options: choices.map((choice) => bounded(choice, 256)!),
      },
      opts,
    );
    // Only a choice that was offered; the bounded label maps back to its original.
    const index = choices.findIndex((choice) => bounded(choice, 256) === answer);
    return index === -1 ? undefined : choices[index];
  };
  context.confirm = async (title, message, opts) => {
    const kind = blockedKind(opts, "permission");
    if (kind === "permission")
      return askPermission(state, bounded(title) ?? "Allow?", bounded(message), opts);
    const answer = await askQuestion(
      state,
      {
        method: "confirm",
        blockedKind: kind,
        title: bounded(title) ?? "Confirm",
        ...(bounded(message) ? { message: bounded(message) } : {}),
        options: [YES, NO],
      },
      opts,
    );
    return answer === YES;
  };
  context.input = async (title, placeholder, opts) => {
    const kind = blockedKind(opts, "question");
    return askQuestion(
      state,
      {
        method: "input",
        blockedKind: kind,
        title: bounded(title) ?? "Enter a value",
        ...(bounded(placeholder) ? { message: bounded(placeholder) } : {}),
        ...(kind === "auth" ? { secret: true } : {}),
      },
      opts,
    );
  };
  return context;
}

/**
 * Answer one dialog from `POST /session/:id/interactions/:id`
 * (`{ action: "accept", answers: { answer: [value] } }`; anything else is no
 * answer). Returns false when the id names nothing parked.
 */
export function resolveDialog(state: SessionState, id: string, body: JsonObject): boolean {
  const dialog = state.dialogs?.get(id);
  if (!dialog) return false;
  if (body.action !== "accept" || typeof body.answers !== "object" || body.answers === null) {
    dialog.settle(undefined);
    return true;
  }
  const values = (body.answers as Record<string, unknown>)[DIALOG_QUESTION_ID];
  const value = Array.isArray(values)
    ? values.find((entry): entry is string => typeof entry === "string")
    : undefined;
  if (value === undefined) {
    dialog.settle(undefined);
  } else if (dialog.options) {
    dialog.settle(dialog.options.includes(value) ? value : undefined);
  } else {
    dialog.settle(value.length > MAX_ANSWER_TEXT ? undefined : value);
  }
  return true;
}

/** Give every parked dialog "no answer": the turn ended, or the session is going. */
export function dismissAllDialogs(state: SessionState): void {
  for (const dialog of Array.from(state.dialogs?.values() ?? [])) dialog.settle(undefined);
}

/** The dialogs as Codex-shaped `question` interactions, which the backend maps for Pi. */
export function publicDialogs(state: SessionState): JsonObject[] {
  return Array.from(state.dialogs?.values() ?? []).map((dialog) => {
    const header =
      dialog.blockedKind === "auth"
        ? "Sign-in requested"
        : dialog.blockedKind === "permission"
          ? "Permission requested"
          : undefined;
    return {
      interactionId: dialog.id,
      kind: "question",
      blockedKind: dialog.blockedKind,
      requestedAt: dialog.createdAt,
      expiresAt: dialog.deadline.expiresAt,
      hold: dialog.deadline.hold(),
      isBlocking: true,
      ...(dialog.message ? { message: dialog.message } : {}),
      questions: [
        {
          id: DIALOG_QUESTION_ID,
          question: dialog.title,
          ...(header ? { header } : {}),
          options: (dialog.options ?? []).map((label) => ({ label })),
          isOther: false,
          isSecret: dialog.secret === true,
        },
      ],
    } as unknown as JsonObject;
  });
}

/** Pause or resume one dialog's countdown; never answers it. */
export function holdDialog(state: SessionState, id: string, held: boolean) {
  const dialog = state.dialogs?.get(id);
  if (!dialog) return { result: "missing" as const };
  const result = dialog.deadline.setHeld(held);
  if (result === "applied") revisionChanged(state);
  return { result, expiresAt: dialog.deadline.expiresAt, hold: dialog.deadline.hold() };
}

/**
 * What `bindSessionExtensions` adds to Pi's bindings: the dialog-routing UI
 * context, when the session exposes Pi's headless one to build on, and an
 * `abortHandler` for an extension's `ctx.abort()` that does what Pi does
 * without one and records that the session asked (`turnAbortSource`).
 */
export function extensionDialogBindings(
  state: SessionState,
  session: AgentSession,
): Pick<Parameters<AgentSession["bindExtensions"]>[0], "uiContext" | "abortHandler"> {
  const base = session.extensionRunner?.getUIContext?.();
  return {
    ...(base ? { uiContext: dialogUIContext(state, base) } : {}),
    abortHandler: () => {
      state.turnAbortSource ??= "session";
      void session.abort().catch(() => undefined);
    },
  };
}
