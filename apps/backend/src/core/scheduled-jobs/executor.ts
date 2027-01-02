import { createHash } from "node:crypto";
import {
  COORDINATOR_MAIL_ADDRESS,
  coordinatorMainConversation,
  coordinatorRuntimeId,
  type CoordinatorWorkspace,
} from "@orkestrator/protocol/coordinator";
import {
  controlMcpActionAllowed,
  type ControlMcpCredentialPolicy,
} from "@orkestrator/protocol/control-mcp";
import {
  isPublicActionName,
  PUBLIC_ACTIONS,
  PUBLIC_API_SCHEMA_VERSION,
  type PublicActionName,
  type PublicActionResponse,
} from "@orkestrator/protocol/public-api";
import { PUBLIC_ACTION_INPUTS } from "@orkestrator/protocol/public-api-inputs";
import {
  AGENT_MAIL_MAX_BODY_BYTES,
  AGENT_MAIL_MAX_SUBJECT_LENGTH,
  refusedForRoom,
} from "@orkestrator/protocol/agent-mail";
import { formatInstantInZone } from "@orkestrator/protocol/schedule-time";
import { encodePublicSessionId } from "@orkestrator/protocol/public-api-resources";
import {
  SCHEDULED_JOB_LIMITS,
  scheduleAccountSwitchGrant,
  type ScheduleAction,
  type ScheduleFire,
  type ScheduleFireOutcome,
  type ScheduleOwner,
  type ScheduleTellAction,
  type ScheduleTrigger,
  type ScheduledJob,
} from "@orkestrator/protocol/scheduled-jobs";
import type {
  GraphLaunchOptions,
  GraphLaunchOrigin,
  GraphLaunchRequest,
  GraphLaunchResult,
} from "@orkestrator/protocol/graphs/launch";
import type { GraphTemplateRef } from "@orkestrator/protocol/graphs/library";
import type { CoordinatorControlScope } from "../control-mcp/index.js";
import { coordinatorRoleCapabilities } from "../control-mcp/tools.js";
import type { InProcessToolInfo, InProcessToolResult } from "../mcp-in-process.js";
import { withPublicAuthority } from "../public-api/dispatch.js";
import { controlMcpAuthority, type PublicAuthority } from "../public-api/operation-ledger.js";
import type { PublicActionHandler } from "../public-api/index.js";
import { eventActionRefusal } from "./event-action-policy.js";
import {
  eventFacts,
  eventText,
  planTell,
  withEventText,
  type EventDeliveryPort,
} from "./event-delivery.js";
import type { EventDetails } from "../automation-events/index.js";
import { isEventJob } from "./event-model.js";
import type { FireNotice, FireResult } from "./model.js";
import { isReminderToSelf } from "./reminders.js";

/**
 * Runs a schedule's action as its owner, and checks at creation that the
 * owner could run it at all. Nothing here widens authority:
 *
 * - The operator and Control MCP credentials go through `public_action` under
 *   their own authority (`operator`, `control-mcp:<id>`), with the
 *   credential's capability rule re-checked at every fire.
 * - Agents and coordinators call their own MCP tools in-process with the
 *   scope the HTTP endpoint would have authenticated for them, so the tool's
 *   validation and the command-boundary checks are the ones that apply.
 *
 * The one addition is a reminder to oneself. No tab may mail its own
 * mailbox, so "wake me at 03:12" is delivered as a backend notice (a system
 * sender, like a workflow status notice) to the owner's own mailbox. It can
 * only ever reach the owner.
 *
 * Every dispatch carries the request key `sched:<fireId>`. A fire re-run
 * after a backend restart therefore replays the first attempt's outcome
 * instead of acting twice.
 */

export interface ScheduledJobRuntime {
  /** The backend command registry, as the operator. */
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  storage: {
    sendAgentMail(
      sender: {
        kind: "system";
        projectId: string;
        source: "workflow" | "self-reminder";
        resourceId: string;
      },
      input: {
        requestId: string;
        toEnvironmentId: string;
        toTabId: string;
        subject?: string;
        body: string;
      },
    ): Promise<{ id: string; toEnvironmentId: string; toTabId: string }>;
    coordinators: {
      getCoordinatorWorkspace(projectId: string): Promise<CoordinatorWorkspace | null>;
    };
  };
  /** The public handler table, used to check an action's input without running it. */
  publicHandlers?: () => readonly PublicActionHandler[];
  controlMcp?: {
    credentialPolicy(credentialId: string): ControlMcpCredentialPolicy | null;
    callCoordinatorTool(
      scope: CoordinatorControlScope,
      tool: string,
      args: Record<string, unknown>,
    ): Promise<InProcessToolResult>;
    listCoordinatorTools(scope: CoordinatorControlScope): Promise<InProcessToolInfo[]>;
  };
  /** Event automations: who to tell and what happened. Absent: none can fire. */
  events?: EventDeliveryPort;
  /** The graph launch service (item 214), for `graph` actions. */
  graphs?: {
    launch(request: GraphLaunchRequest, origin: GraphLaunchOrigin): Promise<GraphLaunchResult>;
    options(input: {
      ref: GraphTemplateRef;
      projectId: string;
      environmentId?: string;
      create?: "worktree" | "container";
    }): Promise<GraphLaunchOptions>;
  };
  agentTools?: {
    callTool(
      scope: { environmentId: string; projectId: string; tabId: string },
      tool: string,
      args: Record<string, unknown>,
    ): Promise<InProcessToolResult>;
    listTools(scope: {
      environmentId: string;
      projectId: string;
      tabId: string;
    }): Promise<InProcessToolInfo[]>;
  };
}

type LaunchBase = { baseBranch: string; baseCommit: string };
type PersistLaunchBase = (base: LaunchBase) => void | Promise<void>;

export class ScheduleAuthorityError extends Error {}

/** Tools a schedule may never call: scheduling from a schedule, and reads. */
export const SCHEDULE_TOOL_NAMES = [
  "create_schedule",
  "list_schedules",
  "cancel_schedule",
  "pause_schedule",
  "resume_schedule",
  "update_schedule",
] as const;

/** Only the user's own message may ask for these, so no schedule can. */
const USER_TURN_TOOLS: ReadonlySet<string> = new Set(["restart_nodes"]);

const RETRYABLE_PUBLIC_CODES = new Set(["busy", "not-ready", "dispatch-parked"]);

export function fireRequestId(fire: Pick<ScheduleFire, "fireId">): string {
  return `sched:${fire.fireId}`;
}

function bounded(message: string, limit = 500): string {
  const trimmed = message.replace(/\s+/g, " ").trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

function errorMessage(error: unknown): string {
  return bounded(error instanceof Error ? error.message : String(error));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** The owner tool a schedule action calls (agents and coordinators). */
function ownerTool(action: Extract<ScheduleAction, { kind: "action" }>): string {
  return action.action === "mail.send" ? "send_message" : action.action;
}

/** Whether firing `action` for `input` would need a confirmation nobody can give at fire time. */
function needsConfirmation(action: PublicActionName, input: Record<string, unknown>): boolean {
  const contract = PUBLIC_ACTION_INPUTS[action];
  if (contract.confirmation !== "always") return false;
  if (contract.confirmWhen === "discard") return input.discard === true;
  return true;
}

function publicCall(
  action: ScheduleAction,
): { action: PublicActionName; input: Record<string, unknown> } | null {
  switch (action.kind) {
    case "action":
      return isPublicActionName(action.action)
        ? { action: action.action, input: action.input }
        : null;
    case "prompt":
      return {
        action: "session.prompt",
        input: {
          sessionId: encodePublicSessionId(action.environmentId, action.tabId),
          prompt: action.prompt,
          ...(action.mode ? { mode: action.mode } : {}),
        },
      };
    case "launch":
      return { action: "environment.launch", input: launchInput(action) };
    case "graph":
    case "tell":
      // A graph launch goes through the graph launch service, and a `tell` is
      // turned into another action first; neither is a `public_action` itself.
      return null;
  }
}

const GRAPH_OWNER_REFUSAL =
  "Only the app and the CLI schedule a graph action; a coordinator schedules its own launch_graph tool";

/** Graph launch refusals that mean the target is gone. */
const GRAPH_TARGET_GONE = new Set(["not-found"]);
/** Graph launch refusals a later attempt can outgrow. */
const GRAPH_RETRYABLE = new Set(["disabled"]);

function launchInput(action: Extract<ScheduleAction, { kind: "launch" }>): Record<string, unknown> {
  return {
    projectId: action.projectId,
    type: action.type ?? "local",
    agent: action.agent,
    prompt: action.prompt,
    ...(action.name ? { name: action.name } : {}),
    ...(action.model ? { model: action.model } : {}),
    ...(action.reasoning ? { reasoning: action.reasoning } : {}),
    ...(action.mode ? { mode: action.mode } : {}),
    ...(action.baseBranch ? { baseBranch: action.baseBranch } : {}),
    ...(action.baseCommit ? { baseCommit: action.baseCommit } : {}),
  };
}

/** Firings whose outside text is held for a repeated attempt. */
const FETCHED_FIRES = 20;

export class ScheduledJobExecutor {
  private readonly fetched = new Map<string, Map<string, Promise<EventDetails | null>>>();

  constructor(private readonly runtime: ScheduledJobRuntime) {}

  // -------------------------------------------------------------------------
  // Creation-time checks

  /**
   * Refuses an action its owner could not perform directly. Run again at
   * every fire (the owner's rights may have changed since), so this is the
   * early, friendly half of the check.
   */
  async validate(
    owner: ScheduleOwner,
    action: ScheduleAction,
    trigger?: ScheduleTrigger,
  ): Promise<void> {
    if (trigger?.kind === "event") {
      const refusal = eventActionRefusal(action);
      if (refusal) throw new ScheduleAuthorityError(refusal);
      if (!this.runtime.events) throw new ScheduleAuthorityError("Events are unavailable");
    }
    if (action.kind === "tell") {
      if (trigger?.kind !== "event") {
        throw new ScheduleAuthorityError("Only an automation that fires on an event can tell");
      }
      await this.validateTell(owner, action, trigger);
      return;
    }
    if (isReminderToSelf(owner, action)) return;
    if (action.kind === "graph") {
      await this.validateGraph(owner, action);
      return;
    }
    switch (owner.kind) {
      case "operator":
      case "control-mcp": {
        const call = publicCall(action);
        if (!call) {
          throw new ScheduleAuthorityError(
            `"${action.kind === "action" ? action.action : action.kind}" is not a public action`,
          );
        }
        this.assertPublicActionSchedulable(owner, call.action, call.input);
        if (action.kind !== "launch") this.assertParses(call.action, call.input);
        return;
      }
      case "agent": {
        if (action.kind !== "action") {
          throw new ScheduleAuthorityError(
            "Agents can schedule their own tools only (for example send_message); ask the coordinator or the user to schedule prompts and launches",
          );
        }
        if (!this.runtime.agentTools)
          throw new ScheduleAuthorityError("Agent tools are unavailable");
        const tools = await this.runtime.agentTools.listTools(owner);
        this.assertToolSchedulable(tools, ownerTool(action));
        return;
      }
      case "coordinator": {
        const scope = await this.coordinatorScope(owner);
        if (!this.runtime.controlMcp)
          throw new ScheduleAuthorityError("Control MCP is unavailable");
        const tools = await this.runtime.controlMcp.listCoordinatorTools(scope);
        const tool =
          action.kind === "action"
            ? ownerTool(action)
            : action.kind === "prompt"
              ? "send_prompt_to_tab"
              : "launch_environment";
        this.assertToolSchedulable(tools, tool);
        return;
      }
    }
  }

  /** Whoever it tells, its owner has to be able to tell them directly. */
  private async validateTell(
    owner: ScheduleOwner,
    action: ScheduleTellAction,
    trigger: ScheduleTrigger,
  ): Promise<void> {
    if (action.to.kind !== "owner") {
      await this.validate(
        owner,
        this.tellAsMail(owner, { environmentId: "environment", tabId: "tab" }, "subject", "body"),
        trigger,
      );
    }
    if (action.launch) await this.validate(owner, action.launch, trigger);
  }

  /** A message to a tab, on the surface its owner sends messages with. */
  private tellAsMail(
    owner: ScheduleOwner,
    tab: { environmentId: string; tabId: string },
    subject: string,
    body: string,
  ): Extract<ScheduleAction, { kind: "action" }> {
    return {
      kind: "action",
      action: owner.kind === "agent" || owner.kind === "coordinator" ? "send_message" : "mail.send",
      input: { toEnvironmentId: tab.environmentId, toTabId: tab.tabId, subject, body },
    };
  }

  /**
   * A `graph` action is the operator's (the app, the CLI): it runs through the
   * graph launch service as `requestedBy: "schedule"`. A coordinator schedules
   * its own `launch_graph` tool instead (`type: "tool"`), so the run is its
   * own and it gets the run's status wakes. The template must resolve and be
   * launchable now: trusted, not an engine template, compiling cleanly.
   * Never authoring.
   */
  private async validateGraph(
    owner: ScheduleOwner,
    action: Extract<ScheduleAction, { kind: "graph" }>,
  ): Promise<void> {
    if (owner.kind !== "operator") {
      throw new ScheduleAuthorityError(GRAPH_OWNER_REFUSAL);
    }
    if (!this.runtime.graphs) throw new ScheduleAuthorityError("Graph launches are unavailable");
    let options: GraphLaunchOptions;
    try {
      options = await this.runtime.graphs.options({
        ref: action.request.ref,
        projectId: action.request.projectId,
        ...(action.request.environment.kind === "existing"
          ? { environmentId: action.request.environment.environmentId }
          : { create: action.request.environment.create }),
      });
    } catch (error) {
      throw new ScheduleAuthorityError(`This graph cannot be launched: ${errorMessage(error)}`);
    }
    if (!options.launchable) {
      throw new ScheduleAuthorityError(
        `This graph cannot be launched: ${options.blockedReason ?? "it is not launchable"}`,
      );
    }
  }

  /** The operator's scheduled graph launch, through the launch service. */
  private async runGraph(job: ScheduledJob, fire: ScheduleFire): Promise<FireResult> {
    if (job.action.kind !== "graph") throw new Error("Not a graph launch");
    if (!this.runtime.graphs) {
      return {
        ok: false,
        error: { code: "unavailable", message: "Graph launches are unavailable" },
        retry: true,
      };
    }
    try {
      const launched = await this.runtime.graphs.launch(
        { ...job.action.request, requestId: fireRequestId(fire) },
        { requestedBy: "schedule", scheduleId: job.id },
      );
      return {
        ok: true,
        outcome: {
          runId: launched.runId,
          ...(launched.environmentId ? { environmentId: launched.environmentId } : {}),
          summary: `graph run ${launched.repeated ? "already launched" : "launched"} (${launched.status})`,
        },
      };
    } catch (error) {
      const code =
        isRecord(error) && typeof error.code === "string" ? error.code : "graph-launch-failed";
      return {
        ok: false,
        error: { code, message: errorMessage(error) },
        retry: GRAPH_RETRYABLE.has(code),
        ...(GRAPH_TARGET_GONE.has(code) ? { pause: "target-deleted" as const } : {}),
      };
    }
  }

  private assertPublicActionSchedulable(
    owner: Extract<ScheduleOwner, { kind: "operator" | "control-mcp" }>,
    action: PublicActionName,
    input: Record<string, unknown>,
  ): void {
    if (!PUBLIC_ACTIONS[action].mutation) {
      throw new ScheduleAuthorityError(
        `${action} is a read; schedule an action that changes something`,
      );
    }
    if (action.startsWith("schedule.")) {
      throw new ScheduleAuthorityError("A schedule cannot create or change schedules");
    }
    if (needsConfirmation(action, input)) {
      throw new ScheduleAuthorityError(
        `${action} always needs a confirmation, which nobody can give when a schedule fires`,
      );
    }
    if (owner.kind === "control-mcp") {
      const policy = this.runtime.controlMcp?.credentialPolicy(owner.credentialId);
      if (!policy) throw new ScheduleAuthorityError("This Control MCP credential no longer exists");
      if (!controlMcpActionAllowed(policy, action)) {
        throw new ScheduleAuthorityError(`This credential may not run ${action}`);
      }
    }
  }

  private assertParses(action: PublicActionName, input: Record<string, unknown>): void {
    const handler = this.runtime.publicHandlers?.().find((item) => item.action === action);
    if (!handler) return;
    try {
      handler.parse(input);
    } catch (error) {
      throw new ScheduleAuthorityError(`Invalid input for ${action}: ${errorMessage(error)}`);
    }
  }

  private assertToolSchedulable(tools: readonly InProcessToolInfo[], tool: string): void {
    if ((SCHEDULE_TOOL_NAMES as readonly string[]).includes(tool)) {
      throw new ScheduleAuthorityError("A schedule cannot create, change or cancel schedules");
    }
    if (USER_TURN_TOOLS.has(tool)) {
      throw new ScheduleAuthorityError(
        `${tool} needs the user's own message, so it cannot be scheduled`,
      );
    }
    const found = tools.find((item) => item.name === tool);
    if (!found)
      throw new ScheduleAuthorityError(`You cannot call ${tool}, so it cannot be scheduled`);
    if (found.readOnly) {
      throw new ScheduleAuthorityError(
        `${tool} only reads; schedule an action that changes something`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Fire time

  async execute(
    job: ScheduledJob,
    fire: ScheduleFire,
    persistBase: PersistLaunchBase,
  ): Promise<FireResult> {
    if (!isEventJob(job)) return this.dispatch(job, fire, persistBase);
    if (!this.runtime.events) {
      return {
        ok: false,
        error: { code: "unavailable", message: "Events are unavailable" },
        retry: true,
      };
    }
    const events = this.eventsFor(fire, this.runtime.events);
    let result: FireResult;
    try {
      // Checked again: what an owner may do can have changed since it was made.
      const refusal = eventActionRefusal(job.action);
      if (refusal) throw new ScheduleAuthorityError(refusal);
      result =
        job.action.kind === "tell"
          ? await this.tell(job, job.action, fire, events, persistBase)
          : await this.dispatch(
              { ...job, action: await withEventText(job, fire, job.action, events) },
              fire,
              persistBase,
            );
    } catch (error) {
      result = failedFire(error);
    }
    if (!result.ok && alreadySent(result.error, fire)) result = ALREADY_SENT;
    if (result.ok || !result.retry) this.fetched.delete(fire.fireId);
    await this.recordCauses(fire, result, events);
    return result;
  }

  /**
   * `events` with the outside text of one firing read once, so an attempt
   * repeated because its target was busy sends the same message again.
   */
  private eventsFor(fire: ScheduleFire, events: EventDeliveryPort): EventDeliveryPort {
    const kept = this.fetched.get(fire.fireId) ?? new Map<string, Promise<EventDetails | null>>();
    this.fetched.delete(fire.fireId);
    this.fetched.set(fire.fireId, kept);
    for (const oldest of this.fetched.keys()) {
      if (this.fetched.size <= FETCHED_FIRES) break;
      this.fetched.delete(oldest);
    }
    return {
      ...events,
      details: (event, maxChars) => {
        const key = `${event.seq}:${event.type}:${event.subject}:${maxChars}`;
        const known = kept.get(key) ?? events.details(event, maxChars);
        kept.set(key, known);
        return known;
      },
    };
  }

  private async tell(
    job: ScheduledJob,
    action: ScheduleTellAction,
    fire: ScheduleFire,
    events: EventDeliveryPort,
    persistBase: PersistLaunchBase,
  ): Promise<FireResult> {
    const plan = await planTell(action, fire, events);
    const { owner } = job;
    const person = owner.kind === "operator" || owner.kind === "control-mcp";
    if (plan.to === "tab") {
      const body = await eventText(job, fire, action.message, events, "mail");
      if (owner.kind === "operator") return this.notice(job, fire, plan.tab, body);
      const mail = this.tellAsMail(owner, plan.tab, job.name, body);
      return this.dispatch({ ...job, action: mail }, fire, persistBase);
    }
    if (plan.to === "gone" && action.launch) {
      const prompt = await eventText(
        job,
        fire,
        `${action.launch.prompt}\n\n${action.message}`,
        events,
        "prompt",
      );
      return this.dispatch({ ...job, action: { ...action.launch, prompt } }, fire, persistBase);
    }
    if (plan.to === "owner" && !person) {
      const body = await eventText(job, fire, action.message, events, "mail");
      return this.sendReminder(job, fireRequestId(fire), job.name, body);
    }
    const event = fire.cause?.events.at(-1);
    const notice: FireNotice = {
      title: job.name,
      body: [
        action.message,
        ...eventFacts(fire),
        ...(plan.to === "gone" ? [`${plan.why} Nothing was started.`] : []),
      ].join("\n"),
      channel: "alerts",
      ...(event?.environmentId ? { environmentId: event.environmentId } : {}),
      ...(event ? { projectId: event.projectId } : {}),
    };
    return { ok: true, outcome: { summary: "shown in alerts" }, notice };
  }

  /**
   * The operator's automation tells a tab: a backend notice, like the other
   * notices about workflows, so it wakes an idle agent and waits for a busy one.
   */
  private async notice(
    job: ScheduledJob,
    fire: ScheduleFire,
    tab: { environmentId: string; tabId: string },
    body: string,
  ): Promise<FireResult> {
    const projectId = fire.cause?.events.at(-1)?.projectId ?? "";
    const message = await this.runtime.storage.sendAgentMail(
      { kind: "system", projectId, source: "workflow", resourceId: `automation:${job.id}` },
      {
        requestId: fireRequestId(fire),
        toEnvironmentId: tab.environmentId,
        toTabId: tab.tabId,
        subject: job.name,
        body,
      },
    );
    return {
      ok: true,
      outcome: {
        messageId: message.id,
        environmentId: message.toEnvironmentId,
        summary: "message sent",
      },
    };
  }

  /** Remembers what this firing set in motion, so it is not set off by it. */
  private async recordCauses(
    fire: ScheduleFire,
    result: FireResult,
    events: EventDeliveryPort,
  ): Promise<void> {
    const outcome = result.outcome;
    const causes = [`request:${fireRequestId(fire)}`];
    if (outcome?.operationId) causes.push(`request:${outcome.operationId}`);
    if (outcome?.messageId) causes.push(`request:mail-inject-${outcome.messageId}`);
    if (outcome?.runId) causes.push(`run:${outcome.runId}`);
    if (outcome?.environmentId) {
      const createdAt = await events.environmentCreatedAt(outcome.environmentId).catch(() => null);
      // Only an environment this firing started is its doing for good.
      if (createdAt && fire.startedAt && createdAt >= fire.startedAt) {
        causes.push(`environment:${outcome.environmentId}`);
      }
    }
    events.recordCauses(causes, fire.cause?.chain ?? []);
  }

  /** Tells the agent or coordinator that made an automation something about it. */
  async tellOwner(
    job: ScheduledJob,
    notice: { id: string; title: string; body: string },
  ): Promise<void> {
    await this.sendReminder(job, `automation:${notice.id}`, notice.title, notice.body);
  }

  private async dispatch(
    job: ScheduledJob,
    fire: ScheduleFire,
    persistBase: PersistLaunchBase,
  ): Promise<FireResult> {
    try {
      if (job.owner.kind === "agent" && this.runtime.agentTools) {
        try {
          await this.runtime.agentTools.listTools(job.owner);
        } catch (error) {
          if (isRecord(error) && error.code === "capability-denied") {
            throw new ScheduleAuthorityError(errorMessage(error));
          }
          throw error;
        }
      }
      if (isReminderToSelf(job.owner, job.action)) return await this.remind(job, fire);
      if (job.action.kind === "graph" && job.owner.kind === "operator") {
        return await this.runGraph(job, fire);
      }
      if (job.action.kind === "graph") throw new ScheduleAuthorityError(GRAPH_OWNER_REFUSAL);
      switch (job.owner.kind) {
        case "operator":
          return await this.runPublic(job, fire, "operator", undefined, persistBase);
        case "control-mcp": {
          const policy = this.runtime.controlMcp?.credentialPolicy(job.owner.credentialId);
          if (!policy) {
            return {
              ok: false,
              error: {
                code: "authority-lost",
                message: "The Control MCP credential that created this schedule was revoked",
              },
              pause: "authority-lost",
            };
          }
          return await this.runPublic(
            job,
            fire,
            controlMcpAuthority(job.owner.credentialId),
            policy,
            persistBase,
          );
        }
        case "agent":
          return await this.runAgentTool(job, fire, job.owner);
        case "coordinator":
          return await this.runCoordinatorTool(job, fire, job.owner, persistBase);
      }
    } catch (error) {
      return failedFire(error);
    }
  }

  private async runPublic(
    job: ScheduledJob,
    fire: ScheduleFire,
    authority: PublicAuthority,
    policy: ControlMcpCredentialPolicy | undefined,
    persistBase: PersistLaunchBase,
  ): Promise<FireResult> {
    let action = job.action;
    const resolved: ScheduleFireOutcome = {};
    if (action.kind === "launch" && !action.baseCommit) {
      let branch = fire.outcome?.baseBranch;
      let commit = fire.outcome?.baseCommit;
      if (!branch || !commit) {
        const tip = await this.runtime.invoke<unknown>("get_project_base_branch_tip", {
          projectId: action.projectId,
          ...(action.baseBranch ? { branch: action.baseBranch } : {}),
        });
        commit = isRecord(tip) ? stringField(tip.commit) : undefined;
        branch = isRecord(tip) ? stringField(tip.branch) : undefined;
        if (!commit || !branch || (action.baseBranch && branch !== action.baseBranch)) {
          return {
            ok: false,
            error: {
              code: "base-unavailable",
              message: `Could not resolve the newest commit of ${action.baseBranch ?? "the base branch"}`,
            },
          };
        }
        await persistBase({ baseBranch: branch, baseCommit: commit });
      }
      action = { ...action, baseBranch: branch, baseCommit: commit };
      resolved.baseBranch = branch;
      resolved.baseCommit = commit;
    }
    const call = publicCall(action);
    if (!call)
      return { ok: false, error: { code: "invalid-action", message: "Not a public action" } };
    if (policy && !controlMcpActionAllowed(policy, call.action)) {
      return {
        ok: false,
        error: {
          code: "authority-lost",
          message: `The credential may no longer run ${call.action}`,
        },
        pause: "authority-lost",
      };
    }
    const response = await this.runtime.invoke<PublicActionResponse>(
      "public_action",
      withPublicAuthority(
        {
          schemaVersion: PUBLIC_API_SCHEMA_VERSION,
          action: call.action,
          actionVersion: PUBLIC_ACTIONS[call.action].version,
          input: call.input,
          request: { requestId: fireRequestId(fire) },
        },
        authority,
      ),
    );
    const outcome: ScheduleFireOutcome = { ...resolved };
    if (response.receipt?.operationId) outcome.operationId = response.receipt.operationId;
    if (response.ok) {
      Object.assign(outcome, idsFrom(response.result));
      outcome.summary = `${call.action} ${response.receipt?.state ?? "accepted"}`;
      return { ok: true, outcome };
    }
    const code = response.error.code;
    return {
      ok: false,
      error: { code, message: bounded(response.error.message) },
      retry: RETRYABLE_PUBLIC_CODES.has(code),
      ...(code === "not-found" && (job.action.kind === "prompt" || call.action === "mail.send")
        ? { pause: "target-deleted" as const }
        : {}),
      outcome,
    };
  }

  private async runAgentTool(
    job: ScheduledJob,
    fire: ScheduleFire,
    owner: Extract<ScheduleOwner, { kind: "agent" }>,
  ): Promise<FireResult> {
    if (job.action.kind !== "action") {
      throw new ScheduleAuthorityError("Agents can schedule their own tools only");
    }
    if (!this.runtime.agentTools) {
      return {
        ok: false,
        error: { code: "unavailable", message: "Agent tools are not running" },
        retry: true,
      };
    }
    const tool = ownerTool(job.action);
    if ((SCHEDULE_TOOL_NAMES as readonly string[]).includes(tool)) {
      throw new ScheduleAuthorityError("A schedule cannot create, change or cancel schedules");
    }
    const result = await this.runtime.agentTools.callTool(owner, tool, {
      ...job.action.input,
      requestId: fireRequestId(fire),
    });
    return toolOutcome(tool, result);
  }

  private async runCoordinatorTool(
    job: ScheduledJob,
    fire: ScheduleFire,
    owner: Extract<ScheduleOwner, { kind: "coordinator" }>,
    persistBase: PersistLaunchBase,
  ): Promise<FireResult> {
    if (!this.runtime.controlMcp) {
      return {
        ok: false,
        error: { code: "unavailable", message: "Control MCP is not running" },
        retry: true,
      };
    }
    const scope = await this.coordinatorScope(owner);
    const requestId = fireRequestId(fire);
    const action = job.action;
    let tool: string;
    let args: Record<string, unknown>;
    const resolved: ScheduleFireOutcome = {};
    if (action.kind === "action") {
      tool = ownerTool(action);
      args = { ...action.input, requestId };
    } else if (action.kind === "graph") {
      throw new ScheduleAuthorityError(GRAPH_OWNER_REFUSAL);
    } else if (action.kind === "tell") {
      throw new Error("A tell is turned into another action before it is dispatched");
    } else if (action.kind === "prompt") {
      tool = "send_prompt_to_tab";
      args = {
        requestId,
        environmentId: action.environmentId,
        tabId: action.tabId,
        prompt: action.prompt,
        ...(action.mode ? { conversationMode: action.mode } : {}),
        ...(action.nodeId ? { nodeId: action.nodeId } : {}),
      };
    } else {
      const stored = fire.outcome;
      const base =
        stored?.baseBranch && stored.baseCommit
          ? { ok: true as const, baseBranch: stored.baseBranch, baseCommit: stored.baseCommit }
          : await this.coordinatorLaunchBase(scope, action);
      if (!base.ok)
        return { ok: false, error: { code: "base-unavailable", message: base.message } };
      await persistBase({ baseBranch: base.baseBranch, baseCommit: base.baseCommit });
      resolved.baseBranch = base.baseBranch;
      resolved.baseCommit = base.baseCommit;
      tool = "launch_environment";
      args = {
        requestId,
        projectId: action.projectId,
        environmentType: action.type === "container" ? "containerized" : "local",
        agent: action.agent,
        prompt: action.prompt,
        baseBranch: base.baseBranch,
        baseCommit: base.baseCommit,
        ...(action.name ? { name: action.name } : {}),
        ...(action.model ? { modelId: action.model } : {}),
        ...(action.reasoning ? { reasoningId: action.reasoning } : {}),
        ...(action.mode ? { conversationMode: action.mode } : {}),
        ...(action.nodeId ? { nodeId: action.nodeId } : {}),
      };
    }
    if ((SCHEDULE_TOOL_NAMES as readonly string[]).includes(tool)) {
      throw new ScheduleAuthorityError("A schedule cannot create, change or cancel schedules");
    }
    const result = await this.runtime.controlMcp.callCoordinatorTool(scope, tool, args);
    const outcome = toolOutcome(tool, result);
    outcome.outcome = { ...resolved, ...outcome.outcome };
    return outcome;
  }

  /**
   * The base a scheduled coordinator launch uses: a pinned commit as given,
   * otherwise the newest commit of the branch (the repository's base branch
   * by default) when the schedule fires.
   */
  private async coordinatorLaunchBase(
    scope: CoordinatorControlScope,
    action: Extract<ScheduleAction, { kind: "launch" }>,
  ): Promise<
    { ok: true; baseBranch: string; baseCommit: string } | { ok: false; message: string }
  > {
    if (action.baseBranch && action.baseCommit) {
      return { ok: true, baseBranch: action.baseBranch, baseCommit: action.baseCommit };
    }
    if (action.nodeId) {
      // Another node: its own default base, read the way the coordinator would.
      const options = await this.runtime.controlMcp!.callCoordinatorTool(
        scope,
        "get_launch_options",
        {
          projectId: action.projectId,
          nodeId: action.nodeId,
        },
      );
      const base = isRecord(options.structuredContent?.coordinatorBase)
        ? options.structuredContent.coordinatorBase
        : null;
      const branch = stringField(base?.baseBranch);
      const commit = stringField(base?.baseCommit);
      if (options.isError || !branch || !commit) {
        return { ok: false, message: "The node's base branch could not be resolved" };
      }
      if (action.baseBranch && action.baseBranch !== branch) {
        return {
          ok: false,
          message: `Only the node's base branch (${branch}) resolves at fire time; pin baseCommit to launch from ${action.baseBranch}`,
        };
      }
      return { ok: true, baseBranch: branch, baseCommit: commit };
    }
    const tip = await this.runtime.invoke<unknown>("get_project_base_branch_tip", {
      projectId: action.projectId,
      ...(action.baseBranch ? { branch: action.baseBranch } : {}),
    });
    const branch = isRecord(tip) ? stringField(tip.branch) : undefined;
    const commit = isRecord(tip) ? stringField(tip.commit) : undefined;
    if (!branch || !commit || (action.baseBranch && branch !== action.baseBranch)) {
      return {
        ok: false,
        message: `Could not resolve the newest commit of ${action.baseBranch ?? "the base branch"}`,
      };
    }
    return { ok: true, baseBranch: branch, baseCommit: commit };
  }

  /**
   * The scope a coordinator's schedule runs under. A main schedule follows
   * the project's main coordinator to whichever conversation holds it now; a
   * side schedule needs its own conversation still open.
   */
  async coordinatorScope(
    owner: Extract<ScheduleOwner, { kind: "coordinator" }>,
  ): Promise<CoordinatorControlScope> {
    const workspace = await this.runtime.storage.coordinators.getCoordinatorWorkspace(
      owner.projectId,
    );
    if (!workspace || workspace.id !== owner.coordinatorId) {
      throw new ScheduleAuthorityError(
        "The coordinator that created this schedule no longer exists",
      );
    }
    const conversation =
      owner.role === "main"
        ? coordinatorMainConversation(workspace)
        : workspace.conversations.find(
            (item) => item.id === owner.conversationId && !item.closedAt,
          );
    if (!conversation) {
      if (owner.role === "side") {
        throw new ScheduleAuthorityError(
          "The side conversation that created this schedule was closed",
        );
      }
      throw new OwnerUnavailableError("No main coordinator conversation is open");
    }
    return {
      role: "coordinator",
      projectId: owner.projectId,
      coordinatorId: owner.coordinatorId,
      conversationId: conversation.id,
      mailboxIncarnationId: conversation.mailboxIncarnationId,
      capabilities: coordinatorRoleCapabilities(owner.role),
      // The fire is framed from the turn that set the schedule, not the
      // conversation's newest. An older schedule without it reads the newest.
      ...(owner.turnOrigin ? { turnOrigin: owner.turnOrigin } : {}),
    };
  }

  /** A reminder to the owner's own mailbox, as a backend notice. */
  private async remind(job: ScheduledJob, fire: ScheduleFire): Promise<FireResult> {
    if (job.action.kind !== "action") throw new Error("Only mail can be a reminder");
    const body = stringField(job.action.input.body) ?? job.name;
    const subject = stringField(job.action.input.subject) ?? `Scheduled reminder: ${job.name}`;
    const grant = scheduleAccountSwitchGrant(job.action);
    const grantNote = grant
      ? `\n\nThe user asked for this in their own words: "${grant.userInstruction}". This timer carries their permission to switch the active ${grant.platforms.join(" or ")} account${grant.nodeIds?.length ? ` (also on node ${grant.nodeIds.join(", ")})` : ""} without asking again, for ${SCHEDULED_JOB_LIMITS.selfTimerGrantWindowMs / 3_600_000} hours after this reminder was delivered: pass scheduleId ${job.id} to switch_provider_account.`
      : "";
    const text = `${body}${grantNote}\n\n(Scheduled by you: ${job.name}, schedule ${job.id}.)`;
    const due = overdueSince(job, fire);
    if (due === null) return this.sendReminder(job, fireRequestId(fire), subject, text);
    const overdue = `This timer is overdue: it was due at ${due} and could not be delivered until now. Check what has changed since.\n\n${text}`;
    if (Buffer.byteLength(overdue) <= AGENT_MAIL_MAX_BODY_BYTES)
      return this.sendReminder(job, fireRequestId(fire), subject, overdue);
    // A reminder that fills the message leaves no room for the note, so its subject says it.
    const late = `Overdue, was due ${due}: ${subject}`;
    return this.sendReminder(
      job,
      fireRequestId(fire),
      late.length > AGENT_MAIL_MAX_SUBJECT_LENGTH
        ? `${late.slice(0, AGENT_MAIL_MAX_SUBJECT_LENGTH - 1)}…`
        : late,
      text,
    );
  }

  private async sendReminder(
    job: ScheduledJob,
    requestId: string,
    subject: string,
    body: string,
  ): Promise<FireResult> {
    const owner = job.owner;
    let destination: { projectId: string; environmentId: string; tabId: string };
    if (owner.kind === "agent") {
      destination = {
        projectId: owner.projectId,
        environmentId: owner.environmentId,
        tabId: owner.tabId,
      };
    } else if (owner.kind === "coordinator") {
      if (owner.role === "main") {
        // The coordinator address reaches whichever conversation is main now,
        // and starts one if none is open, as any agent mail to it does.
        await this.coordinatorScope(owner).catch((error: unknown) => {
          if (!(error instanceof OwnerUnavailableError)) throw error;
        });
        destination = {
          projectId: owner.projectId,
          environmentId: COORDINATOR_MAIL_ADDRESS,
          tabId: "",
        };
      } else {
        const scope = await this.coordinatorScope(owner);
        destination = {
          projectId: owner.projectId,
          environmentId: coordinatorRuntimeId(scope.coordinatorId, scope.conversationId),
          tabId: "",
        };
      }
    } else {
      throw new Error("Only agents and coordinators send reminders to themselves");
    }
    const message = await this.runtime.storage.sendAgentMail(
      // The session's own text comes back as its own note, not as Orkestrator's.
      {
        kind: "system",
        projectId: destination.projectId,
        source: "self-reminder",
        resourceId: job.id,
      },
      {
        requestId,
        toEnvironmentId: destination.environmentId,
        toTabId: destination.tabId,
        subject,
        body,
      },
    );
    return {
      ok: true,
      outcome: {
        messageId: message.id,
        environmentId: message.toEnvironmentId,
        summary: "reminder delivered to your own inbox",
      },
    };
  }
}

/** When a long overdue timer was due, so its owner does not act as if it were on time. */
function overdueSince(job: ScheduledJob, fire: ScheduleFire): string | null {
  const due = Date.parse(fire.scheduledFor);
  // Claimed by the service's clock just before this.
  const now = Date.parse(fire.heartbeatAt ?? "");
  if (!(now - due > SCHEDULED_JOB_LIMITS.overdueNoteMs)) return null;
  return formatInstantInZone(due, job.timeZone);
}

export class OwnerUnavailableError extends Error {}

const ALREADY_SENT: FireResult = {
  ok: true,
  outcome: { summary: "already sent before the backend restarted" },
};

/** Refusals that are about the request key. Any other conflict means nothing was sent. */
const REUSED_KEY_CODES = new Set(["request-conflict", "idempotency-conflict", "already-delivered"]);

/**
 * Whether a refusal means an earlier attempt of this firing went through
 * before the backend running it stopped. The outside text in a message is read
 * again after a restart, so the repeated message can differ from the first and
 * be refused under the same request key.
 */
function alreadySent(error: { code: string; message: string }, fire: ScheduleFire): boolean {
  return (
    (fire.interruptions ?? 0) > 0 &&
    (REUSED_KEY_CODES.has(error.code) || /was already used/i.test(error.message))
  );
}

function failedFire(error: unknown): FireResult {
  if (error instanceof ScheduleAuthorityError) {
    return {
      ok: false,
      error: { code: "authority-lost", message: errorMessage(error) },
      pause: "authority-lost",
    };
  }
  if (error instanceof OwnerUnavailableError) {
    return {
      ok: false,
      error: { code: "owner-unavailable", message: errorMessage(error) },
      retry: true,
    };
  }
  if (refusedForRoom(error)) {
    return {
      ok: false,
      error: { code: error.code, message: errorMessage(error) },
      noRoom: true,
    };
  }
  return { ok: false, error: { code: "fire-failed", message: errorMessage(error) } };
}

function idsFrom(result: unknown): ScheduleFireOutcome {
  if (!isRecord(result)) return {};
  const outcome: ScheduleFireOutcome = {};
  const messageId =
    stringField(result.messageId) ??
    (isRecord(result.message) ? stringField(result.message.id) : undefined);
  if (messageId) outcome.messageId = messageId;
  const environment = isRecord(result.environment) ? result.environment : null;
  const environmentId =
    stringField(result.environmentId) ??
    stringField(environment?.id) ??
    stringField(result.toEnvironmentId);
  if (environmentId) outcome.environmentId = environmentId;
  const sessionId = stringField(result.sessionId);
  if (sessionId) outcome.sessionId = sessionId;
  const runId =
    stringField(result.runId) ?? stringField(result.workflowId) ?? stringField(result.pipelineId);
  if (runId) outcome.runId = runId;
  return outcome;
}

function toolOutcome(tool: string, result: InProcessToolResult): FireResult {
  if (result.isError) {
    const message = bounded(result.text || `${tool} failed`);
    const lower = message.toLowerCase();
    const retry =
      /\bbusy\b|not ready|still running|already has an open|waiting on|owner-unavailable/.test(
        lower,
      );
    const authority =
      /capability-denied|capability denied|cannot access|no longer valid|credential/.test(lower);
    return {
      ok: false,
      error: { code: authority ? "authority-lost" : "tool-error", message },
      retry,
      ...(authority ? { pause: "authority-lost" as const } : {}),
    };
  }
  let parsed: unknown = result.structuredContent;
  if (!parsed) {
    try {
      parsed = JSON.parse(result.text) as unknown;
    } catch {
      parsed = undefined;
    }
  }
  if (isRecord(parsed)) {
    const dispatch = stringField(parsed.outcome);
    const error = isRecord(parsed.error) ? parsed.error : null;
    const message =
      stringField(parsed.error) ?? stringField(error?.message) ?? stringField(parsed.message);
    if (
      parsed.ok === false ||
      parsed.error ||
      (tool === "send_prompt_to_tab" && dispatch !== "accepted")
    ) {
      const code =
        stringField(error?.code) ??
        (tool === "send_prompt_to_tab" ? `dispatch-${dispatch ?? "unknown"}` : "startup-failed");
      return {
        ok: false,
        error: { code, message: bounded(message ?? `${tool} ${dispatch ?? "failed"}`) },
        // Unknown admission is ambiguous: retain it without resubmitting.
        retry: dispatch !== "unknown" && /busy|not-ready|parked/.test(code),
        outcome: { ...idsFrom(parsed), summary: `${tool} ${dispatch ?? "failed"}` },
      };
    }
  } else if (tool === "send_prompt_to_tab") {
    return {
      ok: false,
      error: { code: "dispatch-unknown", message: "Prompt acceptance could not be confirmed" },
    };
  }
  return { ok: true, outcome: { ...idsFrom(parsed), summary: `${tool} succeeded` } };
}

/** A short stable id for a request key (owner + caller request id). */
export function requestDigest(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}
