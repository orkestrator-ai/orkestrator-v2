/**
 * Which kinds of agent exist, what each may do and who can message whom.
 *
 * This is the one description behind Orkestrator's per-turn instructions
 * (`orkestratorHomeRules`), the `get_agent_access` tool
 * (`control-mcp/home-agent-access.ts`) and the table in
 * docs/architecture/agent-messaging.md ("Who can message whom"). Nothing here
 * grants anything. Coordinator abilities are read from the capabilities a
 * credential is issued with, which this module owns. Rules that exist only in
 * code (mail routes, denied commands, an environment agent's tools) are
 * declared once here, and `control-mcp/agent-access-conformance.test.ts` runs
 * the real code and fails when the two disagree.
 */
import { CREDENTIAL_HUMAN_ONLY_COMMANDS } from "@orkestrator/protocol/contract/domains/config";

export const AGENT_KINDS = [
  "orkestrator",
  "orkestrator-side",
  "project-coordinator",
  "project-side",
  "environment-agent",
  "pipeline-agent",
] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export const AGENT_KIND_NAMES: Readonly<Record<AgentKind, string>> = {
  orkestrator: "Orkestrator's main conversation",
  "orkestrator-side": "A side conversation beside Orkestrator",
  "project-coordinator": "A project's main coordinator",
  "project-side": "A project's side agent",
  "environment-agent": "An agent in an environment",
  "pipeline-agent": "A build pipeline step's agent",
};

/**
 * What a project conversation's Control MCP credential may do. A side agent
 * reads the project, talks to the main coordinator and schedules its own
 * reminders; it launches nothing, so every worker reports to one place.
 */
export function coordinatorRoleCapabilities(role: "main" | "side"): string[] {
  return role === "side"
    ? ["discovery", "mail", "schedules"]
    : [
        "discovery",
        "tickets",
        "environments",
        "jobs",
        "build-pipelines",
        "multi-review",
        "graphs",
        "mail",
        "schedules",
        "accounts",
        "github",
      ];
}

/**
 * The same for Orkestrator's own conversations, which never get a project's
 * grants: each reads home folders, and only the main also gets the visible
 * project directory and scoped delegation.
 */
export function orkestratorRoleCapabilities(role: "main" | "side"): string[] {
  return role === "side" ? ["home"] : ["home", "home-projects", "home-delegation"];
}

/** The capabilities behind a kind, or null for an agent that has no Control MCP credential. */
export function agentKindCapabilities(kind: AgentKind): string[] | null {
  switch (kind) {
    case "orkestrator":
      return orkestratorRoleCapabilities("main");
    case "orkestrator-side":
      return orkestratorRoleCapabilities("side");
    case "project-coordinator":
      return coordinatorRoleCapabilities("main");
    case "project-side":
      return coordinatorRoleCapabilities("side");
    default:
      return null;
  }
}

/** One thing some kind of agent can do. The label completes "can …". */
export interface AgentAbility {
  id: string;
  label: string;
  /** A shorter label for the per-turn summary; absent when the summary leaves it out. */
  brief?: string;
  /** When it applies, and what limits it. */
  note?: string;
  /** The Control MCP capability that grants it. */
  capability?: string;
  /** The one Control MCP tool it stands for, when it is narrower than its capability. */
  tool?: string;
  /** The Agent Tools it stands for in an environment. */
  agentTools?: readonly string[];
  /**
   * Whether agents that work in an environment have it. `some-steps`: an
   * environment's agent always, a pipeline step's agent only when its step
   * runs with the general tools; a review step reads and reports.
   */
  environment?: "all" | "some-steps";
}

export const USER_TURN_RULE =
  "Works only while a turn the user started is running, never while handling a project's report or other mail.";

/**
 * Every ability, in the order it is told. A capability with no entry, or an
 * Agent Tool no entry names, fails the conformance test.
 */
export const AGENT_ABILITIES: readonly AgentAbility[] = [
  {
    id: "home-folders",
    label: "read home folders on connected machines",
    capability: "home",
  },
  {
    id: "all-projects",
    label: "read every visible project's status and everything waiting on the user",
    brief: "read every visible project's status and what waits on the user",
    capability: "home-projects",
  },
  {
    id: "delegate",
    label: "hand work to a project's main coordinator",
    brief: "hand work to a project's main coordinator",
    capability: "home-delegation",
    tool: "delegate_project_work",
    note: USER_TURN_RULE,
  },
  {
    id: "ask-status",
    label: "ask projects' main coordinators for a status",
    brief: "ask it for a status",
    capability: "home-delegation",
    tool: "ask_project_status",
    note: USER_TURN_RULE,
  },
  {
    id: "answer-question",
    label: "pass the user's answer to a question about delegated work",
    brief: "pass on the user's answer to its question",
    capability: "home-delegation",
    tool: "answer_project_question",
    note: USER_TURN_RULE,
  },
  {
    id: "read-project",
    label: "read its project's environments, workers and workflows in Orkestrator",
    capability: "discovery",
  },
  {
    id: "read-notes",
    label: "read its project's notes",
    note: "The user writes them. Project coordinators and agents in environments also get them at the start of a conversation.",
    capability: "discovery",
    tool: "get_project_notes",
    agentTools: ["get_project_notes"],
    environment: "some-steps",
  },
  {
    id: "save-notes",
    label: "change its project's notes when the user asks",
    note: USER_TURN_RULE,
    capability: "tickets",
    tool: "save_project_notes",
  },
  {
    id: "environments",
    label: "create, start and stop environments, and read the agents in them",
    brief: "create environments",
    capability: "environments",
  },
  {
    id: "jobs",
    label: "start agents and prompts in an environment, and stop their turns",
    brief: "start agents in them",
    note: "Only environments it created, unless the project's settings allow others.",
    capability: "jobs",
  },
  {
    id: "accept-plan",
    label: "accept a plan or send it back",
    brief: "accept a plan",
    note: "Only for work it started, never a plan the user asked for, and only on a machine whose acceptsPlans is true. It can only propose an answer to an agent's question; the user approves it.",
    capability: "environments",
    tool: "answer_worker_question",
  },
  {
    id: "tickets",
    label: "create and change its project's tickets",
    brief: "manage tickets",
    capability: "tickets",
    agentTools: [
      "list_tickets",
      "get_ticket",
      "create_ticket",
      "update_ticket",
      "add_ticket_comment",
      "list_ticket_labels",
      "create_ticket_label",
      "set_ticket_label",
    ],
    environment: "some-steps",
  },
  {
    id: "build-pipelines",
    label: "start and control build pipelines",
    brief: "run build pipelines and reviews",
    capability: "build-pipelines",
  },
  {
    id: "multi-review",
    label: "start and control Multi Reviews",
    capability: "multi-review",
  },
  {
    id: "graphs",
    label: "run saved graph templates",
    capability: "graphs",
  },
  {
    id: "github",
    label: "act on its project's GitHub repository with Orkestrator's own tools",
    note: "It merges a pull request only as the project's Authorized merge setting allows.",
    capability: "github",
  },
  {
    id: "accounts",
    label: "list agent accounts and switch them as the user allowed",
    capability: "accounts",
  },
  {
    id: "schedules",
    label: "run most of its actions later or on events",
    note: "Needs Automations on in Settings.",
    capability: "schedules",
    agentTools: ["create_schedule", "list_schedules", "cancel_schedule"],
    environment: "some-steps",
  },
  {
    id: "mail",
    label: "exchange agent mail, as the messages list says",
    capability: "mail",
    agentTools: [
      "list_mailboxes",
      "send_message",
      "check_inbox",
      "read_message",
      "ack_message",
      "reply_message",
      "get_message_status",
    ],
    environment: "all",
  },
  {
    id: "edit-files",
    label: "change files and run builds and tests",
    note: "Only in its own environment.",
    environment: "some-steps",
  },
  {
    id: "ask-agents",
    label: "ask short-lived, read-only helper agents",
    note: "This starts no worker.",
    capability: "discovery",
    tool: "ask_agents",
    agentTools: ["ask_agents"],
    environment: "some-steps",
  },
  {
    id: "remote-shell",
    label: "run commands on another connected machine",
    note: "Only as the user's remote access policy allows.",
    agentTools: ["remote_shell"],
    environment: "some-steps",
  },
  {
    id: "request-secret",
    label: "ask the user for the use of a secret, and use it once granted",
    agentTools: [
      "request_credential",
      "get_credential_request",
      "list_credential_grants",
      "run_with_credential",
      "http_request_with_credential",
      "get_credential_operation",
      "cancel_credential_operation",
    ],
    environment: "some-steps",
  },
];

/**
 * An environment agent's tools that only read its own surroundings or write to
 * its own conversation, so nobody asks another agent for them.
 */
export const OWN_CONVERSATION_AGENT_TOOLS: readonly string[] = [
  "get_machine",
  "report_goal",
  // A draft: only the user starts the pipeline.
  "convert_to_pipeline",
  "get_annotation_request",
  "get_annotation_evidence",
  "report_annotation_result",
  "create_artifact",
  "update_artifact",
  "preview_artifact",
  "publish_artifact",
  "get_artifact",
  "get_artifact_operation",
  "cancel_artifact_operation",
  "present_interaction",
  "update_interaction",
  "read_interaction_result",
  "list_interactions",
];

/**
 * What no kind of agent can do, with the backend commands that would do it.
 * Every command is refused to every coordinator credential.
 */
export const USER_ONLY: ReadonlyArray<{
  label: string;
  brief?: string;
  commands: readonly string[];
}> = [
  {
    label: "approve a command, file, tool or access request an agent is waiting on",
    brief: "approve a command, file or tool request",
    commands: ["resolve_native_agent_interaction", "resolve_node_action_request"],
  },
  {
    label: "approve a coordinator's proposed answer to an agent's question",
    commands: ["answer_project_worker_question", "answer_controller_worker_question"],
  },
  {
    label: "let an agent use a secret",
    commands: CREDENTIAL_HUMAN_ONLY_COMMANDS,
  },
  {
    label: "approve an environment's setup commands",
    commands: [
      "approve_environment_setup",
      "approve_project_setup_commands",
      "approve_setup_commands_on_nodes",
    ],
  },
  {
    label: "change Settings or a project's settings",
    brief: "change Settings",
    commands: [
      "update_global_config",
      "patch_global_config",
      "update_repository_config",
      "patch_repository_settings",
    ],
  },
  {
    label: "delete an environment (a project's main coordinator can only ask)",
    brief: "delete environments",
    commands: ["delete_environment"],
  },
  {
    label: "remove a project",
    brief: "remove projects",
    commands: ["remove_project", "start_project_removal"],
  },
  {
    label: "approve a coordinator's message to the project's own checkout",
    commands: ["send_approved_project_home_message"],
  },
  {
    label: "set which machines agents may reach",
    commands: ["manage_remote_access"],
  },
];

export function agentKindHas(kind: AgentKind, ability: AgentAbility): boolean {
  const capabilities = agentKindCapabilities(kind);
  if (capabilities)
    return ability.capability !== undefined && capabilities.includes(ability.capability);
  return ability.environment !== undefined;
}

/** Whether both ends belong to one project. Orkestrator belongs to none. */
export type MessageScope = "same-project" | "other-project";

export interface AgentMessageRule {
  to: readonly AgentKind[];
  scope: MessageScope | "any";
  can: "yes" | "sometimes";
  /** Whether the message starts a turn in the recipient ({@link AGENT_WAKE_RULE}). */
  startsTurn: "unless-off" | "sometimes" | "no";
  how: string;
}

/**
 * What `unless-off` means. The mail store lets a tab's own setting win over
 * every route (`agentMailRouteWakes`), and no rule about kinds can know it.
 */
export const AGENT_WAKE_RULE =
  "unless-off: yes, unless delivery is off for the recipient's own tab, which is not shown here. Then it waits in the inbox.";

const ENVIRONMENT_AGENTS = ["environment-agent", "pipeline-agent"] as const;

const ENVIRONMENT_AGENT_MESSAGES: readonly AgentMessageRule[] = [
  {
    to: ["project-coordinator"],
    scope: "same-project",
    can: "yes",
    startsTurn: "unless-off",
    how: "Mail it sends while the coordinator waits on it arrives together when its turn ends. On a machine another controls, it can also reach the project's coordinator there.",
  },
  {
    to: ENVIRONMENT_AGENTS,
    scope: "same-project",
    can: "yes",
    startsTurn: "sometimes",
    how: "Only on the same machine. Starts a turn only when the recipient's tab is set to be woken, or with Wake peers on, its tab not off and neither environment created by a coordinator.",
  },
  {
    to: ["project-coordinator", ...ENVIRONMENT_AGENTS],
    scope: "other-project",
    can: "sometimes",
    startsTurn: "no",
    how: "Only while cross-project messaging is on in that machine's Settings, and only on the same machine.",
  },
];

/** Every way one kind may message another. What is not listed is refused. */
export const AGENT_MESSAGE_RULES: Readonly<Record<AgentKind, readonly AgentMessageRule[]>> = {
  orkestrator: [
    {
      to: ["project-coordinator"],
      scope: "any",
      can: "yes",
      startsTurn: "unless-off",
      how: `delegate_project_work, ask_project_status or answer_project_question. ${USER_TURN_RULE} Opens the coordinator if it is closed.`,
    },
  ],
  "orkestrator-side": [],
  "project-coordinator": [
    {
      to: ["orkestrator"],
      scope: "any",
      can: "sometimes",
      startsTurn: "unless-off",
      how: "Only to report on work Orkestrator delegated to it. Its reply to a status question arrives in one combined update.",
    },
    {
      to: ["project-side"],
      scope: "same-project",
      can: "yes",
      startsTurn: "unless-off",
      how: "Agent mail.",
    },
    {
      to: ENVIRONMENT_AGENTS,
      scope: "same-project",
      can: "sometimes",
      startsTurn: "unless-off",
      how: "Only environments it created, unless the project's settings allow others. A pipeline step's agent only until it ends. The project's own checkout needs a reason and the user's approval.",
    },
    {
      to: ["project-coordinator"],
      scope: "same-project",
      can: "sometimes",
      startsTurn: "unless-off",
      how: "Only one project's copies on this machine and on a machine it controls, in either direction. Not between two controlled machines.",
    },
  ],
  "project-side": [
    {
      to: ["project-coordinator"],
      scope: "same-project",
      can: "yes",
      startsTurn: "unless-off",
      how: "Agent mail.",
    },
  ],
  "environment-agent": ENVIRONMENT_AGENT_MESSAGES,
  "pipeline-agent": ENVIRONMENT_AGENT_MESSAGES,
};

/** What to do instead when a kind cannot send the message. */
export const AGENT_MESSAGE_INSTEAD: Readonly<Record<AgentKind, string>> = {
  orkestrator: "Pass the work to that project's main coordinator with delegate_project_work.",
  "orkestrator-side":
    "The user asks Orkestrator's main conversation, or that project's coordinator.",
  "project-coordinator":
    "It asks the user. In work Orkestrator delegated, it reports a question, and the user has Orkestrator pass on the answer or new work.",
  "project-side": "It asks its main coordinator or the user.",
  "environment-agent": "It asks its project's main coordinator or the user.",
  "pipeline-agent": "It asks its project's main coordinator or the user.",
};

/** The rule for one pair, or null when that message is refused. */
export function agentMessageRule(
  from: AgentKind,
  to: AgentKind,
  scope: MessageScope,
): AgentMessageRule | null {
  return (
    AGENT_MESSAGE_RULES[from].find(
      (rule) => rule.to.includes(to) && (rule.scope === "any" || rule.scope === scope),
    ) ?? null
  );
}

function told(kind: AgentKind, { label, note, environment }: AgentAbility): string {
  const some = kind === "pipeline-agent" && environment === "some-steps";
  return [label, note, some ? "Only some steps; a review step only reads." : ""]
    .filter(Boolean)
    .join(". ")
    .replaceAll("..", ".");
}

/** Everything about one kind, for the tool and the documentation. */
export function describeAgentKind(kind: AgentKind) {
  const missing = AGENT_ABILITIES.filter((ability) => !agentKindHas(kind, ability));
  const cannot: Array<{ what: string[]; who: string[] }> = [];
  for (const ability of missing) {
    const who = AGENT_KINDS.filter((other) => agentKindHas(other, ability)).map(
      (other) => AGENT_KIND_NAMES[other],
    );
    const same = cannot.find((entry) => entry.who.join() === who.join());
    if (same) same.what.push(ability.label);
    else cannot.push({ what: [ability.label], who });
  }
  const refused = (scope: MessageScope) =>
    AGENT_KINDS.filter(
      // There is one Orkestrator, so it has no other of its kind to write to.
      (to) => !(kind === "orkestrator" && to === kind) && !agentMessageRule(kind, to, scope),
    );
  const nowhere = refused("same-project").filter((to) => refused("other-project").includes(to));
  const otherProjects = refused("other-project").filter((to) => !nowhere.includes(to));
  return {
    kind,
    name: AGENT_KIND_NAMES[kind],
    can: AGENT_ABILITIES.filter((ability) => agentKindHas(kind, ability)).map((ability) =>
      told(kind, ability),
    ),
    cannot,
    canMessage: AGENT_MESSAGE_RULES[kind].map((rule) => ({
      to: rule.to,
      ...(rule.scope === "any" ? {} : { scope: rule.scope }),
      can: rule.can,
      startsTurn: rule.startsTurn,
      how: rule.how,
    })),
    cannotMessage: {
      to: nowhere,
      ...(otherProjects.length > 0 ? { inAnotherProject: otherProjects } : {}),
      instead: AGENT_MESSAGE_INSTEAD[kind],
    },
  };
}

const sentence = (items: readonly string[]) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** Short labels of what `kind` can do and none of `except` can. */
function briefs(kind: AgentKind, except: readonly AgentKind[] = []): string[] {
  return AGENT_ABILITIES.flatMap((ability) =>
    ability.brief &&
    agentKindHas(kind, ability) &&
    !except.some((other) => agentKindHas(other, ability))
      ? [ability.brief]
      : [],
  );
}

const userOnlyBriefs = () => sentence(USER_ONLY.flatMap(({ brief }) => brief ?? []));

/** What each kind may do, for every turn of Orkestrator's main conversation. */
export function orkestratorAccessSummary(): string {
  const own = AGENT_ABILITIES.filter((ability) => agentKindHas("orkestrator", ability));
  const free = own.filter((a) => a.note !== USER_TURN_RULE).flatMap((a) => a.brief ?? []);
  const userTurn = own.filter((a) => a.note === USER_TURN_RULE).flatMap((a) => a.brief ?? []);
  return [
    "Who can do what (the app enforces this):",
    `- You can ${sentence(free)}. Only while a turn the user started is running, never while handling a project's report, you can ${sentence(userTurn)}. You cannot create environments, tickets or pipelines, answer agents' plans or message anyone else. When the user wants something done that needs one, offer to pass it to that project's main coordinator, which can. Never offer to create an environment yourself.`,
    `- A project's main coordinator can ${sentence(briefs("project-coordinator", ["orkestrator"]))}, and message its own project's agents. It accepts plans only for work it started and only on a machine that supports it. It cannot message another project's coordinator on any machine, so never suggest it: offer to pass the work on yourself.`,
    "- A side agent starts no work and messages only its main coordinator. An agent in an environment or pipeline works there and messages agents of its own project.",
    `- Only the user can ${userOnlyBriefs()}.`,
    "Before answering who can do or message what beyond this, or on a particular machine, call get_agent_access. It contacts nobody. Say unknown where it does.",
  ].join("\n");
}

/** The same for a side conversation beside Orkestrator, which has no tool for the detail. */
export function orkestratorSideAccessSummary(): string {
  const main = briefs("orkestrator").slice(0, 3);
  return (
    "You cannot message any agent, see projects or their status, or create environments, tickets or pipelines, and no agent can message you. Tell the user who can: " +
    `Orkestrator's main conversation can ${sentence(main)}; a project's main coordinator can ${sentence(briefs("project-coordinator", ["orkestrator"]))}. ` +
    `Two projects' coordinators cannot message each other. Only the user can ${userOnlyBriefs()}.`
  );
}
