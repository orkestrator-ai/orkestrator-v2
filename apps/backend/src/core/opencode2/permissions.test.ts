import { describe, expect, test } from "bun:test";
import { graphOutputToolNames } from "@orkestrator/protocol/graphs/output-slots";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import {
  WORKFLOW_RESULT_KINDS,
  workflowResultToolName,
} from "@orkestrator/protocol/workflow-results";
import { OPENCODE_REVIEW_SHELL_MARKER } from "./policy-rules.js";
import {
  REVIEW_SHELL_DENIED_BY_RULES,
  REVIEW_SHELL_READS,
} from "./review-shell-cases.test-support.js";
import {
  MAX_OPENCODE2_SESSION_RULES,
  OPENCODE2_ARTIFACTS_MCP_PREFIX,
  OPENCODE2_DESIGN_MCP_PREFIX,
  OPENCODE2_LINEAR_FILES_MCP_PREFIX,
  OPENCODE2_READ_ONLY_RULES,
  OPENCODE2_RESULT_MCP_PREFIX,
  isOrkestratorOpenCode2McpServer,
  openCode2CreateRules,
  openCode2McpNamespace,
  openCode2SessionMcpServer,
  openCode2SteadyRules,
  openCode2TabMcpServer,
  openCode2TurnRules,
  readOpenCode2Rules,
  toOpenCode2Rules,
} from "./permissions.js";
import { REVIEW_SHELL_POLICY, checkReviewShell } from "./review-shell-plugin.js";
import type { OpenCode2PermissionRule } from "./types.js";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/execution-policy.js";

/**
 * 2.6.6's evaluation (`PermissionPolicy.evaluate`): the last matching rule,
 * else `ask`. `Wildcard.match` reads `\` as `/` and makes a trailing ` *` optional.
 */
function effect(rules: readonly OpenCode2PermissionRule[], action: string, resource = "*") {
  const match = (input: string, pattern: string) =>
    new RegExp(
      `^${pattern
        .replaceAll("\\", "/")
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".")
        .replace(/ \.\*$/, "( .*)?")}$`,
      "s",
    ).test(input.replaceAll("\\", "/"));
  return (
    rules.findLast((rule) => match(action, rule.action) && match(resource, rule.resource))
      ?.effect ?? "ask"
  );
}

const AUTO: NativeAgentExecutionPolicy = resolveNativeAgentExecutionPolicy(
  { environmentType: "local", networkAccessMode: "full" },
  "automated-review",
);

describe("toOpenCode2Rules", () => {
  test("renames the ids 2.x changed and keeps the order", () => {
    expect(
      toOpenCode2Rules([
        { permission: "*", pattern: "*", action: "allow" },
        { permission: "bash", pattern: "git push *", action: "deny" },
        { permission: "task", pattern: "*", action: "deny" },
        { permission: "write", pattern: "*", action: "deny" },
        { permission: "patch", pattern: "*", action: "deny" },
      ]),
    ).toEqual([
      { action: "*", resource: "*", effect: "allow" },
      { action: "shell", resource: "git push *", effect: "deny" },
      { action: "subagent", resource: "*", effect: "deny" },
      // write and patch both become one `edit` rule.
      { action: "edit", resource: "*", effect: "deny" },
    ]);
  });
});

const resultServer = (sessionId: string) =>
  openCode2SessionMcpServer(OPENCODE2_RESULT_MCP_PREFIX, sessionId);

describe("session isolation", () => {
  const own = openCode2TabMcpServer("ses_a");
  const other = openCode2TabMcpServer("ses_b");

  test("each session reaches only its own tab server, and no result server between result turns", () => {
    const rules = openCode2SteadyRules(toOpenCode2Rules([]), "ses_a");
    expect(own).not.toBe(other);
    expect(own).toMatch(/^orkestrator_tab_[0-9a-f]{12}$/);
    expect(effect(rules, `${own}_send_message`)).toBe("allow");
    expect(effect(rules, `${other}_send_message`)).toBe("deny");
    expect(effect(rules, `${resultServer("ses_a")}_submit_review_report`)).toBe("deny");
    // The environment-wide server of earlier releases.
    expect(effect(rules, "orkestrator_workflow_result_submit_review_report")).toBe("deny");
    // Everything else is the agent's own decision.
    expect(effect(rules, "edit")).toBe("ask");
  });

  test("a new session denies every Orkestrator server until its first turn", () => {
    const rules = openCode2CreateRules([]);
    expect(effect(rules, `${own}_send_message`)).toBe("deny");
    expect(effect(rules, `${resultServer("ses_a")}_submit_review_report`)).toBe("deny");
    for (const prefix of [OPENCODE2_DESIGN_MCP_PREFIX, OPENCODE2_ARTIFACTS_MCP_PREFIX] as const) {
      expect(effect(rules, `${openCode2SessionMcpServer(prefix, "ses_a")}_x`)).toBe("deny");
    }
  });

  test("design and artifact servers are confined to their session like the tab server", () => {
    const allowAll = toOpenCode2Rules([{ permission: "*", pattern: "*", action: "allow" }]);
    const rules = openCode2SteadyRules(allowAll, "ses_a");
    for (const prefix of [OPENCODE2_DESIGN_MCP_PREFIX, OPENCODE2_ARTIFACTS_MCP_PREFIX] as const) {
      const mine = openCode2SessionMcpServer(prefix, "ses_a");
      const theirs = openCode2SessionMcpServer(prefix, "ses_b");
      expect(mine).toMatch(new RegExp(`^${prefix}[0-9a-f]{12}$`));
      expect(effect(rules, `${mine}_create_artifact`)).toBe("allow");
      expect(effect(rules, `${theirs}_create_artifact`)).toBe("deny");
      expect(isOrkestratorOpenCode2McpServer(mine)).toBe(true);
    }
    // The tab server is still the last rule, and read-only turns keep them reachable.
    expect(rules.at(-1)).toEqual({ action: `${own}_*`, resource: "*", effect: "allow" });
    const readOnly = openCode2TurnRules(allowAll, "ses_a", { readOnly: true });
    expect(
      effect(
        readOnly,
        `${openCode2SessionMcpServer(OPENCODE2_ARTIFACTS_MCP_PREFIX, "ses_a")}_create_artifact`,
      ),
    ).toBe("allow");
  });

  test("a policy's allow-everything cannot re-open another tab", () => {
    const rules = openCode2SteadyRules(
      toOpenCode2Rules([{ permission: "*", pattern: "*", action: "allow" }]),
      "ses_a",
    );
    expect(effect(rules, `${other}_create_ticket`)).toBe("deny");
    expect(effect(rules, "edit")).toBe("allow");
  });

  test("Orkestrator's own server names are recognised", () => {
    expect(isOrkestratorOpenCode2McpServer(own)).toBe(true);
    expect(isOrkestratorOpenCode2McpServer("orkestrator_workflow_result")).toBe(true);
    expect(isOrkestratorOpenCode2McpServer("github")).toBe(false);
    expect(openCode2McpNamespace("my.server")).toBe("my_server");
  });
});

describe("turn rules", () => {
  const base = toOpenCode2Rules([{ permission: "*", pattern: "*", action: "allow" }]);

  test("a read-only turn denies every mutating 2.x tool and keeps reads", () => {
    const rules = openCode2TurnRules(base, "ses_a", { readOnly: true });
    for (const action of [
      "edit",
      "shell",
      "subagent",
      "todowrite",
      "webfetch",
      "websearch",
      "opencode_worktree_create",
    ]) {
      expect(effect(rules, action)).toBe("deny");
    }
    expect(effect(rules, "read")).toBe("allow");
    expect(effect(rules, "grep")).toBe("allow");
    expect(OPENCODE2_READ_ONLY_RULES.every((rule) => rule.effect === "deny")).toBe(true);
  });

  test("a result turn allows its own tool only, and no ask_agents", () => {
    const rules = openCode2TurnRules(base, "ses_a", {
      readOnly: true,
      workflowResultTool: "submit_review_report",
    });
    const mine = resultServer("ses_a");
    expect(effect(rules, `${mine}_submit_review_report`)).toBe("allow");
    expect(effect(rules, `${mine}_validate_workflow_result`)).toBe("allow");
    expect(effect(rules, `${mine}_submit_address_findings_result`)).toBe("deny");
    expect(effect(rules, `${resultServer("ses_b")}_submit_review_report`)).toBe("deny");
    expect(effect(rules, "orkestrator_workflow_result_submit_review_report")).toBe("deny");
    expect(effect(rules, `${openCode2TabMcpServer("ses_a")}_ask_agents`)).toBe("deny");
    expect(effect(rules, "edit")).toBe("deny");
  });

  test("a reviewer's turn replaces the base with constrained shell rules", () => {
    const rules = openCode2TurnRules(base, "ses_a", { readOnly: true, reviewPolicy: AUTO });
    expect(effect(rules, "shell", "git status")).toBe("allow");
    expect(effect(rules, "shell", "git log --oneline")).toBe("allow");
    expect(effect(rules, "shell", "git commit -m x")).toBe("deny");
    expect(effect(rules, "shell", "rm -rf .")).toBe("deny");
    expect(effect(rules, "edit")).toBe("deny");
  });

  /**
   * A command's parts as 2.6.6 checks them: split at unquoted `|`, `;`, `&` and
   * newlines, without declarations and assignments; the `&` of `2>&1` does not
   * split. The live test proves it.
   */
  function parts(command: string): string[] {
    return [...command.matchAll(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|>&|[^|;&\n'"\\])+/gs)]
      .map(([part]) => part.trim())
      .filter((part) => part && !/^(?:export|declare)\s|^\w+=\S*$/.test(part));
  }
  const reviewer = (policy = AUTO) =>
    openCode2TurnRules(base, "ses_a", { readOnly: true, reviewPolicy: policy });
  /** One denied part denies the command. */
  const decide = (rules: readonly OpenCode2PermissionRule[], command: string) => {
    const effects = parts(command).map((part) => effect(rules, "shell", part));
    return effects.includes("deny") ? "deny" : effects.includes("ask") ? "ask" : "allow";
  };

  test.each(REVIEW_SHELL_READS.map(([command]) => [command]))("a reviewer reads: %s", (command) => {
    expect(decide(reviewer(), command)).toBe("allow");
    // And as the guard hands it on, with Git hardened.
    const verdict = checkReviewShell(command, REVIEW_SHELL_POLICY);
    expect("command" in verdict && decide(reviewer(), verdict.command)).toBe("allow");
  });

  test.each(REVIEW_SHELL_DENIED_BY_RULES.map((command) => [command]))(
    "a reviewer is refused: %s",
    (command) => {
      expect(decide(reviewer(), command)).toBe("deny");
    },
  );

  test("a policy that asks or denies decides the reviewer's shell too", () => {
    const [[command]] = REVIEW_SHELL_READS as [readonly [string, string]];
    const asking = reviewer({ ...AUTO, approvals: "ask" });
    expect(decide(asking, command)).toBe("ask");
    expect(decide(asking, "sed -i x a.txt")).toBe("deny");
    for (const denied of ["bash", "shell", "*"]) {
      const rules = reviewer({ ...AUTO, toolPolicy: { deny: [denied] } });
      for (const part of ["git status", "echo x", "sed -n 1p", "sed -n '1p' a.txt", "pwd"]) {
        expect(effect(rules, "shell", part)).toBe("deny");
      }
      expect(rules.some((rule) => rule.action === OPENCODE_REVIEW_SHELL_MARKER)).toBe(false);
    }
  });

  test("only a reviewer's turn has the reviewer's shell", () => {
    expect(reviewer().some((rule) => rule.action === OPENCODE_REVIEW_SHELL_MARKER)).toBe(true);
    for (const rules of [
      openCode2SteadyRules(base, "ses_a"),
      openCode2TurnRules(base, "ses_a", { readOnly: true }),
      openCode2TurnRules(base, "ses_a", { workflowResultTool: "submit_review_report" }),
    ]) {
      expect(rules.some((rule) => rule.action === OPENCODE_REVIEW_SHELL_MARKER)).toBe(false);
    }
    expect(effect(openCode2TurnRules(base, "ses_a", { readOnly: true }), "shell", "echo x")).toBe(
      "deny",
    );
  });

  test("a reviewer's rules leave room for the user's MCP servers", () => {
    // 256 servers' denies and the turn's own rules still fit the session's limit.
    expect(reviewer().length).toBeLessThanOrEqual(MAX_OPENCODE2_SESSION_RULES - 256);
  });

  test("an oversized rule set is refused, not truncated", () => {
    const huge = Array.from({ length: MAX_OPENCODE2_SESSION_RULES + 1 }, (_, n) => ({
      action: `t${n}`,
      resource: "*",
      effect: "deny" as const,
    }));
    expect(() => openCode2SteadyRules(huge, "ses_a")).toThrow("cannot hold more than");
  });
});

describe("the names of a result turn's tools", () => {
  const LIMIT = 64;
  const server = resultServer("ses_a");

  test.each([1, 27, 28, 48])("fit every model provider for a %i-character port", (length) => {
    const tools = graphOutputToolNames("p".repeat(length), { short: true });
    const rules = openCode2TurnRules([], "ses_a", {
      workflowResultTool: tools.submit,
      workflowResultSlots: [{ tool: tools.submit, resultKey: "key-a" }],
      workflowResultExtraTools: ["report_progress", "ask_human", "read_artifact"],
    });
    for (const tool of Object.values(tools))
      expect(effect(rules, `${server}_${tool}`)).toBe("allow");
    const allowed = rules.filter(
      (rule) => rule.effect === "allow" && rule.action.startsWith(`${server}_`),
    );
    expect(allowed.length).toBeGreaterThan(0);
    for (const { action } of allowed) expect(action.length).toBeLessThanOrEqual(LIMIT);
  });

  test("fit every model provider for every built-in result kind", () => {
    for (const kind of WORKFLOW_RESULT_KINDS) {
      expect(`${server}_${workflowResultToolName(kind)}`.length).toBeLessThanOrEqual(LIMIT);
    }
  });
});

describe("readOpenCode2Rules", () => {
  test("reads valid rules and refuses anything malformed", () => {
    expect(readOpenCode2Rules([{ action: "edit", resource: "*", effect: "deny" }])).toEqual([
      { action: "edit", resource: "*", effect: "deny" },
    ]);
    expect(readOpenCode2Rules([{ action: "edit", resource: "*", effect: "maybe" }])).toBe(
      undefined,
    );
    expect(readOpenCode2Rules("nope")).toBe(undefined);
  });
});

test("only a writable workflow turn exposes its session Linear file tool", () => {
  const server = openCode2SessionMcpServer(OPENCODE2_LINEAR_FILES_MCP_PREFIX, "session-1");
  const download = `${server}_download_linear_files`;
  const build = "submit_review_preparation";
  expect(effect(openCode2SteadyRules([], "session-1"), download)).toBe("deny");
  expect(effect(openCode2TurnRules([], "session-2", { workflowResultTool: build }), download)).toBe(
    "deny",
  );
  expect(effect(openCode2TurnRules([], "session-1", { workflowResultTool: build }), download)).toBe(
    "allow",
  );
  expect(
    effect(
      openCode2TurnRules([], "session-1", {
        workflowResultTool: build,
        readOnly: true,
      }),
      download,
    ),
  ).toBe("deny");
  for (const tool of ["submit_graph_output", "submit_subork_answer", "submit_review_report"]) {
    expect(
      effect(openCode2TurnRules([], "session-1", { workflowResultTool: tool }), download),
    ).toBe("deny");
  }
});
