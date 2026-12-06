import {
  DISPATCH_OUTCOME_LOST_KIND,
  dispatchOutcomeLostMessage,
} from "@orkestrator/protocol/native-agent";
import {
  PromptRejectedError,
  type BridgeConnection,
  type ProviderSendOptions,
} from "../agent-provider-contract.js";
import type { HttpBridgeAgent } from "./catalog.js";
import { withoutRetiredParameterValues } from "../native-agent/index.js";
import { servesSharedBridgeSurface } from "./bridge-agents.js";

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
  return {
    prompt,
    requestId: options.requestId,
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
              agentMcp,
              // Pi loads a session's private plugin's skills as that session's
              // own skill paths; a prompt that names none holds none.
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
