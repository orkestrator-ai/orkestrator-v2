import {
  AGENT_INTERACTION_CONTRACT_VERSION,
  AGENT_INTERACTION_DEFAULT_TIMEOUT_MS,
  AGENT_INTERACTION_LIMITS,
  agentInteractionFileChanges,
  isAgentInteractionHold,
  isAgentInteractionResolution,
  mcpServerInteractionSource,
  parseAgentInteractionToolHints,
  type AgentInteractionApplyOutcome,
  type AgentInteractionHold,
  type AgentInteractionQuestion,
  type AgentInteractionRequest,
  type AgentInteractionResolution,
  type AgentInteractionSnapshot,
} from "@orkestrator/protocol/agent-interactions";
import {
  type AgentInteractionProviderCapability,
  type BridgeConnection,
  type PermissionRuleRequestDetail,
  ProviderUnavailableError,
  type ProviderSessionRegistration,
} from "../agent-provider-contract.js";
import {
  asRecord,
  boundedText,
  InteractionSnapshotTracker,
  isTransientHttpStatus,
  MAX_TRACKED_PROVIDER_INTERACTIONS,
  nonEmptyString,
  opaqueOptionId,
  outcome,
  requestCreatedAt,
  setBoundedMapEntry,
  truncatedJoinedText,
  truncatedText,
} from "../agent-provider-runtime.js";
import { assertOk, boundedJson, bridgeFetch } from "./transport.js";
import { acpBridgeLabel, isAcpBridgeAgent } from "./bridge-agents.js";
import { acpQuestionAnswerRequest } from "./acp-question-answer.js";
import type { HttpBridgeStateReads } from "./state-revision.js";
import { acpRuleDetail, claudeRuleDetail, codexRuleDetail } from "../permission-rules/index.js";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("native-agent");

const MCP_FORM_CONTENT_QUESTION_ID = "mcp-form-content";

/**
 * The pause state a bridge publishes beside a deadline.
 *
 * A bridge that predates pausing publishes none, so its countdown is shown
 * but not clickable until the environment restarts onto one that can. A
 * malformed hold is treated the same way: the card stays answerable, and only
 * the pause is withheld.
 */
function bridgeHold(
  published: Record<string, unknown> | null | undefined,
  timing: { createdAt: number; expiresAt?: number },
): { hold?: AgentInteractionHold } {
  if (timing.expiresAt === undefined) return {};
  const hold = published?.hold;
  if (!isAgentInteractionHold(hold, timing)) {
    return { hold: { available: false, reason: "bridge-outdated" } };
  }
  return {
    hold: {
      available: hold.available,
      ...(hold.heldAt === undefined ? {} : { heldAt: hold.heldAt }),
      ...(hold.reason === undefined ? {} : { reason: hold.reason }),
    },
  };
}

/**
 * When a Claude question or plan approval was raised.
 *
 * Bridges that pause publish `requestedAt`. Older ones did not, and the
 * deadline was always five minutes after the request, so it was derived from
 * `expiresAt` — which a pause moves a day out, and a `createdAt` in the future
 * would reject every answer as early.
 */
function claudeCreatedAt(
  requestedAt: unknown,
  expiresAt: unknown,
  firstSeen: () => number,
): number {
  if (
    Number.isSafeInteger(requestedAt) &&
    (requestedAt as number) >= 0 &&
    (!Number.isSafeInteger(expiresAt) || (requestedAt as number) < (expiresAt as number))
  ) {
    return requestedAt as number;
  }
  return Number.isSafeInteger(expiresAt)
    ? requestCreatedAt(expiresAt as number, Date.now())
    : firstSeen();
}
/**
 * The provider-neutral markers a bridge forwards beside a request, in the
 * shared shape: `humanRequired` only as `true`, and `toolHints` only as the
 * booleans that survive parsing. Anything else is absent, never an error.
 */
function forwardedMarkers(
  request: Record<string, unknown>,
): Pick<AgentInteractionRequest, "humanRequired" | "toolHints"> {
  const toolHints = parseAgentInteractionToolHints(request.toolHints);
  return {
    ...(request.humanRequired === true ? { humanRequired: true as const } : {}),
    ...(toolHints ? { toolHints } : {}),
  };
}

const MAX_RENDERED_FILE_CHANGES = 48;
const MAX_RENDERED_FILE_CHANGE_TEXT_LENGTH = 256;

/** One option preview, in characters; longer ones end in an ellipsis. */
const CLAUDE_QUESTION_PREVIEW_MAX_LENGTH = 4_096;
/** Every preview in one request together; past it the request carries none. */
const CLAUDE_QUESTION_PREVIEW_BUDGET = 32_768;

/**
 * Drop every preview from a question request whose previews together exceed
 * the budget. Previews are optional context: a request over the snapshot's
 * byte bound would be refused whole, and the question with it.
 */
function withinClaudePreviewBudget(questions: AgentInteractionQuestion[]): void {
  let total = 0;
  for (const question of questions) {
    for (const option of question.options) total += option.preview?.length ?? 0;
  }
  if (total <= CLAUDE_QUESTION_PREVIEW_BUDGET) return;
  for (const question of questions) {
    for (const option of question.options) delete option.preview;
  }
}

export class HttpBridgeInteractionAdapter implements AgentInteractionProviderCapability {
  private readonly interactionTracker = new InteractionSnapshotTracker();
  private readonly providerInteractionIds = new Map<
    string,
    { providerRequestId: string; sessionId: string; family: string; actionable?: boolean }
  >();
  private readonly resolvingInteractions = new Set<string>();
  /** What a permission rule may match per listed request; pruned with the ids above. */
  private readonly ruleDetails = new Map<string, PermissionRuleRequestDetail>();

  constructor(
    readonly agent: "claude" | "codex" | "cursor" | "grok" | "pi" | "antigravity",
    private readonly connection: BridgeConnection,
    private readonly fetchImpl: typeof fetch,
  ) {}

  registerSession(sessionId: string, interaction?: ProviderSessionRegistration): void {
    this.interactionTracker.register(sessionId, interaction);
  }

  permissionRuleDetail(
    sessionId: string,
    interactionId: string,
  ): PermissionRuleRequestDetail | null {
    if (this.providerInteractionIds.get(interactionId)?.sessionId !== sessionId) return null;
    return this.ruleDetails.get(interactionId) ?? null;
  }

  private recordRuleDetail(interactionId: string, detail: PermissionRuleRequestDetail | null) {
    if (detail) {
      setBoundedMapEntry(
        this.ruleDetails,
        interactionId,
        detail,
        MAX_TRACKED_PROVIDER_INTERACTIONS,
      );
    } else {
      this.ruleDetails.delete(interactionId);
    }
  }

  private normalizedId(sessionId: string, providerRequestId: string, category: string): string {
    if (
      sessionId.length > AGENT_INTERACTION_LIMITS.maxIdLength ||
      providerRequestId.length > AGENT_INTERACTION_LIMITS.maxIdLength
    ) {
      throw new ProviderUnavailableError(
        `${this.agent} returned an oversized interaction identity`,
      );
    }
    const id = `${this.agent}:${category}:${encodeURIComponent(sessionId)}:${providerRequestId}`;
    if (id.length > AGENT_INTERACTION_LIMITS.maxIdLength) {
      throw new ProviderUnavailableError(
        `${this.agent} returned an oversized interaction identity`,
      );
    }
    return id;
  }

  private interactionRequest(
    sessionId: string,
    providerRequestId: string,
    category: string,
    published: Record<string, unknown> | null | undefined,
    input: Omit<
      AgentInteractionRequest,
      "version" | "id" | "provider" | "origin" | "sessionId" | "state" | "revision" | "hold"
    >,
  ): AgentInteractionRequest {
    const id = this.normalizedId(sessionId, providerRequestId, category);
    setBoundedMapEntry(
      this.providerInteractionIds,
      id,
      { providerRequestId, sessionId, family: this.snapshotFamily(category) },
      MAX_TRACKED_PROVIDER_INTERACTIONS,
    );
    return {
      version: AGENT_INTERACTION_CONTRACT_VERSION,
      id,
      provider: this.agent,
      origin: this.interactionTracker.registration(sessionId).origin,
      sessionId,
      state: "pending",
      revision: 0,
      ...input,
      ...bridgeHold(published, input),
    };
  }

  private mapClaudeQuestion(sessionId: string, raw: unknown): AgentInteractionRequest {
    const request = asRecord(raw);
    const providerRequestId = nonEmptyString(request?.id);
    const questions = request?.questions;
    const expiresAt = request?.expiresAt;
    if (
      !request ||
      !providerRequestId ||
      !Array.isArray(questions) ||
      questions.length === 0 ||
      questions.length > AGENT_INTERACTION_LIMITS.maxQuestionsPerRequest ||
      (expiresAt !== undefined && !Number.isSafeInteger(expiresAt))
    ) {
      throw new ProviderUnavailableError("Claude returned a malformed question request");
    }
    const mapped: AgentInteractionQuestion[] = questions.map((entry, questionIndex) => {
      const question = asRecord(entry);
      const options = question?.options;
      const prompt = nonEmptyString(question?.question);
      if (
        !question ||
        !prompt ||
        !Array.isArray(options) ||
        options.length > AGENT_INTERACTION_LIMITS.maxOptionsPerQuestion
      ) {
        throw new ProviderUnavailableError("Claude returned a malformed question request");
      }
      return {
        id: `q${questionIndex}`,
        prompt: boundedText(prompt, prompt),
        description:
          question.header === undefined ? undefined : truncatedText(question.header, "Question"),
        required: true,
        multiple: question.multiSelect === true,
        secret: false,
        allowFreeText: true,
        options: options.map((entry, optionIndex) => {
          const option = asRecord(entry);
          const label = nonEmptyString(option?.label);
          const rawProviderValue =
            option && "value" in option ? nonEmptyString(option.value) : label;
          if (!option || !label || !rawProviderValue) {
            throw new ProviderUnavailableError("Claude returned a malformed question option");
          }
          const providerValue = boundedText(
            rawProviderValue,
            rawProviderValue,
            AGENT_INTERACTION_LIMITS.maxProviderValueLength,
          );
          return {
            id: opaqueOptionId(questionIndex, optionIndex),
            label: boundedText(label, label),
            providerValue,
            description:
              option?.description === undefined
                ? undefined
                : truncatedText(option.description, "Option"),
            // Markdown/ASCII (`previewFormat: "markdown"`); the card shows it
            // verbatim in a monospace block.
            ...(typeof option.preview === "string" && option.preview.trim()
              ? {
                  preview: truncatedText(
                    option.preview,
                    "Preview",
                    CLAUDE_QUESTION_PREVIEW_MAX_LENGTH,
                  ),
                }
              : {}),
          };
        }),
      };
    });
    withinClaudePreviewBudget(mapped);
    const id = this.normalizedId(sessionId, providerRequestId, "question");
    const createdAt = claudeCreatedAt(request.requestedAt, expiresAt, () =>
      this.interactionTracker.firstSeen(id),
    );
    const expiry = Number.isSafeInteger(expiresAt)
      ? (expiresAt as number)
      : createdAt + AGENT_INTERACTION_DEFAULT_TIMEOUT_MS;
    return this.interactionRequest(sessionId, providerRequestId, "question", request, {
      kind: "question",
      presentation: { title: "Claude needs input", questions: mapped },
      createdAt,
      updatedAt: createdAt,
      expiresAt: expiry,
    });
  }

  private mapClaudeApproval(sessionId: string, raw: unknown): AgentInteractionRequest {
    const request = asRecord(raw);
    const providerRequestId = nonEmptyString(request?.id);
    const expiresAt = request?.expiresAt;
    const rawPlan = request?.plan;
    const planTruncated = request?.planTruncated;
    if (
      !providerRequestId ||
      (expiresAt !== undefined && !Number.isSafeInteger(expiresAt)) ||
      (rawPlan !== undefined && typeof rawPlan !== "string") ||
      (planTruncated !== undefined && typeof planTruncated !== "boolean")
    ) {
      throw new ProviderUnavailableError("Claude returned a malformed plan approval");
    }
    const plan =
      typeof rawPlan === "string" && rawPlan.trim().length > 0
        ? truncatedText(rawPlan, rawPlan)
        : null;
    const planWasTruncated =
      planTruncated === true ||
      (typeof rawPlan === "string" && rawPlan.length > AGENT_INTERACTION_LIMITS.maxTextLength);
    const actionable = plan !== null && !planWasTruncated;
    const id = this.normalizedId(sessionId, providerRequestId, "plan");
    const createdAt = claudeCreatedAt(request?.requestedAt, expiresAt, () =>
      this.interactionTracker.firstSeen(id),
    );
    const expiry = Number.isSafeInteger(expiresAt)
      ? (expiresAt as number)
      : createdAt + AGENT_INTERACTION_DEFAULT_TIMEOUT_MS;
    const mapped = this.interactionRequest(sessionId, providerRequestId, "plan", request, {
      kind: "plan-approval",
      presentation: {
        title: actionable
          ? "Approve Claude's plan"
          : plan
            ? "Claude's plan is too large to approve"
            : "Claude's plan is unavailable for approval",
        body:
          plan ??
          "Claude asked to leave plan mode without providing a readable plan. Approval is disabled.",
        questions: [],
        confirmLabel: "Approve",
        declineLabel: "Deny",
        confirmDisabled: !actionable,
        planAvailable: plan !== null,
      },
      createdAt,
      updatedAt: createdAt,
      expiresAt: expiry,
    });
    const identity = this.providerInteractionIds.get(mapped.id);
    if (identity) identity.actionable = actionable;
    return mapped;
  }

  /** An MCP elicitation or `ask`-policy tool approval from `/interactions`. */
  private mapClaudeInteraction(sessionId: string, raw: unknown): AgentInteractionRequest {
    const request = asRecord(raw);
    const providerRequestId = nonEmptyString(request?.id);
    const requestedAt = request?.requestedAt;
    const expiresAt = request?.expiresAt;
    if (
      !request ||
      !providerRequestId ||
      !Number.isSafeInteger(requestedAt) ||
      !Number.isSafeInteger(expiresAt)
    ) {
      throw new ProviderUnavailableError("Claude returned a malformed interaction request");
    }
    const timing = {
      createdAt: requestedAt as number,
      updatedAt: requestedAt as number,
      expiresAt: expiresAt as number,
      blocking: true,
    };
    const kind = request.kind;
    if (kind === "mcp-form" || kind === "mcp-url") {
      return this.mapServerElicitation(sessionId, providerRequestId, request, kind, timing);
    }
    if (kind !== "command-approval" && kind !== "file-approval" && kind !== "permission") {
      throw new ProviderUnavailableError("Claude returned an unknown interaction kind");
    }
    const toolName = nonEmptyString(request.toolName);
    const command = nonEmptyString(request.command);
    const rawPaths = Array.isArray(request.paths) ? request.paths : [];
    const paths = rawPaths
      .slice(0, MAX_RENDERED_FILE_CHANGES)
      .map((path) => truncatedText(path, "File", MAX_RENDERED_FILE_CHANGE_TEXT_LENGTH));
    if (
      !toolName ||
      (kind === "command-approval" && !command) ||
      (kind === "file-approval" && paths.length === 0)
    ) {
      throw new ProviderUnavailableError("Claude returned a malformed tool approval");
    }
    const tool = truncatedText(toolName, "tool", 256);
    const optionalLine = (label: string, value: unknown): string[] =>
      nonEmptyString(value) ? [`${label}: ${truncatedText(value, label)}`] : [];
    // The serving MCP server travels as a structured source the card shows on
    // its own line; the body names it only when the bridge's value cannot be
    // one, so no request loses it.
    const source = mcpServerInteractionSource(request.mcpServer, request.mcpServerSource);
    const body = truncatedJoinedText([
      ...(nonEmptyString(request.description) ? [truncatedText(request.description, tool)] : []),
      ...(kind === "permission" ? [`Tool: ${tool}`] : []),
      ...(source ? [] : optionalLine("MCP server", request.mcpServer)),
      ...optionalLine("Command", command),
      ...paths.map((path) => `File: ${path}`),
      ...(rawPaths.length > paths.length
        ? [`… and ${rawPaths.length - paths.length} more files`]
        : []),
      ...optionalLine("Reason", request.reason),
      ...optionalLine("Blocked path", request.blockedPath),
      ...optionalLine("Input", request.input),
    ]);
    const mapped = this.interactionRequest(sessionId, providerRequestId, "approval", request, {
      kind,
      presentation: {
        // The sentence the CLI composed names the operation better than a
        // title rebuilt from the tool name.
        title: nonEmptyString(request.title)
          ? truncatedText(request.title, tool, 512)
          : kind === "command-approval"
            ? "Approve command"
            : kind === "file-approval"
              ? "Approve file changes"
              : `Allow ${tool}`,
        body,
        questions: [],
        confirmLabel: "Approve",
        declineLabel: "Deny",
      },
      ...(source ? { source } : {}),
      ...forwardedMarkers(request),
      ...timing,
    });
    this.recordRuleDetail(mapped.id, claudeRuleDetail(request, kind));
    return mapped;
  }

  private mapToolApproval(sessionId: string, raw: unknown): AgentInteractionRequest {
    const request = asRecord(raw);
    const providerRequestId = nonEmptyString(request?.approvalId);
    const requestedAt = request?.requestedAt;
    const expiresAt = request?.expiresAt;
    if (
      !request ||
      !providerRequestId ||
      !Number.isSafeInteger(requestedAt) ||
      !Number.isSafeInteger(expiresAt)
    ) {
      throw new ProviderUnavailableError("Bridge returned a malformed approval request");
    }
    const providerKind = request?.kind;
    const kind =
      providerKind === "command"
        ? "command-approval"
        : providerKind === "file-change"
          ? "file-approval"
          : providerKind === "permissions" || providerKind === "permission"
            ? "permission"
            : null;
    // A singular permission carries the question as title and reason
    // (Pi dialogs, Cursor external reads and MCP calls).
    const dialog = providerKind === "permission";
    if (!kind) throw new ProviderUnavailableError("Bridge returned an unknown approval kind");
    const command = nonEmptyString(request.command);
    const cwd = nonEmptyString(request.cwd);
    const reason = nonEmptyString(request.reason);
    const grantRoot = nonEmptyString(request.grantRoot);
    const networkHost = nonEmptyString(request.networkHost);
    const rawChanges = Array.isArray(request.changes) ? request.changes : [];
    const changes = rawChanges.slice(0, MAX_RENDERED_FILE_CHANGES).map((rawChange) => {
      const change = asRecord(rawChange);
      const path = nonEmptyString(change?.path);
      if (!change || !path) {
        throw new ProviderUnavailableError("Bridge returned a malformed file change");
      }
      const changeKind = nonEmptyString(change.kind) ?? "update";
      return truncatedText(
        `${changeKind}: ${path}`,
        "File change",
        // A single change can show its entire path in the card body.
        rawChanges.length === 1
          ? AGENT_INTERACTION_LIMITS.maxFileChangePathLength + 16
          : MAX_RENDERED_FILE_CHANGE_TEXT_LENGTH,
      );
    });
    const hiddenChangeCount = rawChanges.length - changes.length;
    const permissions = asRecord(request.permissions);
    const requestedPermissions = permissions
      ? [
          permissions.network === true ? "network" : null,
          permissions.fileSystem === true ? "file system" : null,
        ].filter((entry): entry is string => entry !== null)
      : [];
    const inferredActionable =
      kind === "command-approval"
        ? // A managed-network approval names only the host (Codex 0.166.0).
          command !== null || networkHost !== null
        : kind === "file-approval"
          ? rawChanges.length > 0
          : requestedPermissions.length > 0 || (dialog && reason !== null);
    const actionable = inferredActionable && request.actionable !== false;
    // A person must answer it (Codex `humanCommand`): one-time answers only,
    // so no session-wide approval either, whatever the bridge advertised.
    const markers = forwardedMarkers(request);
    // `request.amendments` (bridges before #1325, such as an older
    // container image) is ignored on purpose. Accepting one saves a rule in the
    // user's Codex home that Orkestrator can list read-only but cannot revoke, so the
    // card offers plain approval only.
    const body = truncatedJoinedText([
      ...(reason ? [`Reason: ${boundedText(reason, "Reason")}`] : []),
      ...(command ? [`Command: ${boundedText(command, "Command")}`] : []),
      ...(cwd ? [`Working directory: ${boundedText(cwd, "Working directory")}`] : []),
      ...changes.map((change) => `Change: ${change}`),
      ...(hiddenChangeCount > 0 ? [`… and ${hiddenChangeCount} more files`] : []),
      ...(requestedPermissions.length > 0
        ? [`Permissions: ${requestedPermissions.join(", ")}`]
        : []),
      ...(grantRoot ? [`Grant root: ${boundedText(grantRoot, "Grant root")}`] : []),
      ...(networkHost ? [`Network host: ${boundedText(networkHost, "Network host")}`] : []),
      ...(!actionable ? ["Approval is missing actionable operation details."] : []),
    ]);
    const mapped = this.interactionRequest(sessionId, providerRequestId, "approval", request, {
      kind,
      presentation: {
        title:
          kind === "command-approval"
            ? command === null && networkHost !== null
              ? "Approve network access"
              : "Approve command"
            : kind === "file-approval"
              ? "Approve file changes"
              : dialog && nonEmptyString(request.title)
                ? boundedText(request.title, "Approve permissions")
                : "Approve permissions",
        body: body === undefined ? undefined : boundedText(body, "Approval requested"),
        questions: [],
        confirmLabel: "Approve",
        declineLabel: "Deny",
        confirmDisabled: !actionable,
        ...(kind === "file-approval"
          ? agentInteractionFileChanges(request.diffs, request.diffsOmitted)
          : {}),
        ...(request.supportsApproveForSession === true && !markers.humanRequired
          ? { approveForSessionLabel: "Approve for session" }
          : {}),
      },
      ...markers,
      createdAt: requestedAt as number,
      updatedAt: requestedAt as number,
      expiresAt: expiresAt as number,
    });
    const identity = this.providerInteractionIds.get(mapped.id);
    if (identity) identity.actionable = actionable;
    this.recordRuleDetail(mapped.id, codexRuleDetail(request, kind, actionable));
    return mapped;
  }

  private mapAcpApproval(sessionId: string, raw: unknown): AgentInteractionRequest {
    const request = asRecord(raw);
    // Cursor and older ACP bridges use the same approval envelope as Codex. Keep the
    // read boundary compatible while normalizing both generations to the
    // shared interaction contract.
    if (nonEmptyString(request?.approvalId)) {
      return this.mapToolApproval(sessionId, raw);
    }
    const providerRequestId = nonEmptyString(request?.id);
    const title = nonEmptyString(request?.title);
    const options = request?.options;
    if (
      !request ||
      !providerRequestId ||
      !title ||
      !Array.isArray(options) ||
      options.length === 0 ||
      options.length > AGENT_INTERACTION_LIMITS.maxOptionsPerQuestion
    ) {
      throw new ProviderUnavailableError(`${this.agent} returned a malformed approval`);
    }
    const id = this.normalizedId(sessionId, providerRequestId, "approval");
    const createdAt = Number.isSafeInteger(request.requestedAt)
      ? (request.requestedAt as number)
      : this.interactionTracker.firstSeen(id);
    const expiresAt = Number.isSafeInteger(request.expiresAt)
      ? (request.expiresAt as number)
      : createdAt + AGENT_INTERACTION_DEFAULT_TIMEOUT_MS;
    // The bridge derives the kind from ACP's `toolCall.kind` and sends what
    // the call runs. A bridge that predates it, or a command or file change
    // missing that detail, stays a generic permission.
    const command = request.kind === "command" ? nonEmptyString(request.command) : null;
    const rawPaths =
      request.kind === "file-change" && Array.isArray(request.paths)
        ? request.paths.filter((path): path is string => nonEmptyString(path) !== null)
        : [];
    const paths = rawPaths
      .slice(0, MAX_RENDERED_FILE_CHANGES)
      .map((path) => truncatedText(path, "File", MAX_RENDERED_FILE_CHANGE_TEXT_LENGTH));
    const kind = command ? "command-approval" : paths.length > 0 ? "file-approval" : "permission";
    // One compact diff per change the bridge sent (Antigravity 1.5.22+ sends
    // one per hunk), bounded again here. Display only: whether the request may
    // be approved still rests on `paths`. A bridge without `diffs` adds nothing.
    const fileChanges =
      kind === "file-approval"
        ? agentInteractionFileChanges(request.diffs, request.diffsOmitted)
        : {};
    const incomplete =
      request.commandTruncated === true ||
      (Number.isSafeInteger(request.pathsOmitted) && (request.pathsOmitted as number) > 0);
    const body = truncatedJoinedText([
      ...(request.commandTruncated === true
        ? ["Command details were truncated. This operation cannot be approved."]
        : []),
      ...(Number.isSafeInteger(request.pathsOmitted) && (request.pathsOmitted as number) > 0
        ? [
            `${request.pathsOmitted} additional file paths were omitted. This operation cannot be approved.`,
          ]
        : []),
      ...(command ? [`Command: ${truncatedText(command, "Command")}`] : []),
      ...paths.map((path) => `File: ${path}`),
      ...(rawPaths.length > paths.length
        ? [`… and ${rawPaths.length - paths.length} more files`]
        : []),
    ]);
    const mapped = this.interactionRequest(sessionId, providerRequestId, "approval", request, {
      kind,
      presentation: {
        title: boundedText(title, "Approval requested"),
        ...(body ? { body } : {}),
        questions: [
          {
            id: "decision",
            prompt: "Choose how the agent should proceed",
            required: true,
            multiple: false,
            secret: false,
            allowFreeText: false,
            options: options.map((entry, optionIndex) => {
              const option = asRecord(entry);
              const optionId = nonEmptyString(option?.optionId);
              const label = nonEmptyString(option?.name);
              if (!option || !optionId || !label) {
                throw new ProviderUnavailableError(
                  `${this.agent} returned a malformed approval option`,
                );
              }
              return {
                id: opaqueOptionId(0, optionIndex),
                label: boundedText(label, label),
                providerValue: boundedText(
                  optionId,
                  optionId,
                  AGENT_INTERACTION_LIMITS.maxProviderValueLength,
                ),
              };
            }),
          },
        ],
        confirmLabel: "Continue",
        confirmDisabled: incomplete,
        declineLabel: "Deny",
        ...fileChanges,
      },
      createdAt,
      updatedAt: createdAt,
      expiresAt,
    });
    const identity = this.providerInteractionIds.get(mapped.id);
    if (identity) identity.actionable = !incomplete;
    // ACP's own option kinds; only an explicit `allow_once` may answer for a rule.
    const allowOnceIndex = options.findIndex((entry) => asRecord(entry)?.kind === "allow_once");
    this.recordRuleDetail(
      mapped.id,
      incomplete
        ? null
        : acpRuleDetail(
            request,
            allowOnceIndex === -1 ? null : opaqueOptionId(0, allowOnceIndex),
            "decision",
          ),
    );
    return mapped;
  }

  private mapGrokInteraction(sessionId: string, raw: unknown): AgentInteractionRequest {
    const label = acpBridgeLabel(this.agent);
    const request = asRecord(raw);
    const providerRequestId = nonEmptyString(request?.id);
    const requestedAt = request?.requestedAt;
    const expiresAt = request?.expiresAt;
    if (
      !request ||
      !providerRequestId ||
      !Number.isSafeInteger(requestedAt) ||
      !Number.isSafeInteger(expiresAt)
    ) {
      throw new ProviderUnavailableError(`${label} returned a malformed interaction`);
    }
    if (request.kind === "mcp-form" || request.kind === "mcp-url") {
      return this.mapServerElicitation(sessionId, providerRequestId, request, request.kind, {
        createdAt: requestedAt as number,
        updatedAt: requestedAt as number,
        expiresAt: expiresAt as number,
        blocking: true,
      });
    }
    if (request.kind === "plan-approval") {
      const rawPlan = typeof request.plan === "string" ? request.plan : "";
      const truncated = request.planTruncated === true;
      const plan = truncatedText(rawPlan, rawPlan || "Grok did not provide plan text.");
      const mapped = this.interactionRequest(sessionId, providerRequestId, "plan", request, {
        kind: "plan-approval",
        presentation: {
          title: truncated ? "Grok's plan is too large to approve" : "Approve Grok's plan",
          body: plan,
          questions: [],
          confirmLabel: "Approve",
          declineLabel: "Request changes",
          confirmDisabled: truncated,
          planAvailable: rawPlan.trim().length > 0,
        },
        createdAt: requestedAt as number,
        updatedAt: requestedAt as number,
        expiresAt: expiresAt as number,
      });
      const identity = this.providerInteractionIds.get(mapped.id);
      if (identity) identity.actionable = !truncated;
      return mapped;
    }
    if (request.kind !== "question" || !Array.isArray(request.questions)) {
      throw new ProviderUnavailableError(`${label} returned an unknown interaction kind`);
    }
    const questions: AgentInteractionQuestion[] = request.questions.map(
      (candidate, questionIndex) => {
        const question = asRecord(candidate);
        const id = nonEmptyString(question?.id);
        const prompt = nonEmptyString(question?.question);
        const options = question?.options;
        if (!id || !prompt || !Array.isArray(options)) {
          throw new ProviderUnavailableError(`${label} returned a malformed question`);
        }
        return {
          id: boundedText(id, id, AGENT_INTERACTION_LIMITS.maxIdLength),
          prompt: boundedText(prompt, `${label} needs input`),
          required: true,
          multiple: question?.multiple === true,
          secret: false,
          allowFreeText: options.length === 0,
          options: options.map((rawOption, optionIndex) => {
            const option = asRecord(rawOption);
            const providerValue = nonEmptyString(option?.id);
            const optionLabel = nonEmptyString(option?.label);
            if (!providerValue || !optionLabel) {
              throw new ProviderUnavailableError(`${label} returned a malformed question option`);
            }
            return {
              id: opaqueOptionId(questionIndex, optionIndex),
              label: boundedText(optionLabel, optionLabel),
              providerValue: boundedText(
                providerValue,
                providerValue,
                AGENT_INTERACTION_LIMITS.maxProviderValueLength,
              ),
              ...(typeof option?.description === "string"
                ? { description: truncatedText(option.description, "Option") }
                : {}),
            };
          }),
        };
      },
    );
    return this.interactionRequest(sessionId, providerRequestId, "question", request, {
      kind: "question",
      presentation: { title: `${label} needs input`, questions },
      createdAt: requestedAt as number,
      updatedAt: requestedAt as number,
      expiresAt: expiresAt as number,
    });
  }

  private mapCodexInteraction(sessionId: string, raw: unknown): AgentInteractionRequest {
    const request = asRecord(raw);
    const providerRequestId = nonEmptyString(request?.interactionId);
    const requestedAt = request?.requestedAt;
    const expiresAt = request?.expiresAt;
    const kind = request?.kind;
    // A parked requestUserInput RPC holds its turn even when Codex's Default
    // mode reports isBlocking:false: Codex awaits the answer with no timeout of
    // its own. Current bridges publish such a question as blocking; bridges
    // before #1326 passed the wire's false through, so a question is
    // blocking whatever it says. Transcript async questions do not pass through
    // this adapter and keep running. An MCP elicitation keeps the bridge's
    // flag, and an omitted one is blocking, as before the field existed.
    const isBlocking = kind === "question" || request?.isBlocking !== false;
    if (
      !request ||
      !providerRequestId ||
      !Number.isSafeInteger(requestedAt) ||
      (expiresAt !== undefined && !Number.isSafeInteger(expiresAt)) ||
      (request.isBlocking !== undefined && typeof request.isBlocking !== "boolean") ||
      (request.isBlocking !== true && expiresAt === undefined) ||
      (kind !== "question" && kind !== "mcp-form" && kind !== "mcp-url")
    ) {
      throw new ProviderUnavailableError("Codex returned a malformed interaction request");
    }
    const questions: AgentInteractionQuestion[] =
      kind === "question"
        ? this.mapCodexQuestions(request.questions)
        : kind === "mcp-form"
          ? [this.mapMcpForm(request.schema)]
          : [];
    const url = kind === "mcp-url" ? nonEmptyString(request.url) : null;
    if (kind === "mcp-url" && !url) {
      throw new ProviderUnavailableError("Codex returned a malformed URL elicitation");
    }
    // An MCP tool approval carries the tool's annotations (Codex 0.167.0).
    const toolHints = parseAgentInteractionToolHints(request.toolHints);
    return this.interactionRequest(sessionId, providerRequestId, "interaction", request, {
      kind,
      presentation: {
        title:
          kind === "question"
            ? this.agent === "pi"
              ? request.blockedKind === "auth"
                ? "Pi needs you to sign in"
                : "Pi needs input"
              : "Codex needs input"
            : kind === "mcp-form"
              ? "MCP server needs input"
              : "MCP authorization",
        body:
          request.message === undefined ? undefined : truncatedText(request.message, "MCP request"),
        questions,
        url: url === null ? undefined : boundedText(url, "MCP URL"),
        confirmLabel: "Continue",
        declineLabel: "Decline",
      },
      ...(toolHints ? { toolHints } : {}),
      createdAt: requestedAt as number,
      updatedAt: requestedAt as number,
      blocking: isBlocking as boolean,
      ...(expiresAt === undefined ? {} : { expiresAt: expiresAt as number }),
    });
  }

  /** An MCP elicitation as Claude and Grok report it: the server's own name and words. */
  private mapServerElicitation(
    sessionId: string,
    providerRequestId: string,
    request: Record<string, unknown>,
    kind: "mcp-form" | "mcp-url",
    timing: { createdAt: number; updatedAt: number; expiresAt: number; blocking: boolean },
  ): AgentInteractionRequest {
    const server = truncatedText(request.serverName, "An MCP server", 256);
    const url = kind === "mcp-url" ? nonEmptyString(request.url) : null;
    if (kind === "mcp-url" && !url) {
      throw new ProviderUnavailableError(`${this.agent} returned a malformed URL elicitation`);
    }
    return this.interactionRequest(sessionId, providerRequestId, "interaction", request, {
      kind,
      presentation: {
        title: nonEmptyString(request.title)
          ? truncatedText(request.title, server, 256)
          : kind === "mcp-form"
            ? `${server} needs input`
            : `Sign in to ${server}`,
        body: nonEmptyString(request.message)
          ? truncatedText(request.message, "MCP request")
          : undefined,
        questions: kind === "mcp-form" ? [this.mapMcpForm(request.schema)] : [],
        url: url === null ? undefined : boundedText(url, "MCP URL"),
        confirmLabel: "Continue",
        declineLabel: "Decline",
      },
      ...timing,
    });
  }

  private mapMcpForm(schemaValue: unknown): AgentInteractionQuestion {
    const schema = asRecord(schemaValue) ?? {};
    const serializedSchema = JSON.stringify(schema);
    if (
      !serializedSchema ||
      new TextEncoder().encode(serializedSchema).byteLength > AGENT_INTERACTION_LIMITS.maxTextLength
    ) {
      throw new ProviderUnavailableError(`${this.agent} returned an oversized MCP form schema`);
    }
    return {
      id: MCP_FORM_CONTENT_QUESTION_ID,
      prompt: "Enter a JSON object matching the MCP form schema",
      description: serializedSchema,
      required: true,
      multiple: false,
      secret: false,
      allowFreeText: true,
      options: [],
    };
  }

  private mapCodexQuestions(value: unknown): AgentInteractionQuestion[] {
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      value.length > AGENT_INTERACTION_LIMITS.maxQuestionsPerRequest
    ) {
      throw new ProviderUnavailableError("Codex returned malformed questions");
    }
    return value.map((entry, questionIndex) => {
      const question = asRecord(entry);
      const providerQuestionId = nonEmptyString(question?.id);
      const prompt = nonEmptyString(question?.question);
      const options = question?.options ?? [];
      if (
        !providerQuestionId ||
        !prompt ||
        providerQuestionId.length > AGENT_INTERACTION_LIMITS.maxIdLength ||
        !Array.isArray(options) ||
        options.length > AGENT_INTERACTION_LIMITS.maxOptionsPerQuestion
      ) {
        throw new ProviderUnavailableError("Codex returned malformed questions");
      }
      return {
        id: providerQuestionId,
        prompt: boundedText(prompt, prompt),
        description:
          question?.header === undefined ? undefined : truncatedText(question.header, "Question"),
        required: true,
        // request_user_input serializes every answer as an array, but each
        // Codex option list is mutually exclusive. Wire shape is not choice
        // semantics; normalize that distinction before the shared UI.
        multiple: false,
        secret: question?.isSecret === true,
        allowFreeText: question?.isOther === true || options.length === 0,
        options: options.map((entry, optionIndex) => {
          const option = asRecord(entry);
          const label = nonEmptyString(option?.label);
          if (!option || !label) {
            throw new ProviderUnavailableError("Codex returned a malformed question option");
          }
          const value = this.agent === "pi" ? (nonEmptyString(option.value) ?? label) : label;
          return {
            id: opaqueOptionId(questionIndex, optionIndex),
            label: boundedText(label, label),
            providerValue: boundedText(
              value,
              label,
              AGENT_INTERACTION_LIMITS.maxProviderValueLength,
            ),
            description:
              option?.description === undefined
                ? undefined
                : truncatedText(option.description, "Option"),
          };
        }),
      };
    });
  }

  /** Side routes kept while the bridge's state revision stands (push-events.md, design D7). */
  sideRouteCache?: Pick<HttpBridgeStateReads, "sideRoutes">;

  async listPendingInteractions(sessionId: string): Promise<AgentInteractionSnapshot> {
    const read = () => this.readSideRoutes(sessionId);
    const payloads = await (this.sideRouteCache?.sideRoutes(sessionId, read) ?? read());
    if (payloads === "missing") return this.interactionTracker.snapshot(sessionId, []);
    return this.snapshotFromSideRoutes(sessionId, payloads);
  }

  private async readSideRoutes(sessionId: string): Promise<unknown[][] | "missing"> {
    const paths =
      this.agent === "claude"
        ? (["questions", "plan-approvals", "interactions"] as const)
        : (["approvals", "interactions"] as const);
    const fetched = await Promise.all(
      paths.map((path) =>
        bridgeFetch(
          this.connection,
          `/session/${encodeURIComponent(sessionId)}/${path}`,
          {},
          this.fetchImpl,
        ),
      ),
    );
    if (fetched.every((response) => response.status === 404)) return "missing";
    // Every supported Claude bridge serves `/interactions`, so a partial 404 fails the snapshot.
    for (const response of fetched) assertOk(response, `${this.agent} interaction snapshot`);
    const snapshotBudget = { remaining: AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes };
    const fields =
      this.agent === "claude"
        ? ["questions", "approvals", "interactions"]
        : ["approvals", "interactions"];
    return Promise.all(
      fetched.map(async (response, index) => {
        const payload = await boundedJson(
          response,
          `${this.agent} interaction snapshot`,
          snapshotBudget,
        );
        const requests = asRecord(payload)?.[fields[index]!];
        if (!Array.isArray(requests)) {
          throw new ProviderUnavailableError(
            `${this.agent} returned a malformed interaction snapshot`,
          );
        }
        return requests as unknown[];
      }),
    );
  }

  private snapshotFromSideRoutes(
    sessionId: string,
    [firstRequests = [], secondRequests = [], claudeInteractions = []]: readonly unknown[][],
  ): AgentInteractionSnapshot {
    const requests: AgentInteractionRequest[] = [];
    let droppedRequests = 0;
    const mapRequest = (
      raw: unknown,
      mapper: (request: unknown) => AgentInteractionRequest,
    ): void => {
      if (requests.length >= AGENT_INTERACTION_LIMITS.maxPendingRequests) {
        droppedRequests += 1;
        return;
      }
      try {
        requests.push(mapper(raw));
      } catch (error) {
        if (!(error instanceof ProviderUnavailableError)) throw error;
        droppedRequests += 1;
      }
    };
    if (this.agent === "claude") {
      for (const request of firstRequests) {
        mapRequest(request, (raw) => this.mapClaudeQuestion(sessionId, raw));
      }
      for (const request of secondRequests) {
        mapRequest(request, (raw) => this.mapClaudeApproval(sessionId, raw));
      }
      for (const request of claudeInteractions) {
        mapRequest(request, (raw) => this.mapClaudeInteraction(sessionId, raw));
      }
    } else if (this.agent === "cursor" || isAcpBridgeAgent(this.agent)) {
      for (const request of firstRequests) {
        mapRequest(request, (raw) => this.mapAcpApproval(sessionId, raw));
      }
      if (isAcpBridgeAgent(this.agent)) {
        for (const request of secondRequests) {
          mapRequest(request, (raw) => this.mapGrokInteraction(sessionId, raw));
        }
      } else if (secondRequests.length > 0) {
        droppedRequests += secondRequests.length;
      }
    } else {
      // Codex and Pi. The Pi bridge serves the same approval payload shape and
      // an always-empty second family, so it needs no branch of its own — the
      // mappers below are named for where the shape came from, not for the one
      // agent that produces it.
      for (const request of firstRequests) {
        mapRequest(request, (raw) => this.mapToolApproval(sessionId, raw));
      }
      for (const request of secondRequests) {
        mapRequest(request, (raw) => this.mapCodexInteraction(sessionId, raw));
      }
    }
    if (droppedRequests > 0) {
      log.warn("interaction.requests-dropped", { agent: this.agent, dropped: droppedRequests });
      if (requests.length === 0) {
        throw new ProviderUnavailableError(
          `${this.agent} returned no mappable interaction requests`,
        );
      }
    }
    const snapshot = this.interactionTracker.snapshot(sessionId, requests);
    const currentIds = new Set(snapshot.requests.map((request) => request.id));
    for (const [interactionId, identity] of this.providerInteractionIds) {
      if (identity.sessionId === sessionId && !currentIds.has(interactionId)) {
        this.providerInteractionIds.delete(interactionId);
        this.ruleDetails.delete(interactionId);
      }
    }
    for (const interactionId of this.ruleDetails.keys()) {
      if (!this.providerInteractionIds.has(interactionId)) this.ruleDetails.delete(interactionId);
    }
    return snapshot;
  }

  async resolveInteraction(
    sessionId: string,
    interactionId: string,
    resolution: AgentInteractionResolution,
  ): Promise<AgentInteractionApplyOutcome> {
    const knownSession = this.interactionTracker.sessionFor(interactionId);
    if (knownSession !== undefined && knownSession !== sessionId) {
      return outcome("rejected", sessionId, interactionId, 0);
    }
    const snapshot = await this.listPendingInteractions(sessionId);
    const request = snapshot.requests.find((candidate) => candidate.id === interactionId);
    if (!request) return outcome("stale", sessionId, interactionId, snapshot.revision);
    if (request.expiresAt !== undefined && request.expiresAt <= Date.now()) {
      return outcome("stale", sessionId, interactionId, snapshot.revision);
    }
    // A session-wide grant only where the card offers one. Pi and the ACP
    // bridges would read it as a denial, which must not be reported applied.
    if (
      !isAgentInteractionResolution(resolution, request) ||
      (resolution.action === "approve-for-session" && !request.presentation.approveForSessionLabel)
    ) {
      return outcome("rejected", sessionId, interactionId, snapshot.revision);
    }
    if (this.resolvingInteractions.has(interactionId)) {
      return outcome("already-resolved", sessionId, interactionId, snapshot.revision);
    }
    const identity = this.providerInteractionIds.get(interactionId);
    if (!identity) {
      return outcome("stale", sessionId, interactionId, snapshot.revision);
    }
    if (
      (resolution.action === "answer" || resolution.action === "approve-for-session") &&
      identity.actionable === false
    ) {
      return outcome("rejected", sessionId, interactionId, snapshot.revision);
    }
    this.resolvingInteractions.add(interactionId);
    try {
      let target: { path: string; method: "POST" | "DELETE"; body?: string };
      try {
        target = await this.httpResolutionTarget(
          sessionId,
          identity.providerRequestId,
          request,
          resolution,
        );
      } catch {
        return outcome("rejected", sessionId, interactionId, snapshot.revision);
      }
      let response: Response;
      try {
        response = await bridgeFetch(
          this.connection,
          target.path,
          { method: target.method, body: target.body },
          this.fetchImpl,
        );
      } catch {
        const reconciled = await this.listPendingInteractions(sessionId).catch(() => null);
        if (reconciled && !reconciled.requests.some((item) => item.id === interactionId)) {
          return outcome("applied", sessionId, interactionId, reconciled.revision);
        }
        return outcome("provider-unavailable", sessionId, interactionId, snapshot.revision);
      }
      if (response.status === 409 || response.status === 404) {
        const reconciled = await this.listPendingInteractions(sessionId).catch(() => snapshot);
        return outcome("stale", sessionId, interactionId, reconciled.revision);
      }
      if (!response.ok) {
        return outcome(
          isTransientHttpStatus(response.status) ? "provider-unavailable" : "rejected",
          sessionId,
          interactionId,
          snapshot.revision,
        );
      }
      const reconciled = await this.listPendingInteractions(sessionId).catch(() => null);
      if (!reconciled) {
        return outcome("provider-unavailable", sessionId, interactionId, snapshot.revision);
      }
      return outcome(
        reconciled.requests.some((item) => item.id === interactionId)
          ? "provider-unavailable"
          : "applied",
        sessionId,
        interactionId,
        reconciled.revision,
      );
    } finally {
      this.resolvingInteractions.delete(interactionId);
    }
  }

  /**
   * Pause (`held`) or resume a request's countdown on the bridge that owns
   * its deadline. Never answers the request: the bridge only moves the
   * deadline, and the expiry it still ends in declines exactly as before.
   */
  async holdInteraction(
    sessionId: string,
    interactionId: string,
    held: boolean,
  ): Promise<AgentInteractionApplyOutcome> {
    const knownSession = this.interactionTracker.sessionFor(interactionId);
    if (knownSession !== undefined && knownSession !== sessionId) {
      return outcome("rejected", sessionId, interactionId, 0);
    }
    const snapshot = await this.listPendingInteractions(sessionId);
    const request = snapshot.requests.find((candidate) => candidate.id === interactionId);
    if (!request || (request.expiresAt !== undefined && request.expiresAt <= Date.now())) {
      return outcome("stale", sessionId, interactionId, snapshot.revision);
    }
    if ((request.hold?.heldAt !== undefined) === held) {
      return outcome("applied", sessionId, interactionId, snapshot.revision);
    }
    if (request.hold?.available !== true) {
      return outcome("rejected", sessionId, interactionId, snapshot.revision);
    }
    if (this.resolvingInteractions.has(interactionId)) {
      return outcome("already-resolved", sessionId, interactionId, snapshot.revision);
    }
    const identity = this.providerInteractionIds.get(interactionId);
    if (!identity) return outcome("stale", sessionId, interactionId, snapshot.revision);
    let response: Response;
    try {
      response = await bridgeFetch(
        this.connection,
        `/session/${encodeURIComponent(sessionId)}/${identity.family}/${encodeURIComponent(
          identity.providerRequestId,
        )}/hold`,
        { method: "POST", body: JSON.stringify({ held }) },
        this.fetchImpl,
      );
    } catch {
      return outcome("provider-unavailable", sessionId, interactionId, snapshot.revision);
    }
    if (response.status === 409 || response.status === 404) {
      const reconciled = await this.listPendingInteractions(sessionId).catch(() => snapshot);
      return outcome("stale", sessionId, interactionId, reconciled.revision);
    }
    if (!response.ok) {
      return outcome(
        isTransientHttpStatus(response.status) ? "provider-unavailable" : "rejected",
        sessionId,
        interactionId,
        snapshot.revision,
      );
    }
    const reconciled = await this.listPendingInteractions(sessionId).catch(() => null);
    if (!reconciled) {
      return outcome("provider-unavailable", sessionId, interactionId, snapshot.revision);
    }
    const after = reconciled.requests.find((candidate) => candidate.id === interactionId);
    if (!after) return outcome("stale", sessionId, interactionId, reconciled.revision);
    return outcome(
      (after.hold?.heldAt !== undefined) === held ? "applied" : "provider-unavailable",
      sessionId,
      interactionId,
      reconciled.revision,
    );
  }

  /** The bridge route family a request was read from, which its hold route mirrors. */
  private snapshotFamily(category: string): string {
    if (this.agent === "claude") {
      return category === "question"
        ? "questions"
        : category === "plan"
          ? "plan-approvals"
          : "interactions";
    }
    return category === "approval" ? "approvals" : "interactions";
  }

  private async httpResolutionTarget(
    sessionId: string,
    providerRequestId: string,
    request: AgentInteractionRequest,
    resolution: AgentInteractionResolution,
  ): Promise<{ path: string; method: "POST" | "DELETE"; body?: string }> {
    const base = `/session/${encodeURIComponent(sessionId)}`;
    if (this.agent === "claude") {
      if (request.kind === "question") {
        if (resolution.action !== "answer") {
          return {
            path: `${base}/questions/${encodeURIComponent(providerRequestId)}`,
            method: "DELETE",
          };
        }
        const byQuestion = new Map(
          resolution.answer?.answers.map((answer) => [answer.questionId, answer]),
        );
        const answers = request.presentation.questions.map((question) => {
          const answer = byQuestion.get(question.id)!;
          const options = new Map(
            question.options.map((option) => [option.id, option.providerValue]),
          );
          return [
            ...(answer.optionIds ?? []).map((id) => options.get(id)!),
            ...(answer.freeText === undefined ? [] : [answer.freeText]),
          ];
        });
        return {
          path: `${base}/questions/${encodeURIComponent(providerRequestId)}/answer`,
          method: "POST",
          body: JSON.stringify({ answers }),
        };
      }
      if (request.kind === "plan-approval") {
        return {
          path: `${base}/plan-approvals/${encodeURIComponent(providerRequestId)}/respond`,
          method: "POST",
          body: JSON.stringify({
            approved: resolution.action === "answer",
            ...(resolution.feedback ? { feedback: resolution.feedback } : {}),
          }),
        };
      }
      // MCP elicitations and tool approvals. Claude's approvals are allow-once:
      // nothing here could honour "for the session".
      if (resolution.action === "approve-for-session") {
        throw new ProviderUnavailableError("Claude approvals cannot be granted for the session");
      }
      return {
        path: `${base}/interactions/${encodeURIComponent(providerRequestId)}`,
        method: "POST",
        body: JSON.stringify({
          action:
            resolution.action === "answer"
              ? "accept"
              : resolution.action === "cancel"
                ? "cancel"
                : "decline",
          ...(resolution.action === "answer" && request.kind === "mcp-form"
            ? { content: mcpFormContent(resolution) }
            : {}),
        }),
      };
    }

    if (this.agent === "grok" && (request.kind === "mcp-form" || request.kind === "mcp-url")) {
      // MCP has no way to remember an answer: nothing could honour "for the session".
      if (resolution.action === "approve-for-session") {
        throw new ProviderUnavailableError("MCP requests cannot be granted for the session");
      }
      return {
        path: `${base}/interactions/${encodeURIComponent(providerRequestId)}`,
        method: "POST",
        body: JSON.stringify({
          action:
            resolution.action === "answer"
              ? "accept"
              : resolution.action === "cancel"
                ? "cancel"
                : "decline",
          ...(resolution.action === "answer" && request.kind === "mcp-form"
            ? { content: mcpFormContent(resolution) }
            : {}),
        }),
      };
    }

    if (this.agent === "grok" && request.kind === "plan-approval") {
      return {
        path: `${base}/interactions/${encodeURIComponent(providerRequestId)}`,
        method: "POST",
        body: JSON.stringify({
          action:
            resolution.action === "answer"
              ? "approve"
              : resolution.action === "cancel"
                ? "abandon"
                : "revise",
          ...(resolution.feedback ? { feedback: resolution.feedback } : {}),
        }),
      };
    }

    if (isAcpBridgeAgent(this.agent) && request.kind === "question") {
      return acpQuestionAnswerRequest(base, providerRequestId, request, resolution);
    }

    if (this.agent === "cursor" || isAcpBridgeAgent(this.agent)) {
      if (
        request.kind !== "permission" &&
        request.kind !== "command-approval" &&
        request.kind !== "file-approval"
      ) {
        throw new ProviderUnavailableError("ACP returned an unsupported interaction kind");
      }
      if (request.presentation.questions.length === 0) {
        return {
          path: `${base}/approvals/${encodeURIComponent(providerRequestId)}`,
          method: "POST",
          body: JSON.stringify({
            decision: resolution.action === "answer" ? "approve" : "deny",
          }),
        };
      }
      const answer =
        resolution.action === "answer"
          ? resolution.answer?.answers.find(
              (candidate) => candidate.questionId === request.presentation.questions[0]?.id,
            )
          : undefined;
      const selectedId = answer?.optionIds?.[0];
      const providerValue =
        selectedId === undefined
          ? undefined
          : request.presentation.questions[0]?.options.find((option) => option.id === selectedId)
              ?.providerValue;
      if (resolution.action === "answer" && !providerValue) {
        throw new ProviderUnavailableError("ACP approval option is missing");
      }
      // Deny selects the agent's own reject option; an empty body would answer
      // `cancelled`, which ACP agents take as "stop the turn".
      return {
        path: `${base}/approvals/${encodeURIComponent(providerRequestId)}`,
        method: "POST",
        body: JSON.stringify(
          providerValue
            ? { optionId: providerValue }
            : { decision: resolution.action === "cancel" ? "cancel" : "deny" },
        ),
      };
    }

    if (
      request.kind === "command-approval" ||
      request.kind === "file-approval" ||
      request.kind === "permission"
    ) {
      // Never an amendment decision: see `mapToolApproval`.
      return {
        path: `${base}/approvals/${encodeURIComponent(providerRequestId)}`,
        method: "POST",
        body: JSON.stringify({
          decision:
            resolution.action === "answer"
              ? "approve"
              : resolution.action === "approve-for-session"
                ? "approve-for-session"
                : resolution.action === "cancel"
                  ? "cancel"
                  : "deny",
        }),
      };
    }
    const answerBody: Record<string, unknown> = {
      action:
        resolution.action === "answer"
          ? "accept"
          : resolution.action === "cancel"
            ? "cancel"
            : "decline",
    };
    if (resolution.action === "answer" && request.kind === "mcp-form") {
      answerBody.content = mcpFormContent(resolution);
    } else if (resolution.action === "answer" && request.kind === "question") {
      answerBody.answers = Object.fromEntries(
        request.presentation.questions.map((question) => {
          const answer = resolution.answer!.answers.find(
            (candidate) => candidate.questionId === question.id,
          )!;
          const options = new Map(
            question.options.map((option) => [option.id, option.providerValue]),
          );
          return [
            question.id,
            [
              ...(answer.optionIds ?? []).map((id) => options.get(id)!),
              ...(answer.freeText === undefined ? [] : [answer.freeText]),
            ],
          ];
        }),
      );
    }
    return {
      path: `${base}/interactions/${encodeURIComponent(providerRequestId)}`,
      method: "POST",
      body: JSON.stringify(answerBody),
    };
  }
}

/** The JSON object an answered MCP form carries in its one free-text answer. */
function mcpFormContent(resolution: AgentInteractionResolution): Record<string, unknown> {
  const rawContent = resolution.answer?.answers.find(
    (answer) => answer.questionId === MCP_FORM_CONTENT_QUESTION_ID,
  )?.freeText;
  let content: unknown;
  try {
    content = rawContent === undefined ? null : JSON.parse(rawContent);
  } catch {
    throw new ProviderUnavailableError("MCP form content must be valid JSON");
  }
  const record = asRecord(content);
  if (!record) {
    throw new ProviderUnavailableError("MCP form content must be a JSON object");
  }
  return record;
}
