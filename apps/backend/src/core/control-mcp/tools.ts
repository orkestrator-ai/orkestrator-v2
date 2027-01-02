/**
 * Builds the Control MCP server for one request: its instructions, the
 * coordinator capability map, the listing filter and the node routing the
 * tool modules share. The tools every operator and coordinator credential
 * shares live in their own modules (`environment-tools.ts`,
 * `-launch-tools.ts`, `-ticket-tools.ts`, `-mail-tools.ts`); the
 * coordinator-only workflow tools in `coordinator-tools.ts`.
 * `server.ts` owns the listener and authentication; it rebuilds
 * this server for every request.
 */
import { McpServer } from "@modelcontextprotocol/server";
import {
  HOME_CONTROL_TOOL_NAMES,
  ORKESTRATOR_WORKSPACE_ID,
  HOME_DELEGATION_TOOL_NAMES,
  COORDINATOR_ASYNC_CONTRACT,
  COORDINATOR_MESSAGING_OFF_NOTE,
  COORDINATOR_ENVIRONMENT_CHOICE_RULE,
  COORDINATOR_ENVIRONMENT_ORIGIN_REFUSAL,
  COORDINATOR_LAUNCH_DEFAULTS_RULE,
  COORDINATOR_PR_RULE,
  COORDINATOR_REQUEST_ID_RULE,
  COORDINATOR_STATUS_TURN_REFUSAL,
  COORDINATOR_TIMERS_AND_ACCOUNTS_RULE,
  COORDINATOR_VALIDATION_RULE,
  COORDINATOR_CHECK_EVIDENCE_RULE,
  coordinatorIdFromRuntimeId,
  type CoordinatorTurnOrigin,
} from "@orkestrator/protocol/coordinator";
import { homeProjectTools, HOME_TOOLS } from "./home-projects.js";
import type { CoordinatorPollGuard } from "./poll-guard.js";
import type { ControlMcpCaller } from "./caller.js";
import { registerCoordinatorWorkflowTools } from "./coordinator-tools.js";
import { isRecord, type JsonRecord } from "./tool-support.js";
import { environmentLinkFinisher, rewriteToolResult } from "./environment-links.js";
import { forgivingToolServer } from "./forgiving-input.js";
import { createHomeMcp } from "./home-tools.js";
import { registerDirectTools } from "./direct-tools.js";
import { registerGatewayTools } from "./gateway.js";
import { operatorCoordinatorLayout, operatorNode, operatorToolListed } from "./operator-tools.js";
import { registerVoiceTools } from "./voice.js";
import { registerAgentVoiceChatTools } from "./agent-voice-chat.js";
import { registerOperatorWorkflowTools } from "./operator-workflow-tools.js";
import { createNodeTargets, NODE_TOOL_CAPABILITIES, type NodeTarget } from "./nodes.js";
import { NODE_FILE_TOOL_CAPABILITIES } from "./node-files.js";
import {
  COORDINATOR_AGENT_WORK,
  COORDINATOR_ENVIRONMENT_ACTIONS,
  REMOTE_START_TOOLS,
} from "./coordinator-environment-scope.js";
import { coordinatorEnvironmentRefusals } from "../coordinator/index.js";
import { COORDINATOR_SURFACE_TOOL_CAPABILITIES } from "./coordinator-surfaces.js";
import { COORDINATOR_WORKER_TOOL_CAPABILITIES } from "./coordinator-worker-tools.js";
import { WORKER_TURN_TOOL_CAPABILITIES } from "./coordinator-worker-turns.js";
import { ACCOUNT_TOOL_CAPABILITIES } from "./account-tools.js";
import { COORDINATOR_GOAL_TOOL_CAPABILITIES } from "./coordinator-goals.js";
import { WORK_HISTORY_TOOL_CAPABILITIES } from "./work-history.js";
import { PROJECT_NOTES_TOOL_CAPABILITIES } from "./project-notes.js";
import { STANDING_INSTRUCTION_TOOL_CAPABILITIES } from "./coordinator-standing.js";
import { COORDINATOR_SUBORK_TOOL_CAPABILITIES } from "./coordinator-suborks.js";
import { SHOW_IMAGES_TOOL_CAPABILITIES } from "./show-images.js";
import {
  COORDINATOR_ARTIFACT_TOOL_CAPABILITIES,
  registerCoordinatorArtifactTools,
  type CoordinatorArtifacts,
} from "./coordinator-artifacts.js";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { REMOTE_ANSWER_MS, RemoteAnswer } from "../remote-answer.js";
import {
  LAUNCH_DEFAULTS_GUIDANCE,
  registerLaunchOptionsTool,
  registerLaunchTools,
} from "./launch-tools.js";
import {
  registerEnvironmentTools,
  registerProjectTools,
  registerPromptTool,
} from "./environment-tools.js";
import { registerTicketTools } from "./ticket-tools.js";
import { registerGitHubTools } from "./github-tools.js";
import { registerLinearTools } from "./linear-tools.js";
import { registerMailTools } from "./mail-tools.js";
import { coordinatorNodeRefused, type ControlMcpToolContext } from "./tools-shared.js";

// What a role may do is described with everything else agents may do, in
// `coordinator/agent-access.ts`.
export { coordinatorRoleCapabilities } from "../coordinator/index.js";

export const COORDINATOR_TOOL_CAPABILITY = new Map<string, string>([
  ["list_projects", "discovery"],
  ["list_agents", "discovery"],
  ["get_launch_options", "discovery"],
  ["get_repository_context", "discovery"],
  ["mark_topic", "discovery"],
  ["mark_question", "discovery"],
  ["list_workflows", "discovery"],
  ["adopt_workflow", "discovery"],
  ["list_environments", "environments"],
  ["get_environment", "environments"],
  ["list_tabs", "environments"],
  ["get_tab_state", "environments"],
  ["get_tab_transcript", "environments"],
  ["launch_environment", "environments"],
  ["start_environment", "environments"],
  ["stop_environment", "environments"],
  ["list_tickets", "tickets"],
  ["get_ticket", "tickets"],
  ["create_ticket", "tickets"],
  ["update_ticket", "tickets"],
  ["add_ticket_comment", "tickets"],
  ["delete_ticket", "tickets"],
  ["list_ticket_labels", "tickets"],
  ["create_ticket_label", "tickets"],
  ["set_ticket_label", "tickets"],
  // A project's linked Linear board (docs/architecture/tickets.md, "Linear").
  ["list_linear_issues", "tickets"],
  ["get_linear_issue", "tickets"],
  ["create_linear_issue", "tickets"],
  ["update_linear_issue", "tickets"],
  ["add_linear_comment", "tickets"],
  // GitHub: read any repository, change the project's own
  // (docs/architecture/coordinator.md, "GitHub").
  ["github_read", "github"],
  ["github_write", "github"],
  ["launch_job", "jobs"],
  ["send_prompt_to_tab", "jobs"],
  ["start_build_pipeline", "build-pipelines"],
  ["get_build_pipeline", "build-pipelines"],
  ["pause_build_pipeline", "build-pipelines"],
  ["resume_build_pipeline", "build-pipelines"],
  ["cancel_build_pipeline", "build-pipelines"],
  ["restart_build_pipeline_step", "build-pipelines"],
  ["launch_multi_review", "multi-review"],
  ["open_multi_review", "multi-review"],
  ["get_multi_review", "multi-review"],
  ["cancel_multi_review", "multi-review"],
  ["resume_multi_review", "multi-review"],
  ["address_multi_review", "multi-review"],
  ["custom_address_multi_review", "multi-review"],
  // Saved graph templates (item 214, D6): run, never author.
  ["list_graph_templates", "graphs"],
  ["launch_graph", "graphs"],
  ["get_graph_run", "graphs"],
  ["cancel_graph_run", "graphs"],
  ["list_mailboxes", "mail"],
  ["send_message", "mail"],
  ["report_project_work", "mail"],
  ["answer_status_question", "mail"],
  ["read_messages", "mail"],
  ["get_message", "mail"],
  ["get_message_status", "mail"],
  ["ack_message", "mail"],
  ["create_schedule", "schedules"],
  ["list_schedules", "schedules"],
  ["cancel_schedule", "schedules"],
  ["pause_schedule", "schedules"],
  ["resume_schedule", "schedules"],
  ["update_schedule", "schedules"],
  ...NODE_TOOL_CAPABILITIES,
  ...NODE_FILE_TOOL_CAPABILITIES,
  ...COORDINATOR_SURFACE_TOOL_CAPABILITIES,
  ...COORDINATOR_WORKER_TOOL_CAPABILITIES,
  ...WORKER_TURN_TOOL_CAPABILITIES,
  ...ACCOUNT_TOOL_CAPABILITIES,
  ...COORDINATOR_GOAL_TOOL_CAPABILITIES,
  ...WORK_HISTORY_TOOL_CAPABILITIES,
  ...PROJECT_NOTES_TOOL_CAPABILITIES,
  ...STANDING_INSTRUCTION_TOOL_CAPABILITIES,
  ...COORDINATOR_SUBORK_TOOL_CAPABILITIES,
  ...SHOW_IMAGES_TOOL_CAPABILITIES,
  ...COORDINATOR_ARTIFACT_TOOL_CAPABILITIES,
]);
/** Capabilities only an Orkestrator home credential carries, and it carries no other. */
export const HOME_CAPABILITIES: ReadonlySet<string> = new Set([
  "home",
  "home-projects",
  "home-delegation",
]);
export const COORDINATOR_CAPABILITIES = new Set([
  ...COORDINATOR_TOOL_CAPABILITY.values(),
  ...HOME_CAPABILITIES,
]);

/**
 * Coordinator tools that were removed, with what does the same job now.
 *
 * Each duplicated a tool that takes nodeId (or, for start_multi_review, the
 * complete launch_multi_review) and did less; clear_worker_goal was folded into
 * pause_worker_goal to make room for resume_multi_review, and
 * open_multi_review_address_findings into open_multi_review for restart_nodes. A saved schedule naming one is
 * refused at fire time with this replacement, and paused, rather than
 * failing as an unknown tool. The backend commands behind them stay, so an
 * older command node or leaf that calls them is unaffected.
 */
export const RETIRED_COORDINATOR_TOOLS: ReadonlyMap<string, string> = new Map([
  ["clear_worker_goal", "pause_worker_goal with clear true"],
  ["open_multi_review_address_findings", "open_multi_review with addressFindings true"],
  ["list_node_environments", "list_environments with nodeId"],
  ["launch_node_environment", "launch_environment with nodeId"],
  ["start_node_environment", "start_environment with nodeId"],
  ["stop_node_environment", "stop_environment with nodeId"],
  ["send_prompt_to_node_tab", "send_prompt_to_tab with nodeId"],
  ["send_node_message", "send_message with nodeId"],
  ["start_multi_review", "launch_multi_review"],
  ["list_linear_board_options", "list_linear_issues with options true"],
]);

/** Whether a coordinator scope may call `tool` (listed and granted). */
export function coordinatorToolGranted(
  scope: Pick<CoordinatorControlScope, "capabilities" | "projectId">,
  tool: string,
): boolean {
  if (scope.projectId === ORKESTRATOR_WORKSPACE_ID) {
    return (
      (scope.capabilities.includes("home") &&
        HOME_CONTROL_TOOL_NAMES.some((name) => name === tool)) ||
      (scope.capabilities.includes("home-projects") &&
        HOME_TOOLS.has(tool) &&
        (!HOME_DELEGATION_TOOL_NAMES.some((name) => name === tool) ||
          scope.capabilities.includes("home-delegation")))
    );
  }
  const required = COORDINATOR_TOOL_CAPABILITY.get(tool);
  return Boolean(required && scope.capabilities.includes(required));
}

export type CoordinatorControlScope = {
  role: "coordinator";
  projectId: string;
  coordinatorId: string;
  conversationId: string;
  mailboxIncarnationId: string;
  capabilities: readonly string[];
  /** From the revalidated workspace, never a credential or tool argument. */
  homeMachineFilter?: readonly string[];
  /**
   * The origin of the turn this call stands for, when that is not the
   * conversation's newest turn: a scheduled fire carries the origin of the
   * turn that set the schedule. Set only by the backend's own scheduler,
   * never from a request. See `coordinatorCallTurnOrigin`.
   */
  turnOrigin?: CoordinatorTurnOrigin;
  /**
   * The conversation's newest turn answers a status question from
   * Orkestrator, so only reads and that one reply run. From the revalidated
   * workspace, never a credential or tool argument.
   */
  statusTurn?: true;
  /**
   * The user sent a merge instruction into that turn, so a merge may be tried.
   * The command checks that it arrived and names the pull request
   * (`assertSteeredMerge`).
   */
  mergeSteered?: true;
};

export type { CoordinatorPollGuard };

/** What a status-question turn may call besides tools that declare themselves read-only. */
const STATUS_TURN_TOOLS: ReadonlySet<string> = new Set(["answer_status_question", "ack_message"]);

/** A merge, or taking one back: whether it is permitted is the merge's own check. */
const isMergeCall = (tool: string, input: unknown): boolean =>
  tool === "github_write" &&
  isRecord(input) &&
  (input.kind === "merge" || input.kind === "cancel-merge");

/**
 * Registers only the tools a credential may use, so `tools/list` never offers
 * a tool its `tools/call` would refuse. Coordinator tools are granted by
 * their capability; operator tools by the public actions they use and the
 * credential's profile.
 */
function filteredToolServer(
  server: McpServer,
  listed: (tool: string) => boolean,
  finishResult: (result: unknown, input: unknown) => unknown = (result) => result,
  beforeCall?: (tool: string, input: unknown, readOnly: boolean) => Promise<void>,
): McpServer {
  return {
    registerTool: ((name: string, ...rest: unknown[]) => {
      if (!listed(name)) return undefined;
      const handler = rest.at(-1) as (...args: unknown[]) => unknown;
      const config = rest[0];
      const annotations = isRecord(config) ? config.annotations : undefined;
      const readOnly = isRecord(annotations) && annotations.readOnlyHint === true;
      return (server.registerTool as (...args: unknown[]) => unknown)(
        name,
        ...rest.slice(0, -1),
        async (...args: unknown[]) => {
          await beforeCall?.(name, args[0], readOnly);
          return finishResult(await handler(...args), args[0]);
        },
      );
    }) as McpServer["registerTool"],
  } as McpServer;
}

const OPERATOR_INSTRUCTIONS =
  "Control Orkestrator through public actions. overview says what is going on; resolve_target turns spoken names into IDs and never guesses. " +
  "Every mutation needs a new requestId; reuse one only to retry after an ambiguous response. " +
  "When a result is confirmation-required, read its description aloud, get explicit confirmation, then repeat the identical call with confirmToken. " +
  "Report that work started and check back later with run_status rather than waiting. find_actions and describe_action reveal every other action; run_action runs one.";

/**
 * A coordinator tool result while agent messaging is off: tools still run, but
 * every wake they would promise is mail, so the promise (`wake`, the next step
 * it implies, the poll guard's restated contract) becomes the note saying so.
 */
export function withoutWakePromise(result: unknown): unknown {
  if (!isRecord(result)) return result;
  const rewrite = (value: JsonRecord): JsonRecord => {
    if (typeof value.wake !== "string" && value.instruction !== COORDINATOR_ASYNC_CONTRACT) {
      return value;
    }
    const rewritten: JsonRecord = { ...value, wake: COORDINATOR_MESSAGING_OFF_NOTE };
    delete rewritten.nextStep;
    if (value.instruction === COORDINATOR_ASYNC_CONTRACT) delete rewritten.instruction;
    return rewritten;
  };
  return rewriteToolResult(result, rewrite);
}

export async function createControlMcp(
  invoke: ControlMcpInvoker,
  coordinatorScope?: CoordinatorControlScope,
  pollGuard?: CoordinatorPollGuard,
  operatorCaller?: (messagingEnabled: boolean) => ControlMcpCaller,
  artifacts?: CoordinatorArtifacts,
): Promise<McpServer> {
  if (coordinatorScope?.projectId === ORKESTRATOR_WORKSPACE_ID) {
    // Every home conversation reads home folders; only the main also gets the
    // project directory. Both are served from one server.
    return homeProjectTools(
      invoke,
      coordinatorScope.capabilities.includes("home-projects"),
      coordinatorScope.homeMachineFilter,
      coordinatorToolGranted(coordinatorScope, "delegate_project_work")
        ? coordinatorScope
        : undefined,
      coordinatorScope.capabilities.includes("home")
        ? createHomeMcp(invoke, coordinatorScope)
        : undefined,
    );
  }
  const config = await invoke<unknown>("get_config");
  const messagingEnabled =
    isRecord(config) &&
    isRecord(config.global) &&
    isRecord(config.global.agentMessaging) &&
    config.global.agentMessaging.enabled === true;
  // Scheduling is experimental; its tools are listed only while it is on.
  const schedulingEnabled =
    isRecord(config) && isRecord(config.global) && config.global.experimentalScheduling === true;
  const operator = coordinatorScope ? undefined : operatorCaller?.(messagingEnabled);
  const mcp = new McpServer(
    { name: "orkestrator-control", version: "1.0.0" },
    {
      instructions:
        "Control Orkestrator through project IDs returned by list_projects. " +
        "Use launch_environment for a new workspace and launch_job for an independent " +
        "agent tab in an existing ready environment. " +
        (coordinatorScope
          ? "Every launch_environment call requires baseBranch and baseCommit; copy coordinatorBase from get_launch_options, the latest commit of the repository's base branch, unless the user asks to build on the current checkout (checkoutBase). Use launch_multi_review for a Multi Review, and open_multi_review to focus saved work (addressFindings true for its Address Findings session). "
          : "") +
        // Operator instructions below carry the operator's own request-id rule.
        (coordinatorScope
          ? `${COORDINATOR_REQUEST_ID_RULE} `
          : operator
            ? ""
            : "Every mutation needs a new requestId; reuse one only to retry after an ambiguous response. ") +
        (coordinatorScope ? COORDINATOR_LAUNCH_DEFAULTS_RULE : LAUNCH_DEFAULTS_GUIDANCE) +
        // Side agents launch nothing, so these rules are the main coordinator's.
        // With messaging off they promise wakes, so the note below stands instead.
        (coordinatorScope?.capabilities.includes("environments") && messagingEnabled
          ? ` ${COORDINATOR_ENVIRONMENT_CHOICE_RULE} ${COORDINATOR_PR_RULE} ${COORDINATOR_VALIDATION_RULE} ${COORDINATOR_CHECK_EVIDENCE_RULE}`
          : "") +
        (coordinatorScope?.capabilities.includes("accounts") &&
        schedulingEnabled &&
        messagingEnabled
          ? ` ${COORDINATOR_TIMERS_AND_ACCOUNTS_RULE}`
          : "") +
        (coordinatorScope
          ? ` ${messagingEnabled ? COORDINATOR_ASYNC_CONTRACT : COORDINATOR_MESSAGING_OFF_NOTE}`
          : "") +
        (operator ? ` ${OPERATOR_INSTRUCTIONS}` : ""),
    },
  );
  // One server serves one request, so its first remote start sets the deadline.
  let answerBy: AbortSignal | undefined;
  const remoteAnswerSignal = () => (answerBy ??= AbortSignal.timeout(REMOTE_ANSWER_MS));
  const withEnvironmentLinks = coordinatorScope ? environmentLinkFinisher(invoke) : undefined;
  const finishCoordinatorResult = withEnvironmentLinks
    ? (result: unknown, input: unknown) =>
        withEnvironmentLinks(messagingEnabled ? result : withoutWakePromise(result), input)
    : undefined;
  const server = filteredToolServer(
    coordinatorScope ? forgivingToolServer(mcp) : mcp,
    (tool) => {
      if (coordinatorScope) {
        const capability = COORDINATOR_TOOL_CAPABILITY.get(tool);
        if (capability === "schedules" && !schedulingEnabled) return false;
        return capability !== undefined && coordinatorScope.capabilities.includes(capability);
      }
      // Operator credentials: the original tools are part of every profile
      // except voice, and each needs the public actions it runs.
      if (!operator) return true;
      return operator.profile !== "voice" && operatorToolListed(operator, tool);
    },
    finishCoordinatorResult,
    coordinatorScope
      ? async (tool, input, readOnly) => {
          // Undeclared means refused: a new tool must say it is read-only to run here.
          if (
            coordinatorScope.statusTurn &&
            !readOnly &&
            !STATUS_TURN_TOOLS.has(tool) &&
            !(coordinatorScope.mergeSteered && isMergeCall(tool, input))
          )
            throw new Error(COORDINATOR_STATUS_TURN_REFUSAL);
          const target = COORDINATOR_ENVIRONMENT_ACTIONS.get(tool)?.(isRecord(input) ? input : {});
          if (
            typeof target?.environmentId !== "string" &&
            typeof target?.pipelineId !== "string" &&
            typeof target?.workflowId !== "string"
          )
            return;
          const scopeCheck = () =>
            invoke("assert_coordinator_environment_scope", {
              scope: coordinatorScope,
              // Nested: the invoker's own environment check would look it up again.
              target: {
                environmentId: target.environmentId,
                pipelineId: target.pipelineId,
                workflowId: target.workflowId,
                ...(typeof target.nodeId === "string" ? { nodeId: target.nodeId } : {}),
                ...(COORDINATOR_AGENT_WORK.has(tool) ? { agentWork: true } : {}),
              },
            });
          try {
            // This check reads the other machine too, so the call's time runs from here.
            if (REMOTE_START_TOOLS.has(tool) && typeof target.nodeId === "string")
              await new RemoteAnswer("The other machine", remoteAnswerSignal()).wait(scopeCheck());
            else await scopeCheck();
          } catch (error) {
            // The command counted the refusal; this adds which tool it was.
            if (
              error instanceof Error &&
              error.message.includes(COORDINATOR_ENVIRONMENT_ORIGIN_REFUSAL)
            )
              coordinatorEnvironmentRefusals.recordTool(tool, COORDINATOR_ENVIRONMENT_ACTIONS);
            throw error;
          }
        }
      : undefined,
  );

  /**
   * The node a coordinator's call names, with a routed invoker for that
   * node's copy of this project; `null` for this node. Only coordinators act
   * across nodes: any other credential is refused a `nodeId`.
   */
  const nodes = coordinatorScope
    ? createNodeTargets(invoke, {
        projectId: coordinatorScope.projectId,
        coordinatorId: coordinatorScope.coordinatorId,
        conversationId: coordinatorScope.conversationId,
      })
    : null;
  const onNode = async (nodeId: string | undefined): Promise<NodeTarget | null> => {
    if (!nodeId) return null;
    if (!nodes) throw new Error("nodeId is available to coordinators only.");
    return nodes.targetOrSelf(nodeId);
  };
  const onNodeResult = (target: NodeTarget | null): JsonRecord =>
    target ? { nodeId: target.nodeId, node: target.nodeName } : {};
  /**
   * A coordinator's ticket tool with a `nodeId`: the backend acts on this
   * board, which that node syncs, or on the node's own board for tickets made
   * only there (`coordinator/node-tickets.ts`). `null` for this node.
   */
  const nodeTickets = async (
    nodeId: string | undefined,
    projectId: string,
    action: "create" | "get" | "list" | "update" | "comment",
    input: JsonRecord,
  ): Promise<JsonRecord | null> => {
    if (!nodeId) return null;
    if (!coordinatorScope) coordinatorNodeRefused(nodeId);
    if (projectId !== coordinatorScope!.projectId) {
      throw new Error("A coordinator's tickets with nodeId are its own project's.");
    }
    const result = await invoke<unknown>("coordinator_node_ticket", {
      scope: coordinatorScope,
      nodeId,
      action,
      input,
    });
    if (!isRecord(result)) throw new Error("That node returned no ticket answer");
    return result.self === true ? null : result;
  };
  /** The invoker for one environment's node, after checking it is this project's worker there. */
  const environmentInvoker = async (
    nodeId: string | undefined,
    environmentId: string,
  ): Promise<{
    inv: ControlMcpInvoker;
    target: NodeTarget | null;
    where: JsonRecord;
    layout(): Promise<unknown>;
  }> => {
    const layoutOf = (inv: ControlMcpInvoker) => () =>
      inv<unknown>("get_pane_layout", { environmentId });
    if (operator) {
      // An operator's nodeId names any machine; no project scope applies.
      const node = await operatorNode(operator, nodeId);
      return {
        inv: node.invoke,
        target: null,
        where: node.tag,
        layout: coordinatorIdFromRuntimeId(environmentId)
          ? () => operatorCoordinatorLayout(node, environmentId)
          : layoutOf(node.invoke),
      };
    }
    const target = await onNode(nodeId);
    if (!target) return { inv: invoke, target: null, where: {}, layout: layoutOf(invoke) };
    await target.environment(environmentId);
    return {
      inv: target.invoke,
      target,
      where: onNodeResult(target),
      layout: layoutOf(target.invoke),
    };
  };

  const tools: ControlMcpToolContext = {
    invoke,
    coordinatorScope,
    operator,
    pollGuard,
    messagingEnabled,
    nodes,
    onNode,
    onNodeResult,
    nodeTickets,
    environmentInvoker,
  };

  // Registration order is the `tools/list` order clients see; keep it.
  registerProjectTools(server, tools);
  registerLaunchOptionsTool(server, tools);
  registerEnvironmentTools(server, tools);
  registerTicketTools(server, tools);
  // Coordinators only: an operator credential has no Linear surface.
  if (!operator) registerLinearTools(server, tools);
  // Coordinators only (it needs the coordinator's project).
  registerGitHubTools(server, tools);
  registerLaunchTools(server, tools);
  registerPromptTool(server, tools);

  if (coordinatorScope) {
    registerCoordinatorWorkflowTools(server, {
      invoke,
      coordinatorScope,
      onNode,
      environmentInvoker,
      onNodeResult,
      pollGuard,
      remoteAnswerSignal,
    });
    if (artifacts) registerCoordinatorArtifactTools(server, artifacts, coordinatorScope);
  }

  registerMailTools(server, tools);

  if (operator) {
    // Tier 0 and 1 for every operator profile; tier 2 direct tools for all
    // but voice, whose clients load a fixed list at session start.
    registerOperatorWorkflowTools(server, operator);
    registerVoiceTools(mcp, operator);
    registerAgentVoiceChatTools(mcp, operator);
    registerGatewayTools(mcp, operator);
    if (operator.profile !== "voice") registerDirectTools(mcp, operator);
  }

  return mcp;
}
