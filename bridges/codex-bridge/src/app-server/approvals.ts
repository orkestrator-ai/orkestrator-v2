/**
 * Interactive approval requests: the descriptor the UI renders, and the mapping
 * from a user's answer back onto each method's protocol response shape.
 *
 * Kept separate from the router so the *policy* (which methods can be answered by
 * a human, and what each answer means on the wire) is readable in one place. The
 * router owns lifetime and the never-leave-a-request-unanswered guarantee.
 *
 * Design constraints:
 *
 *  - **Deny is the safe default.** Every timeout, disconnect, generation death and
 *    unparseable answer resolves to a denial. Approving by accident would run a
 *    command the user never saw.
 *  - **The descriptor carries no payload we would not show.** It is emitted over
 *    SSE to the renderer, so it holds the command, the paths, and the reason —
 *    the same things the UI displays — and nothing else.
 *  - **Response shapes are per-method and not interchangeable.** `decision` is a
 *    plain string for the v2 methods and a nested object for the legacy ones; the
 *    permissions method answers with a grant profile instead of a decision.
 *  - **No answer saves a durable rule.** app-server proposes exec-policy and
 *    network-policy amendments (`proposedExecpolicyAmendment`,
 *    `proposedNetworkPolicyAmendments`), and accepting one writes a rule into the
 *    user's Codex home that every later Codex session on the host obeys.
 *    app-server has no method to list or remove those rules, so Orkestrator
 *    neither offers nor sends them: a rule it saved would be one it could never
 *    revoke (#1325).
 */
import type { AgentInteractionHold } from "@orkestrator/protocol/agent-interactions";
import type { EngineGeneration } from "../engine/types.js";

/** Methods a human can meaningfully answer. */
export const INTERACTIVE_APPROVAL_METHODS = [
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "execCommandApproval",
  "applyPatchApproval",
] as const;

export type InteractiveApprovalMethod = (typeof INTERACTIVE_APPROVAL_METHODS)[number];

export function isInteractiveApprovalMethod(method: string): method is InteractiveApprovalMethod {
  return (INTERACTIVE_APPROVAL_METHODS as readonly string[]).includes(method);
}

/** What the request is asking for, which decides the UI copy and icon. */
export type ApprovalKind = "command" | "file-change" | "permissions";

/**
 * The user's answer, normalized across methods.
 *
 * `approve-for-session` is only honoured where the protocol has a matching
 * variant; elsewhere it degrades to `approve` rather than being rejected, since
 * the user's intent ("yes, and stop asking") is still satisfiable as "yes".
 */
export type ApprovalDecision = "approve" | "approve-for-session" | "deny" | "cancel";

/** Includes the neutral local outcome for a request another client answered. */
export type ApprovalResolvedDecision = ApprovalDecision | "withdrawn";

export const APPROVAL_DECISIONS: readonly ApprovalDecision[] = [
  "approve",
  "approve-for-session",
  "deny",
  "cancel",
];

export function isApprovalDecision(value: unknown): value is ApprovalDecision {
  return typeof value === "string" && (APPROVAL_DECISIONS as readonly string[]).includes(value);
}

export function isGrantingApprovalDecision(
  decision: ApprovalDecision,
): decision is Exclude<ApprovalDecision, "deny" | "cancel"> {
  return decision === "approve" || decision === "approve-for-session";
}

/** Why a pending approval stopped being pending, for the UI and the audit trail. */
export type ApprovalResolution =
  "answered" | "withdrawn" | "timed-out" | "engine-restarted" | "session-closed" | "auto-declined";

/** One parsed file change in an approval request. */
export interface ApprovalFileChange {
  /** Every rename destination participates in rule matching. */
  movePath?: string;
  path: string;
  kind: "add" | "delete" | "update";
}

/**
 * The descriptor sent to the renderer.
 *
 * `approvalId` is ours, not app-server's: a fresh opaque id keeps internal
 * JSON-RPC ids out of URLs and makes the id safe to path-encode.
 */
export interface ApprovalRequest {
  approvalId: string;
  kind: ApprovalKind;
  method: InteractiveApprovalMethod;
  threadId: string | null;
  turnId: string | null;
  itemId: string | null;
  generation: EngineGeneration;
  /** Milliseconds since epoch, from our clock — not app-server's. */
  requestedAt: number;
  /**
   * When this auto-denies, so the UI can show a countdown. Moves when the user
   * pauses (to the hold ceiling) or resumes (to a fresh window).
   */
  expiresAt: number;
  /** Pause state of the deadline; set by the router when it parks the request. */
  hold?: AgentInteractionHold;
  /** Present for command approvals. */
  command?: string;
  cwd?: string;
  /**
   * Present for the legacy `applyPatchApproval`, which carries the changes inline.
   *
   * The v2 `item/fileChange/requestApproval` does **not**: its params are only
   * ids plus a reason, and the changes live on the `fileChange` item the UI
   * already has. So an empty `changes` here is normal, not a parse failure.
   */
  changes?: ApprovalFileChange[];
  /** Present for permission escalation. */
  permissions?: { network: boolean; fileSystem: boolean };
  /** app-server's own explanation, e.g. "needs network access". */
  reason?: string;
  /** Write access being requested for the rest of the session. */
  grantRoot?: string;
  /**
   * Host being reached, for a managed-network prompt. Codex 0.166.0 sends no
   * `command` with one: the host is all there is to approve.
   */
  networkHost?: string;
  /** True when the protocol has a real "and stop asking" variant for this method. */
  supportsApproveForSession: boolean;
  /**
   * False when the bridge could not recover enough action detail for an informed
   * approval. The renderer may still offer deny/cancel, but must not approve it.
   */
  actionable: boolean;
  /**
   * True only when the request is exactly one operation an Orkestrator
   * permission rule may answer (todo 0723 (retired)): a v2 command with app-server's own
   * command string (not input to a running terminal, not rebuilt from
   * `commandActions` or a legacy argv), a file change that asks for no
   * write root, or a managed-network host. The backend auto-answers nothing
   * without it, so a bridge that predates the field keeps asking.
   */
  ruleEligible?: boolean;
  /**
   * A command app-server marked `humanCommand`: a managed rule says a person
   * must answer it, with a one-time decision only (Codex 0.167.0, behind
   * `experimentalApi` and the `requiredHumanApproval` client capability,
   * neither of which this bridge declares yet). Never rule-eligible, never
   * approvable for the session; the backend publishes it as the shared
   * request's `humanRequired`.
   */
  humanRequired?: true;
  /**
   * app-server's `proposedExecpolicyAmendment`, an argv prefix, forwarded only
   * so the card can preselect the same prefix for an Orkestrator rule. It is
   * never sent back: no answer carries an amendment ("No answer saves a
   * durable rule" above).
   */
  proposedCommandPrefix?: string[];
}

/** Bounds on a forwarded prefix proposal; anything larger is dropped. */
const MAX_PROPOSED_PREFIX_TOKENS = 16;
const MAX_PROPOSED_PREFIX_TOKEN_LENGTH = 256;

function proposedPrefix(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PROPOSED_PREFIX_TOKENS) {
    return undefined;
  }
  if (
    !value.every(
      (token) =>
        typeof token === "string" &&
        token.length > 0 &&
        token.length <= MAX_PROPOSED_PREFIX_TOKEN_LENGTH,
    )
  ) {
    return undefined;
  }
  return [...(value as string[])];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function changeKind(value: unknown): "add" | "delete" | "update" {
  const type = isRecord(value) ? value.type : value;
  return type === "add" ? "add" : type === "delete" ? "delete" : "update";
}

/**
 * The v2 method sends `command` as a string; the legacy one sends `Array<string>`
 * argv. Rendering argv naively would show `["bash","-lc","ls"]` in the prompt, so
 * join it — with the caveat that this is for *display*, never for re-execution.
 */
function commandText(value: unknown): string | undefined {
  if (typeof value === "string") return value.length > 0 ? value : undefined;
  if (Array.isArray(value)) {
    const parts = value.filter((entry): entry is string => typeof entry === "string");
    return parts.length > 0 ? parts.join(" ") : undefined;
  }
  return undefined;
}

/** Best-effort fallback when recent app-server versions omit the top-level command. */
function commandActionsText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const commands = value
    .map((entry) => (isRecord(entry) ? str(entry.command) : undefined))
    .filter((entry): entry is string => entry !== undefined);
  return commands.length > 0 ? [...new Set(commands)].join("\n") : undefined;
}

/**
 * A sandbox retry retains the original item id but has a new callback id.
 * Never reuse a rule or session grant across that boundary. A subcommand
 * can carry the same shape, so require a fresh decision there too.
 */
function isHumanCommand(method: InteractiveApprovalMethod, params: Record<string, unknown>) {
  return (
    method === "item/commandExecution/requestApproval" &&
    (params.kind === "humanCommand" ||
      ((params.kind === "command" || params.kind == null) && params.approvalId != null))
  );
}

/**
 * Builds the renderer-facing descriptor from raw request params.
 *
 * Every field is optional in the protocol and treated as untrusted: a missing
 * command still yields a usable prompt ("Codex wants to run a command") rather
 * than throwing inside the read loop's handoff.
 */
export function describeApproval(options: {
  approvalId: string;
  method: InteractiveApprovalMethod;
  params: unknown;
  generation: EngineGeneration;
  requestedAt: number;
  expiresAt: number;
}): ApprovalRequest {
  const params = isRecord(options.params) ? options.params : {};
  const kind: ApprovalKind =
    options.method === "item/permissions/requestApproval"
      ? "permissions"
      : options.method === "item/fileChange/requestApproval" ||
          options.method === "applyPatchApproval"
        ? "file-change"
        : "command";

  /**
   * `applyPatchApproval` carries `fileChanges` as a path → change map, where the
   * change is an internally-tagged `FileChange`. The v2 method has no changes at
   * all, so this is the only source when it is present.
   */
  const changes = isRecord(params.fileChanges)
    ? Object.entries(params.fileChanges).map(([path, change]) => ({
        path,
        kind: changeKind(isRecord(change) ? change.type : undefined),
        ...(isRecord(change) && change.move_path != null
          ? { movePath: typeof change.move_path === "string" ? change.move_path : "" }
          : {}),
      }))
    : undefined;

  const permissions = isRecord(params.permissions)
    ? {
        network: params.permissions.network != null,
        fileSystem: params.permissions.fileSystem != null,
      }
    : undefined;

  const networkContext = isRecord(params.networkApprovalContext)
    ? str(params.networkApprovalContext.host)
    : undefined;

  const command = commandText(params.command) ?? commandActionsText(params.commandActions);
  // Only the v2 command method sends app-server's own command string; the
  // fallbacks above are for display. `writeStdin` is input to a running
  // terminal, which no command rule may answer.
  const v2Command =
    options.method === "item/commandExecution/requestApproval" &&
    (params.kind === undefined || params.kind === null || params.kind === "command");
  const exactCommand = v2Command && typeof params.command === "string" && params.command.length > 0;
  const humanRequired = isHumanCommand(options.method, params);
  const ruleEligible =
    !humanRequired &&
    (networkContext !== undefined
      ? v2Command && (exactCommand || command === undefined)
      : kind === "command"
        ? exactCommand
        : kind === "file-change"
          ? str(params.grantRoot) === undefined
          : false);
  const proposal = exactCommand ? proposedPrefix(params.proposedExecpolicyAmendment) : undefined;
  const actionable =
    kind === "command"
      ? command !== undefined || networkContext !== undefined
      : kind === "file-change"
        ? Boolean(changes?.length)
        : permissions !== undefined && (permissions.network || permissions.fileSystem);

  return {
    approvalId: options.approvalId,
    kind,
    method: options.method,
    // The legacy methods spell the thread `conversationId`.
    threadId: str(params.threadId) ?? str(params.conversationId) ?? null,
    turnId: str(params.turnId) ?? null,
    // Legacy methods use `callId` where v2 uses `itemId`.
    itemId: str(params.itemId) ?? str(params.callId) ?? null,
    generation: options.generation,
    requestedAt: options.requestedAt,
    expiresAt: options.expiresAt,
    ...(command ? { command } : {}),
    ...(str(params.cwd) ? { cwd: str(params.cwd) } : {}),
    ...(changes?.length ? { changes } : {}),
    ...(permissions ? { permissions } : {}),
    ...(str(params.reason) ? { reason: str(params.reason) } : {}),
    ...(str(params.grantRoot) ? { grantRoot: str(params.grantRoot) } : {}),
    ...(networkContext ? { networkHost: networkContext } : {}),
    /**
     * Every interactive method can express "yes, and stop asking": the v2 methods
     * as `acceptForSession`, the legacy ones as `approved_for_session`, and
     * permissions as `scope: "session"`. Kept as a field rather than hardcoded in
     * the UI so a future method without it can say so. A `humanCommand` is
     * that method: app-server takes only a one-time decision for it.
     */
    supportsApproveForSession: !humanRequired,
    // app-server's proposed policy amendments are deliberately not described:
    // see "No answer saves a durable rule" above. The command prefix is
    // forwarded as a hint only (`proposedCommandPrefix`), and not at all for a
    // command a person must answer, where no rule may be offered.
    actionable,
    ...(ruleEligible ? { ruleEligible: true } : {}),
    ...(humanRequired ? { humanRequired: true } : {}),
    ...(proposal && !humanRequired ? { proposedCommandPrefix: proposal } : {}),
  };
}

export interface ApprovalResponsePayload {
  /** Sent as a successful JSON-RPC result. */
  result: unknown;
}

/**
 * Maps a normalized decision onto the wire shape for one method.
 *
 * `cancel` means "stop the whole turn", which the v2 methods express directly.
 * The legacy methods have no cancel variant, so it degrades to a denial with a
 * rejection string — honest about what actually happens.
 *
 * Never answers with `acceptWithExecpolicyAmendment` or
 * `applyNetworkPolicyAmendment`, whatever the request proposed: both save a
 * rule in the user's Codex home that Orkestrator can list read-only but cannot revoke.
 */
export function buildApprovalResponse(
  method: InteractiveApprovalMethod,
  decision: ApprovalDecision,
  rawParams: unknown,
): ApprovalResponsePayload {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval": {
      // A `humanCommand` takes a one-time decision only, so "and stop asking"
      // degrades to a plain accept rather than a grant app-server must refuse.
      const oneTimeOnly = isHumanCommand(method, isRecord(rawParams) ? rawParams : {});
      const wire =
        decision === "approve"
          ? "accept"
          : decision === "approve-for-session"
            ? oneTimeOnly
              ? "accept"
              : "acceptForSession"
            : decision === "cancel"
              ? "cancel"
              : "decline";
      return { result: { decision: wire } };
    }

    case "execCommandApproval":
    case "applyPatchApproval": {
      // Legacy `ReviewDecision`: snake_case unit variants plus an externally
      // tagged `denied`. It has a real `abort`, so cancel maps cleanly.
      if (decision === "approve") return { result: { decision: "approved" } };
      if (decision === "approve-for-session") {
        return { result: { decision: "approved_for_session" } };
      }
      if (decision === "cancel") return { result: { decision: "abort" } };
      return {
        result: { decision: { denied: { rejection: "The user declined this action" } } },
      };
    }

    /**
     * Permissions answer with a grant profile, not a decision. Approving echoes
     * back exactly what was requested — never more — and denying grants an empty
     * profile, which lets the turn continue sandboxed instead of erroring out.
     */
    case "item/permissions/requestApproval": {
      const params = isRecord(rawParams) ? rawParams : {};
      const requested = isRecord(params.permissions) ? params.permissions : {};
      // The grant's breadth is the `scope` below, never wider than a session.
      const granting = isGrantingApprovalDecision(decision);
      return {
        result: {
          permissions: granting
            ? {
                ...(requested.network != null ? { network: requested.network } : {}),
                ...(requested.fileSystem != null ? { fileSystem: requested.fileSystem } : {}),
              }
            : {},
          // `session` only when the user actually asked to stop being asked.
          // A denial stays turn-scoped: refusing once is not the same as
          // refusing for the rest of the session, and the agent may have a
          // better reason next time.
          scope: decision === "approve-for-session" ? "session" : "turn",
        },
      };
    }
  }
}

/** Human-readable line for the transcript when an approval was not granted. */
export function describeApprovalOutcome(
  request: ApprovalRequest,
  decision: ApprovalResolvedDecision,
  resolution: ApprovalResolution,
): string | null {
  if (decision === "withdrawn" || resolution === "withdrawn") return null;
  if (isGrantingApprovalDecision(decision)) return null;

  // Phrased as an object of "asked for", so one template reads correctly for a
  // command, a patch and a permission grant alike.
  const subject =
    request.kind === "command"
      ? request.command
        ? `permission to run \`${request.command}\``
        : request.networkHost
          ? `permission to reach \`${request.networkHost}\``
          : "permission to run a command"
      : request.kind === "file-change"
        ? request.changes?.length
          ? `permission to change ${request.changes.length} file(s)`
          : "permission to apply a file change"
        : "additional permissions";

  switch (resolution) {
    case "timed-out":
      return `Codex asked for ${subject}. The request expired without an answer, so it was declined.`;
    case "engine-restarted":
      return `Codex asked for ${subject}, but the Codex process restarted before it was answered.`;
    case "session-closed":
      return `Codex asked for ${subject}, but the session closed before it was answered.`;
    case "auto-declined":
      return `Codex asked for ${subject}. Orkestrator declined it because interactive approval is not available.`;
    case "answered":
      return decision === "cancel"
        ? `You cancelled the turn when Codex asked for ${subject}.`
        : `You declined ${subject}.`;
  }
}
