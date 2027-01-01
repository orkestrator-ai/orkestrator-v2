import {
  DISPATCH_OUTCOME_LOST_KIND,
  dispatchOutcomeLostMessage,
} from "@orkestrator/protocol/native-agent";
import {
  AmbiguousPromptDispatchError,
  PromptRejectedError,
  type BridgeConnection,
  type ProviderSendOptions,
} from "../agent-provider-contract.js";
import type { HttpBridgeAgent } from "./catalog.js";
import { withoutRetiredParameterValues } from "../native-agent/index.js";
import { servesSharedBridgeSurface } from "./bridge-agents.js";
import { asRecord, isTransientHttpStatus, nonEmptyString } from "../agent-provider-runtime.js";
import { promptDispatchUnavailableError } from "./transport.js";

/** Choose the restricted tab identity before serializing any bridge request. */
export function bridgeAgentMcp(
  agentMcp: ProviderSendOptions["agentMcp"],
  readOnly?: boolean,
): Omit<NonNullable<ProviderSendOptions["agentMcp"]>, "readOnlyToken"> | undefined {
  if (!agentMcp) return undefined;
  const { readOnlyToken, ...wire } = agentMcp;
  if (readOnly && readOnlyToken) wire.token = readOnlyToken;
  return wire;
}

/**
 * The workflow-result attempt a turn runs for, for a bridge that gates tools
 * itself: the attempt's tool and key and, for a graph activation, every
 * result slot and the extra tools its credential lists. A read-only turn lets
 * exactly those tools through, and only for calls naming the turn's own keys.
 * Without the attempt's own connection there is no attempt to name.
 */
function workflowResultTurnFields(options: ProviderSendOptions): Record<string, unknown> {
  if (!options.agentMcp || !options.workflowResultTool || !options.workflowResultKey) return {};
  return {
    workflowResultTool: options.workflowResultTool,
    workflowResultKey: options.workflowResultKey,
    ...(options.workflowResultSlots ? { workflowResultSlots: options.workflowResultSlots } : {}),
    ...(options.workflowResultExtraTools
      ? { workflowResultExtraTools: options.workflowResultExtraTools }
      : {}),
  };
}

export function supportsCoordinatorInstructions(agent: HttpBridgeAgent): boolean {
  return agent === "claude";
}

/**
 * The model to send a bridge. For Claude, "Default" and no selection become the
 * model the catalogue lists for them (`claudeLaunchModel`). With `keepUnset` (a
 * turn that runs as a named agent, a settings change that names no model) no
 * selection stays none.
 */
export async function bridgeModel(
  agent: HttpBridgeAgent,
  selected: string | undefined,
  claudeDefaultModel: (() => Promise<string | undefined>) | undefined,
  keepUnset?: unknown,
): Promise<string | undefined> {
  const model = selected?.trim();
  if (agent !== "claude" || (model && model !== "default")) return selected;
  if (!model && keepUnset) return undefined;
  return (await claudeDefaultModel?.()) ?? selected;
}

/** A turn's options naming the model it runs, the connection's when it picked none. */
export async function withBridgeModel(
  connection: BridgeConnection,
  options: ProviderSendOptions,
  claudeDefaultModel: (() => Promise<string | undefined>) | undefined,
): Promise<ProviderSendOptions> {
  const selected = options.model ?? connection.model;
  const agent = connection.agent as HttpBridgeAgent;
  const model = await bridgeModel(agent, selected, claudeDefaultModel, options.subAgent);
  return { ...options, model };
}

/**
 * The JSON body of `POST /session/:id/prompt` for an HTTP bridge.
 *
 * Every bridge reads the shared fields; each agent adds the controls its
 * bridge understands. `allowProviderCommands` and `command` are sent
 * explicitly so a bridge can honour literal intent and revalidate a resolved
 * command. A legacy bridge ignores both, which is why the backend only ever
 * sets `command` for a descriptor from that bridge's enhanced catalogue.
 */
export function bridgePromptBody(
  agent: HttpBridgeAgent,
  connection: BridgeConnection,
  prompt: string,
  options: ProviderSendOptions,
  attachments: unknown,
): Record<string, unknown> {
  const agentMcp = bridgeAgentMcp(options.agentMcp, options.readOnly);
  // An omitted mode runs as Build, so only an explicit Plan or a read-only turn
  // drops the restriction. Codex and Pi have no mode switch of their own.
  const preventPlanMode =
    options.preventPlanMode && options.mode !== "plan" && !options.readOnly
      ? { preventPlanMode: true }
      : {};
  return {
    prompt,
    requestId: options.requestId,
    ...(supportsCoordinatorInstructions(agent) && options.coordinatorInstructions
      ? { coordinatorInstructions: options.coordinatorInstructions }
      : {}),
    attachments,
    outputSchema: options.schema,
    readOnly: options.readOnly ?? (options.mode === "build" ? false : undefined),
    parameterValues: withoutRetiredParameterValues(agent, options.parameterValues),
    persistDefaults: options.persistDefaults,
    ...(options.allowProviderCommands === undefined
      ? {}
      : { allowProviderCommands: options.allowProviderCommands }),
    ...(options.command ? { command: options.command } : {}),
    ...(agent === "claude"
      ? {
          model: options.model ?? connection.model,
          effort: options.effort ?? connection.effort,
          fastMode: options.fastMode ?? connection.fastMode,
          agent: options.subAgent,
          includeLocalSettings: options.includeLocalSettings,
          promptSuggestions: options.promptSuggestions,
          ...preventPlanMode,
          agentMcp,
          ...(options.capabilityPlugins && options.capabilityPlugins.length > 0
            ? { capabilityPlugins: options.capabilityPlugins.map((entry) => entry.directory) }
            : {}),
          permissionMode: options.readOnly
            ? "dontAsk"
            : options.mode === "plan"
              ? "plan"
              : (options.approvalMode ?? "bypassPermissions"),
          // Also sent on plan turns: it decides who approves tools once the
          // plan is accepted.
          ...(options.approvalMode ? { approvalMode: options.approvalMode } : {}),
          ...workflowResultTurnFields(options),
        }
      : agent === "codex"
        ? {
            fastMode: options.fastMode ?? connection.fastMode,
            agentMcp,
            workflowResultTool: options.workflowResultTool,
            ...workflowResultTurnFields(options),
            ...(options.approvalMode ? { approvalMode: options.approvalMode } : {}),
          }
        : servesSharedBridgeSurface(agent)
          ? {
              fastMode: options.fastMode ?? connection.fastMode,
              model: options.model ?? connection.model,
              reasoningEffort: options.effort ?? connection.effort,
              mode: options.mode,
              ...(agent === "pi" ? {} : preventPlanMode),
              agentMcp,
              // Pi and Grok verify private plugins against the launch's digest.
              ...((agent === "pi" || agent === "grok") &&
              options.capabilityPlugins &&
              options.capabilityPlugins.length > 0
                ? {
                    capabilityPluginBindings: options.capabilityPlugins,
                    ...(agent === "pi"
                      ? {
                          capabilityPlugins: options.capabilityPlugins.map(
                            (entry) => entry.directory,
                          ),
                        }
                      : {}),
                  }
                : {}),
              // These bridges gate tools themselves, so a read-only turn needs
              // to know which attempt's tools it may let through.
              ...workflowResultTurnFields(options),
            }
          : { fastMode: options.fastMode ?? connection.fastMode }),
  };
}

/**
 * Refuse a prompt whose request id the bridge has retired.
 *
 * The bridge restored a recorded id without its outcome
 * (HTTP 410, `kind: "dispatch-outcome-lost"`). Retrying can never
 * help, so say what happened in the user's terms rather than the bridge's
 * request-id wording, and mark the id retired.
 */
export function assertPromptOutcomeKnown(
  agent: HttpBridgeAgent,
  status: number,
  detail: Record<string, unknown> | null | undefined,
): void {
  if (status !== 410 || detail?.kind !== DISPATCH_OUTCOME_LOST_KIND) return;
  throw new PromptRejectedError(dispatchOutcomeLostMessage(agent), { requestIdRetired: true });
}

/**
 * Map a prompt route's answer onto the provider errors; returns only when the
 * bridge accepted the prompt.
 */
export async function assertPromptAccepted(
  agent: HttpBridgeAgent,
  response: Response,
): Promise<void> {
  // A 500 or 502 is not evidence that the turn never started: a handler can
  // fail after its provider call (a crash, a failed send, a proxy error), and
  // Cursor's explicit `dispatch-outcome-unknown` says exactly that. Retrying
  // it as a fresh dispatch — or letting the user resend under a new id — can
  // run the same turn twice, so both park as ambiguous with the existing
  // retry-under-the-same-id and discard controls. Statuses that mean "not
  // processed" (503 unavailable, including a failed mandatory publication,
  // 408/425/429, 404/409) keep the retryable mapping below.
  if (response.status === 500 || response.status === 502) {
    throw new AmbiguousPromptDispatchError(
      `${agent} prompt dispatch outcome is unknown (HTTP ${response.status})`,
    );
  }
  // Missing sessions after restart and raced turns are retryable refusals.
  // Preserve the bridge's reason: changing a launch-only setting can require
  // the user to wait for background work to finish or stop it first.
  if (
    response.status === 404 ||
    response.status === 409 ||
    isTransientHttpStatus(response.status)
  ) {
    throw await promptDispatchUnavailableError(agent, response);
  }
  if (!response.ok) {
    // Bridges answer terminal rejections with an actionable message. Surface it
    // so a failure says what to do instead of a bare status.
    const detail = asRecord(await response.json().catch(() => null));
    assertPromptOutcomeKnown(agent, response.status, detail);
    const detailText = nonEmptyString(detail?.error)?.trim() ?? "";
    // A bridge answers 401 both for a missing provider login and for its own
    // transport token. Only the former carries `kind`, and it is an expected,
    // user-actionable admission failure: keep the bridge's instruction and
    // leave the provider key and HTTP plumbing out of the chat. Background
    // work never shows the readiness banner, so this is its only notice.
    if (response.status === 401 && detailText && detail?.kind === "authentication-required") {
      throw new PromptRejectedError(detailText, { signInRequired: true });
    }
    // A selected command the bridge could no longer run was refused before
    // anything was sent. Its message is already user-facing and specific.
    if (response.status === 422 && detailText && detail?.kind === "command-unavailable") {
      throw new PromptRejectedError(detailText);
    }
    // A turn that requires a provider sandbox the bridge's host cannot run
    // commands in (Claude under Ubuntu's AppArmor bwrap profile). The reason
    // says what blocks it and how to allow it.
    if (response.status === 422 && detailText && detail?.kind === "sandbox-unavailable") {
      throw new PromptRejectedError(detailText);
    }
    const detailMessage = detailText ? `: ${detailText}` : "";
    throw new PromptRejectedError(
      `${agent} rejected the prompt (HTTP ${response.status})${detailMessage}`,
    );
  }
}
