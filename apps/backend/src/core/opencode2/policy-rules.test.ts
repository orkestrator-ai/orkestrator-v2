/**
 * The rule builders behind every OpenCode session's permissions, in OpenCode's
 * `{ permission, pattern, action }` shape (`permissions.ts` translates them).
 */
import { describe, expect, test } from "bun:test";
import { AGENT_MAIL_TOOL_NAMES } from "@orkestrator/protocol/agent-mail";
import { KEY_INFORMATION_TOOL_NAMES } from "@orkestrator/protocol/build-pipeline-key-information";
import { PIPELINE_LONG_CHECK_TOOL_NAMES } from "@orkestrator/protocol/build-pipeline-long-checks";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/execution-policy.js";
import {
  openCodePermissionRules,
  openCodeReviewPermissionRules,
  openCodeRulesBlockNetwork,
  openCodeUserMcpRules,
  openCodeWorkflowResultPermissionRules,
  openCodeWorkflowResultTurnProblem,
} from "./policy-rules.js";

type Rule = { permission: string; pattern: string; action: string };

// OpenCode's documented evaluation: simple globs, the last matching rule wins.
function actionFor(rules: readonly Rule[], permission: string, pattern = "*") {
  const glob = (candidate: string, value: string) =>
    new RegExp(
      `^${candidate
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replaceAll("*", ".*")
        .replaceAll("?", ".")}$`,
      "s",
    ).test(value);
  return rules.findLast((rule) => glob(rule.permission, permission) && glob(rule.pattern, pattern))
    ?.action;
}

const builder: NativeAgentExecutionPolicy = {
  id: "pipeline",
  sandbox: "none",
  approvals: "auto-approve",
  projectResources: true,
  networkAccess: "full",
  capabilityPolicy: {
    deny: ["git.commit", "git.push", "github.write", "subagents", "mcp:docs.search"],
  },
};

describe("OpenCode translation of graph capabilities", () => {
  test("git and GitHub denials refuse those commands and leave the rest of the shell", () => {
    const rules = openCodePermissionRules(builder);
    for (const permission of ["bash", "shell"]) {
      expect(actionFor(rules, permission, "git push")).toBe("deny");
      expect(actionFor(rules, permission, "git push origin HEAD")).toBe("deny");
      expect(actionFor(rules, permission, "git commit -m x")).toBe("deny");
      expect(actionFor(rules, permission, "gh pr create")).toBe("deny");
      expect(actionFor(rules, permission, "git status")).toBe("allow");
      expect(actionFor(rules, permission, "bun test")).toBe("allow");
    }
  });

  test("sub-agents and a named MCP server are denied by tool name", () => {
    const rules = openCodePermissionRules(builder);
    expect(actionFor(rules, "task")).toBe("deny");
    // OpenCode prefixes a server's tools with its sanitised name.
    expect(actionFor(rules, "docs_search_lookup")).toBe("deny");
    expect(actionFor(rules, "docs.search_lookup")).toBe("deny");
    expect(actionFor(rules, "context7_lookup")).toBe("allow");
  });

  test("the wire form's extended denials translate the same way", () => {
    const rules = openCodePermissionRules({
      ...builder,
      capabilityPolicy: { deny: [], extendedDeny: ["git.push", "subagents"] },
    });
    expect(actionFor(rules, "bash", "git push")).toBe("deny");
    expect(actionFor(rules, "task")).toBe("deny");
    expect(actionFor(rules, "bash", "git commit")).toBe("allow");
  });

  test("a command-pattern deny never counts as the toolset blocking the network", () => {
    const rules = openCodePermissionRules({
      ...builder,
      capabilityPolicy: { deny: ["network", "git.push"] },
    });
    // `webfetch` is denied, but every other command still runs.
    expect(actionFor(rules, "webfetch")).toBe("deny");
    expect(openCodeRulesBlockNetwork(rules)).toBe(false);
  });

  test("a reviewer's allowed reading commands do not reopen a push", () => {
    const rules = openCodeReviewPermissionRules({
      ...builder,
      capabilityPolicy: { deny: ["file.write", "file.patch", "shell.mutate", "git.push"] },
    });
    expect(actionFor(rules, "bash", "git log --oneline")).toBe("allow");
    expect(actionFor(rules, "bash", "git push")).toBe("deny");
  });

  test("a reviewer's command that only mentions a refused option is read", () => {
    const rules = openCodeReviewPermissionRules(builder);
    for (const command of [
      "git log --pretty=oneline",
      "git show HEAD:docs/soft-delete.md",
      "git show HEAD:src/pre-execute.ts",
      "git grep -o needle",
      "rg 'a|b;c&d' src",
      "find . -name a -o -name b",
      "git log -p --output-indicator-new=+ -3",
      "git cat-file --batch-check --follow-symlinks",
      "git cat-file -p HEAD:docs/pre--test.md",
    ]) {
      expect(actionFor(rules, "shell", command)).toBe("allow");
    }
  });

  test("a reviewer's echo cannot print the environment", () => {
    const rules = openCodeReviewPermissionRules(builder);
    expect(actionFor(rules, "shell", "echo ---")).toBe("allow");
    expect(actionFor(rules, "shell", "echo $GH_TOKEN")).toBe("deny");
  });
});

function userMcpPolicy(
  userMcpServers: string[] | undefined,
  options: {
    deny?: string[];
    approvals?: NativeAgentExecutionPolicy["approvals"];
    toolDeny?: string[];
  } = {},
): NativeAgentExecutionPolicy {
  return {
    id: "pipeline",
    sandbox: "none",
    approvals: options.approvals ?? "auto-approve",
    projectResources: true,
    networkAccess: "full",
    ...(options.toolDeny ? { toolPolicy: { deny: options.toolDeny } } : {}),
    capabilityPolicy: {
      deny: (options.deny ?? []) as never,
      ...(userMcpServers ? { userMcpServers } : {}),
    },
  };
}

const LISTED = [
  "docs",
  "docs_v2",
  "linear",
  "my.notes",
  "orkestrator",
  "orkestrator_workflow_result",
];

describe("openCodeUserMcpRules", () => {
  test("a granted server keeps its tools and an ungranted one loses them", () => {
    const rules = openCodePermissionRules(userMcpPolicy(["docs_v2"]), {
      configuredMcpServers: LISTED,
    });
    expect(actionFor(rules, "docs_v2_search")).toBe("allow");
    expect(actionFor(rules, "docs_search")).toBe("deny");
    expect(actionFor(rules, "linear_create_issue")).toBe("deny");
    expect(actionFor(rules, "my_notes_read")).toBe("deny");
    // Orkestrator's own servers and built-in tools are untouched.
    expect(actionFor(rules, "orkestrator_send_message")).toBe("allow");
    expect(actionFor(rules, "orkestrator_workflow_result_submit_review")).toBe("allow");
    expect(actionFor(rules, "read")).toBe("allow");
  });

  test("no grant takes every user server's tools; a denial wins over a grant", () => {
    for (const selecting of [
      userMcpPolicy([]),
      userMcpPolicy(["linear"], { deny: ["mcp:linear"] }),
    ]) {
      const rules = openCodePermissionRules(selecting, { configuredMcpServers: LISTED });
      for (const tool of ["docs_search", "docs_v2_search", "linear_create_issue"]) {
        expect(actionFor(rules, tool)).toBe("deny");
      }
    }
  });

  test("an asking policy keeps asking for granted tools; a denying one approves them", () => {
    const asking = openCodePermissionRules(userMcpPolicy(["linear"], { approvals: "ask" }), {
      configuredMcpServers: LISTED,
    });
    expect(actionFor(asking, "linear_create_issue")).toBe("ask");
    const denying = openCodePermissionRules(userMcpPolicy(["linear"], { approvals: "deny" }), {
      configuredMcpServers: LISTED,
    });
    expect(actionFor(denying, "linear_create_issue")).toBe("allow");
    expect(actionFor(denying, "bash")).toBe("deny");
  });

  test("a tool the user denied by name stays denied under a granted prefix", () => {
    const rules = openCodePermissionRules(
      userMcpPolicy(["linear"], { toolDeny: ["linear_delete"] }),
      {
        configuredMcpServers: LISTED,
      },
    );
    expect(actionFor(rules, "linear_delete")).toBe("deny");
    expect(actionFor(rules, "linear_create_issue")).toBe("allow");
  });

  test("a policy that narrows nothing adds no rule", () => {
    expect(openCodeUserMcpRules(userMcpPolicy(undefined), LISTED)).toEqual([]);
  });
});

const SERVER = "orkestrator_wr_0123456789ab";
/** Allowed on every result turn; the server lists them only where they can work. */
const STAGE_TOOLS: readonly string[] = [
  ...AGENT_MAIL_TOOL_NAMES,
  ...KEY_INFORMATION_TOOL_NAMES,
  ...PIPELINE_LONG_CHECK_TOOL_NAMES,
];
const keyA = "graph-activation-a";
const keyB = "graph-activation-b";
const slots = [
  { tool: "submit_brief", resultKey: keyA },
  { tool: "submit_risks", resultKey: keyB },
];

describe("OpenCode workflow-result turn permissions", () => {
  const allowed = (turn: Parameters<typeof openCodeWorkflowResultPermissionRules>[1]) =>
    openCodeWorkflowResultPermissionRules(SERVER, turn)
      .filter((rule) => rule.action === "allow")
      .map((rule) => rule.permission.slice(`${SERVER}_`.length))
      .filter((tool) => !STAGE_TOOLS.includes(tool));

  test("a turn gets its own result tools, mail and a stage's pipeline tools, on its session's server alone", () => {
    expect(allowed({ workflowResultTool: "submit_verification_result" })).toEqual([
      "submit_verification_result",
      "validate_workflow_result",
      "get_workflow_result_status",
    ]);
    expect(allowed({ workflowResultTool: "submit_review_report" })).toContain("report_finding");
    const rules = openCodeWorkflowResultPermissionRules(SERVER, {
      workflowResultTool: "submit_verification_result",
    });
    for (const tool of STAGE_TOOLS) expect(actionFor(rules, `${SERVER}_${tool}`)).toBe("allow");
    for (const rule of rules)
      if (rule.action === "allow") expect(rule.permission.startsWith(`${SERVER}_`)).toBe(true);
    expect(actionFor(rules, "orkestrator_ask_agents")).toBe("deny");
  });

  test("a graph step gets every output's own tools and only the extras it lists", () => {
    expect(
      allowed({
        workflowResultTool: "submit_brief",
        workflowResultSlots: slots,
        workflowResultExtraTools: ["read_artifact"],
      }),
    ).toEqual([
      "submit_brief",
      "validate_brief",
      "submit_risks",
      "validate_risks",
      "get_workflow_result_status",
      "read_artifact",
    ]);
  });

  test("a subork's turn closes every other Orkestrator server, and fields that do not parse open nothing", () => {
    const rules = openCodeWorkflowResultPermissionRules(SERVER, {
      workflowResultTool: "submit_subork_answer",
    });
    expect(actionFor(rules, "orkestrator_tab_0123456789ab_send_message")).toBe("deny");
    expect(actionFor(rules, `${SERVER}_submit_subork_answer`)).toBe("allow");
    expect(openCodeWorkflowResultPermissionRules(SERVER, { workflowResultTool: "nope" })).toEqual(
      [],
    );
  });
});

describe("OpenCode workflow-result turn fields", () => {
  test("accepts a kind's tool, a port's tool, slots and extra tools", () => {
    for (const options of [
      {},
      { workflowResultTool: "submit_review_report" },
      { workflowResultTool: "submit_brief" },
      { workflowResultTool: "submit_brief", workflowResultKey: keyA, workflowResultSlots: slots },
      {
        workflowResultTool: "submit_brief",
        workflowResultSlots: slots,
        workflowResultExtraTools: ["report_progress", "read_artifact", "ask_human"],
      },
    ]) {
      expect(openCodeWorkflowResultTurnProblem(options)).toBeNull();
    }
  });

  test("refuses malformed fields", () => {
    const tool = { workflowResultTool: "submit_brief" };
    for (const options of [
      { workflowResultTool: "not_a_tool" },
      { ...tool, workflowResultSlots: [] },
      { ...tool, workflowResultSlots: [slots[0]!, slots[0]!] },
      { ...tool, workflowResultSlots: [slots[1]!, slots[0]!] },
      { ...tool, workflowResultKey: keyB, workflowResultSlots: slots },
      { ...tool, workflowResultExtraTools: ["send_message"] },
      { ...tool, workflowResultExtraTools: ["ask_human", "ask_human"] },
      { workflowResultSlots: slots },
      { workflowResultExtraTools: ["ask_human"] },
    ]) {
      expect(openCodeWorkflowResultTurnProblem(options)).not.toBeNull();
    }
  });
});

/** OpenCode applies the last rule whose permission matches (`*` matches all). */
function exactAction(rules: readonly Rule[], permission: string) {
  return rules.findLast((rule) => rule.permission === permission || rule.permission === "*")
    ?.action;
}

describe("OpenCode coordinator research permissions", () => {
  const coordinator = resolveNativeAgentExecutionPolicy(
    { environmentType: "local", networkAccessMode: "restricted" },
    "coordinator",
    undefined,
    "search-and-mcp",
  );

  test("a coordinator allows exactly its research tools, after the deny-all base", () => {
    const rules = openCodePermissionRules(coordinator, {
      researchTools: ["context7_query-docs"],
    });
    expect(exactAction(rules, "context7_query-docs")).toBe("allow");
    // Neither a pattern nor another server's tool under the same prefix.
    expect(rules.some((rule) => rule.permission.includes("*") && rule.permission !== "*")).toBe(
      false,
    );
    expect(exactAction(rules, "context7_x_query-docs")).toBe("deny");
    // The page fetch denial still holds.
    expect(exactAction(rules, "webfetch")).toBe("deny");
  });

  test("research tools are never allowed outside a coordinator policy", () => {
    const worker = resolveNativeAgentExecutionPolicy(
      { environmentType: "local", networkAccessMode: "restricted" },
      "interactive-native",
      { approvals: "deny" },
    );
    const rules = openCodePermissionRules(worker, { researchTools: ["context7_query-docs"] });
    expect(exactAction(rules, "context7_query-docs")).toBe("deny");
  });
});
