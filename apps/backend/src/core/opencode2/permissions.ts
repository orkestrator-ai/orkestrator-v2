/**
 * Session permission rules for OpenCode 2.x sessions
 * (to-do 0008, retired (`git show 17d28238c:docs/todo/agent-engines/0008-opencode-v2.md`), phase 5; task 4: the read-only
 * per-prompt tools mask moves to session permissions).
 *
 * 2.x has no per-prompt tool mask. What a session may do is its agent's rules
 * followed by the session's own `permissions` (`PATCH /api/session/:id`), and
 * the last rule that matches wins. A tool whose action is denied for every
 * resource is also left out of the model's tool list, so a denied tool is
 * neither offered nor runnable (verified on 2.2.6).
 *
 * Every rule set is built from the same 1.x rule builders (execution policy,
 * reviewer shell, workflow-result grants) and translated, so the two lines
 * cannot drift on what a policy means. 2.x renamed three permission ids:
 * `bash` is `shell`, `task` is `subagent`, and `write`/`patch`/`apply_patch`
 * are all `edit`.
 *
 * Orkestrator's MCP servers are location-scoped on 2.x: every session of the
 * environment's server sees every registered server. Each session's rules
 * therefore deny every Orkestrator server except its own tab's
 * (`orkestrator_tab_<id>`), design (`orkestrator_design_<id>`) and artifact
 * (`orkestrator_artifacts_<id>`) servers, and its own workflow-result server
 * (`orkestrator_wr_<id>`) except during a turn that owns a result tool.
 *
 * These rules do not separate a session from its sub-agents: a child session
 * inherits its parent's session rules, allows included (live on 2.2.6 to
 * 2.6.6). The result server therefore checks which session calls it
 * (`workflows/result-session.ts`).
 */
import { isLinearFileWriteResultTool } from "../linear/index.js";
import { LINEAR_FILE_TOOL_NAME } from "@orkestrator/protocol/linear-files";
import { createHash } from "node:crypto";
import { WORKFLOW_RESULT_MCP_SERVER_NAME } from "@orkestrator/protocol/workflow-results";
import {
  nativeAgentRestrictsUserMcp,
  type NativeAgentExecutionPolicy,
} from "@orkestrator/protocol/native-agent";
import { SUBORK_TOOL_NAME } from "@orkestrator/protocol/suborks";
import {
  effectiveOpenCodePolicy,
  openCodePermissionRules,
  openCodeReviewPermissionRules,
  openCodeWorkflowResultPermissionRules,
  openCodeUserMcpRules,
  type OpenCodeWorkflowResultTurn,
} from "./policy-rules.js";
import type { OpenCode2PermissionRule } from "./types.js";

/** Prefix of every per-tab Orkestrator MCP server on a 2.x server. */
export const OPENCODE2_TAB_MCP_PREFIX = "orkestrator_tab_";
/** Prefix of every per-session design server (`/design-mcp`, the tab's credential). */
export const OPENCODE2_DESIGN_MCP_PREFIX = "orkestrator_design_";
/** Prefix of every per-session artifact-only server (`/artifact-mcp`, the turn's grant). */
export const OPENCODE2_ARTIFACTS_MCP_PREFIX = "orkestrator_artifacts_";
/** Prefix of the writable workflow's attempt-scoped Linear file connection. */
export const OPENCODE2_LINEAR_FILES_MCP_PREFIX = "orkestrator_linear_files_";
/**
 * Prefix of every per-session workflow-result server (`/mcp`, one attempt's
 * credential). Short because OpenCode prefixes each tool with the server's
 * name and some model providers take at most 64 characters. A graph output's
 * tools use a short form of a long port name to stay within it
 * (`GRAPH_OUTPUT_SHORT_PORT_MAX_CHARS`), which counts on this prefix's length.
 */
export const OPENCODE2_RESULT_MCP_PREFIX = "orkestrator_wr_";
/** The per-session Orkestrator server kinds, each confined to its own session. */
export const OPENCODE2_SESSION_MCP_PREFIXES = [
  OPENCODE2_TAB_MCP_PREFIX,
  OPENCODE2_DESIGN_MCP_PREFIX,
  OPENCODE2_ARTIFACTS_MCP_PREFIX,
  OPENCODE2_LINEAR_FILES_MCP_PREFIX,
  OPENCODE2_RESULT_MCP_PREFIX,
] as const;
export type OpenCode2SessionMcpPrefix = (typeof OPENCODE2_SESSION_MCP_PREFIXES)[number];
/** Most rules a session is given; a ruleset past it is refused rather than truncated. */
export const MAX_OPENCODE2_SESSION_RULES = 512;

type LegacyRule = { permission: string; pattern: string; action: "allow" | "deny" | "ask" };

/** 1.x permission ids that 2.x renamed. */
const RENAMED: Readonly<Record<string, string>> = Object.freeze({
  bash: "shell",
  task: "subagent",
  write: "edit",
  patch: "edit",
  apply_patch: "edit",
});

/** One 1.x rule list in 2.x terms, dropping the duplicates the renames create. */
export function toOpenCode2Rules(rules: readonly LegacyRule[]): OpenCode2PermissionRule[] {
  const result: OpenCode2PermissionRule[] = [];
  for (const rule of rules) {
    const next: OpenCode2PermissionRule = {
      action: RENAMED[rule.permission] ?? rule.permission,
      resource: rule.pattern,
      effect: rule.action,
    };
    const previous = result.at(-1);
    if (
      previous &&
      previous.action === next.action &&
      previous.resource === next.resource &&
      previous.effect === next.effect
    ) {
      continue;
    }
    result.push(next);
  }
  return result;
}

/**
 * The mutation boundary of a read-only turn: every tool that writes a file,
 * runs a command, starts a sub-agent, reaches the network, generates media, or acts on
 * OpenCode itself (the `opencode_*` worktree, artifact and session tools).
 * 2.4.0 renamed `experimental_image_generate` to `generate_image` and added
 * `generate_video` (on whenever a connected provider has a video model); it
 * maps the old name only in configuration files, not in a session's rules.
 */
export const OPENCODE2_READ_ONLY_RULES: readonly OpenCode2PermissionRule[] = Object.freeze(
  [
    "edit",
    "shell",
    "subagent",
    "todowrite",
    "webfetch",
    "websearch",
    "generate_image",
    "generate_video",
    "opencode_*",
  ].map((action) => ({ action, resource: "*", effect: "deny" as const })),
);

/** The tool-name namespace 2.x gives a server (`[^A-Za-z0-9_-]` becomes `_`). */
export function openCode2McpNamespace(server: string): string {
  return server.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** One session's server of one kind: stable for the session, never shared. */
export function openCode2SessionMcpServer(
  prefix: OpenCode2SessionMcpPrefix,
  sessionId: string,
): string {
  return `${prefix}${createHash("sha256").update(sessionId).digest("hex").slice(0, 12)}`;
}

/** The MCP server name of one session's tab connection: stable for the session, never shared. */
export function openCode2TabMcpServer(sessionId: string): string {
  return openCode2SessionMcpServer(OPENCODE2_TAB_MCP_PREFIX, sessionId);
}

/** Whether a server name is one Orkestrator registers itself (never a user's). */
export function isOrkestratorOpenCode2McpServer(name: string): boolean {
  return name === WORKFLOW_RESULT_MCP_SERVER_NAME || name.startsWith("orkestrator");
}

/**
 * Every session's per-session Orkestrator servers (tab, design, artifacts,
 * results) denied: what a session is created with. The last rule covers the
 * environment-wide result server that earlier releases registered, which an
 * OpenCode server that outlived an upgrade may still hold.
 */
function openCode2IsolationDenies(): OpenCode2PermissionRule[] {
  return [
    ...OPENCODE2_SESSION_MCP_PREFIXES.map((prefix) => ({
      action: `${prefix}*`,
      resource: "*",
      effect: "deny" as const,
    })),
    {
      action: `${openCode2McpNamespace(WORKFLOW_RESULT_MCP_SERVER_NAME)}_*`,
      resource: "*",
      effect: "deny",
    },
  ];
}

/**
 * Last in every session's steady rules: no other session's Orkestrator tools
 * and no workflow-result tools, then this session's own servers back (its tab
 * server last).
 */
export function openCode2IsolationRules(sessionId: string): OpenCode2PermissionRule[] {
  return [
    ...openCode2IsolationDenies(),
    ...(
      [
        OPENCODE2_DESIGN_MCP_PREFIX,
        OPENCODE2_ARTIFACTS_MCP_PREFIX,
        OPENCODE2_TAB_MCP_PREFIX,
      ] as const
    ).map((prefix) => ({
      action: `${openCode2SessionMcpServer(prefix, sessionId)}_*`,
      resource: "*",
      effect: "allow" as const,
    })),
  ];
}

/**
 * The base rules of a session created with a backend execution policy.
 * `configuredMcpServers` (the location's user servers) adds per-server denies
 * for a policy that selects its user MCP servers (`policy-rules.ts`); OpenCode
 * names a server's tools `<server>_<tool>`.
 */
export function openCode2PolicyRules(
  policy: NativeAgentExecutionPolicy | undefined,
  configuredMcpServers?: readonly string[],
): OpenCode2PermissionRule[] {
  if (!policy) return [];
  return toOpenCode2Rules(
    openCodePermissionRules(
      effectiveOpenCodePolicy(policy),
      configuredMcpServers ? { configuredMcpServers } : {},
    ),
  );
}

/** A reviewer's constrained shell for one read-only turn, in place of the base rules. */
export function openCode2ReviewRules(
  policy: NativeAgentExecutionPolicy,
): OpenCode2PermissionRule[] {
  const rules = toOpenCode2Rules(openCodeReviewPermissionRules(effectiveOpenCodePolicy(policy)));
  // `bash` and `shell` are one action on 2.x, so the shell's patterns come
  // twice. The last match wins: an earlier copy of a rule never decides.
  const last = new Map(rules.map((rule, index) => [JSON.stringify(rule), index]));
  return rules.filter((rule, index) => last.get(JSON.stringify(rule)) === index);
}

/**
 * The grants of a turn that submits a result: its own tools on its session's
 * own result server, and `ask_agents` denied on the tab server (1.x denies it
 * on its environment-wide server). 1.x's rule for a subork's result turn
 * denies `orkestrator_*`, which on 2.x also covers the tab server.
 */
export function openCode2WorkflowTurnRules(
  sessionId: string,
  turn: OpenCodeWorkflowResultTurn,
): OpenCode2PermissionRule[] {
  const server = openCode2SessionMcpServer(OPENCODE2_RESULT_MCP_PREFIX, sessionId);
  return [
    ...toOpenCode2Rules(openCodeWorkflowResultPermissionRules(server, turn)),
    { action: `${OPENCODE2_TAB_MCP_PREFIX}*_${SUBORK_TOOL_NAME}`, resource: "*", effect: "deny" },
  ];
}

export interface OpenCode2TurnRuleInput extends Omit<
  OpenCodeWorkflowResultTurn,
  "workflowResultKey"
> {
  readOnly?: boolean;
  /** Set only when the session's durable reviewer marker allows it. */
  reviewPolicy?: NativeAgentExecutionPolicy;
  configuredMcpServers?: readonly string[];
}

/**
 * What a session is created with, before its id is known: the base, then
 * every Orkestrator server denied. Its first turn adds its own tab server.
 */
export function openCode2CreateRules(
  base: readonly OpenCode2PermissionRule[],
): OpenCode2PermissionRule[] {
  return bounded([...base, ...openCode2IsolationDenies()]);
}

/** What a session runs with between turns. */
export function openCode2SteadyRules(
  base: readonly OpenCode2PermissionRule[],
  sessionId: string,
): OpenCode2PermissionRule[] {
  return bounded([...base, ...openCode2IsolationRules(sessionId)]);
}

/**
 * What a session runs one turn with. A reviewer's rules replace the base
 * (they start from the same policy); a plain read-only turn appends the
 * mutation denies to it. Isolation follows both, so neither can re-open
 * another tab's server, and the turn's own result grants come last.
 */
export function openCode2TurnRules(
  base: readonly OpenCode2PermissionRule[],
  sessionId: string,
  turn: OpenCode2TurnRuleInput,
): OpenCode2PermissionRule[] {
  if (
    turn.readOnly &&
    turn.reviewPolicy &&
    nativeAgentRestrictsUserMcp(turn.reviewPolicy) &&
    !turn.configuredMcpServers
  ) {
    throw new Error("Reviewer MCP selection requires a current server inventory");
  }
  const review = turn.readOnly && turn.reviewPolicy ? openCode2ReviewRules(turn.reviewPolicy) : [];
  return bounded([
    ...(review.length > 0 ? review : base),
    ...(review.length > 0 && turn.reviewPolicy
      ? toOpenCode2Rules(openCodeUserMcpRules(turn.reviewPolicy, turn.configuredMcpServers ?? []))
      : []),
    ...(turn.readOnly && review.length === 0 ? OPENCODE2_READ_ONLY_RULES : []),
    ...openCode2IsolationRules(sessionId),
    ...(turn.workflowResultTool ? openCode2WorkflowTurnRules(sessionId, turn) : []),
    ...(!turn.readOnly && isLinearFileWriteResultTool(turn.workflowResultTool)
      ? [
          {
            action: `${openCode2SessionMcpServer(OPENCODE2_LINEAR_FILES_MCP_PREFIX, sessionId)}_${LINEAR_FILE_TOOL_NAME}`,
            resource: "*",
            effect: "allow" as const,
          },
        ]
      : []),
    ...(turn.readOnly
      ? [
          LINEAR_FILE_TOOL_NAME,
          "request_credential",
          "get_credential_request",
          "list_credential_grants",
          "run_with_credential",
          "http_request_with_credential",
          "get_credential_operation",
          "cancel_credential_operation",
        ].map((name) => ({ action: `*_${name}`, resource: "*", effect: "deny" as const }))
      : []),
  ]);
}

/** Whether a turn changes anything over the steady rules. */
export function openCode2TurnNeedsGrant(turn: OpenCode2TurnRuleInput): boolean {
  return turn.readOnly === true || turn.workflowResultTool !== undefined;
}

/** Valid stored rules, or undefined when anything in them is malformed. */
export function readOpenCode2Rules(value: unknown): OpenCode2PermissionRule[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_OPENCODE2_SESSION_RULES) return undefined;
  const rules: OpenCode2PermissionRule[] = [];
  for (const rule of value) {
    if (
      !rule ||
      typeof rule !== "object" ||
      typeof (rule as OpenCode2PermissionRule).action !== "string" ||
      typeof (rule as OpenCode2PermissionRule).resource !== "string" ||
      !["allow", "deny", "ask"].includes((rule as OpenCode2PermissionRule).effect)
    ) {
      return undefined;
    }
    const { action, resource, effect } = rule as OpenCode2PermissionRule;
    rules.push({ action, resource, effect });
  }
  return rules;
}

export function sameOpenCode2Rules(
  left: readonly OpenCode2PermissionRule[] | undefined,
  right: readonly OpenCode2PermissionRule[],
): boolean {
  if (!left || left.length !== right.length) return false;
  return left.every(
    (rule, index) =>
      rule.action === right[index]!.action &&
      rule.resource === right[index]!.resource &&
      rule.effect === right[index]!.effect,
  );
}

function bounded(rules: OpenCode2PermissionRule[]): OpenCode2PermissionRule[] {
  if (rules.length > MAX_OPENCODE2_SESSION_RULES) {
    throw new Error(
      `An OpenCode 2 session cannot hold more than ${MAX_OPENCODE2_SESSION_RULES} rules`,
    );
  }
  return rules;
}
