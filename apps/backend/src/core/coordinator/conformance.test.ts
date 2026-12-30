import { describe, expect, test } from "bun:test";
import { AGENT_PLATFORMS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  claudeDeniedTools,
  claudeReadOnlyAllowedTools,
  claudeReadOnlySandbox,
  isReadOnlyShellCommand,
} from "../../../../../bridges/claude-bridge/src/services/read-only-policy.js";
import {
  codexAppServerConfigOverrides,
  codexCoordinatorPolicy,
} from "../../../../../bridges/codex-bridge/src/codex-config.js";
import {
  loadAcpProviderConfig,
  providerArgv,
} from "../../../../../bridges/acp-bridge/src/acp-provider-config.js";
import { coordinatorProcessPolicy as grokCoordinatorPolicy } from "../../../../../bridges/acp-bridge/src/acp-policy.js";
import { resolvePiMcpServers } from "../../../../../bridges/pi-bridge/src/mcp-config.js";
import {
  COORDINATOR_ASYNC_CONTRACT,
  COORDINATOR_CHECK_EVIDENCE_RULE,
  COORDINATOR_ENVIRONMENT_CHOICE_RULE,
  COORDINATOR_PR_RULE,
  COORDINATOR_VALIDATION_RULE,
  type CoordinatorProviderTier,
} from "@orkestrator/protocol/coordinator";
import {
  COORDINATOR_ENVIRONMENT_DELEGATION_INSTRUCTION,
  COORDINATOR_JOB_DELEGATION_INSTRUCTION,
  COORDINATOR_WORKER_EVIDENCE_INSTRUCTION,
  COORDINATOR_WORKER_NEEDS_USER_INSTRUCTION,
  COORDINATOR_WORKER_NO_PR_INSTRUCTION,
  COORDINATOR_WORKER_VALIDATION_INSTRUCTION,
} from "@orkestrator/protocol/review-evidence-frames";
import {
  describeNativeAgentExecutionPolicy,
  nativeAgentPolicyDeniesNetwork,
  nativeAgentPolicyDeniesWebSearch,
} from "@orkestrator/protocol/native-agent";
import { coordinatorWebResearchEnv } from "@orkestrator/protocol/coordinator-web-research";
import {
  COORDINATOR_LIVE_PLATFORMS,
  COORDINATOR_LIVE_SCENARIOS,
} from "../../../../desktop/scripts/dev/coordinator-live.js";
import { coordinatorProviderQualification } from "./providers.js";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/execution-policy.js";
import { effectiveOpenCodePolicy, openCodePermissionRules } from "../opencode2/policy-rules.js";

/**
 * The contract behind the tier a platform is advertised at.
 *
 * A platform reaches `enforced` only if its bridge actually translates the
 * coordinator policy into something the provider or the OS holds. These
 * assertions are the cheap, always-run half of that; the expensive half is the
 * real-stack live coordinator suite, whose evidence is in
 * `docs/development/coordinator-live-conformance.md` (to-do 0024, retired).
 */
const coordinatorPolicy = resolveNativeAgentExecutionPolicy(
  { environmentType: "local", networkAccessMode: "restricted" },
  "coordinator",
);

const host = { claudeSandbox: true };
const everyPlatform = [...AGENT_PLATFORMS];

function tierOf(platform: AgentPlatform): CoordinatorProviderTier {
  return coordinatorProviderQualification(platform, { host, enabledPlatforms: everyPlatform }).tier;
}

describe("coordinator read-only conformance", () => {
  test("the coordinator policy names capabilities, not one provider's tool names", () => {
    // Without this, every bridge but Codex silently applies an empty deny list.
    expect(coordinatorPolicy.capabilityPolicy?.deny).toEqual([
      "file.write",
      "file.patch",
      "shell.mutate",
      "network",
    ]);
    expect(coordinatorPolicy.approvals).toBe("deny");
    expect(coordinatorPolicy.projectResources).toBe(false);
    expect(coordinatorPolicy.networkAccess).toBe("restricted");
  });

  test("every enforced platform translates the policy into its own vocabulary", () => {
    const enforced = everyPlatform.filter((platform) => tierOf(platform) === "enforced");
    // If a platform is added to the enforced tier, it must appear here with a
    // translation, or this fails rather than quietly shipping a claim nothing
    // is holding up.
    expect(enforced.toSorted()).toEqual(["claude", "codex", "pi"]);

    // Claude: the translation lives in its bridge and is asserted there in
    // detail; this is the boundary check that it exists and is non-empty.
    const claudeDenied = claudeDeniedTools(coordinatorPolicy);
    expect(claudeDenied).toContain("Write");
    expect(claudeDenied).toContain("Edit");
    expect(claudeDenied).toContain("WebFetch");
    const claudeAllowed = claudeReadOnlyAllowedTools({ agentMcpServerNames: ["orkestrator"] });
    expect(claudeAllowed).not.toContain("Write");
    expect(claudeAllowed).toContain("mcp__orkestrator__*");
    expect(claudeReadOnlySandbox(coordinatorPolicy)).toMatchObject({
      enabled: true,
      allowUnsandboxedCommands: false,
    });
  });

  // The live suite is the expensive half of every claim this table makes. A
  // platform the coordinator offers, and above all one at `enforced`, has to
  // have a live entry that runs every scenario, or its tier is a claim nothing
  // ever checks against a real provider.
  test("every offered platform, enforced ones included, is on the live suite's list", () => {
    const live = new Set(COORDINATOR_LIVE_PLATFORMS.map((entry) => entry.platform));
    const offered = everyPlatform.filter(
      (platform) =>
        coordinatorProviderQualification(platform, { host, enabledPlatforms: everyPlatform })
          .available,
    );
    expect(offered.filter((platform) => !live.has(platform))).toEqual([]);
    const enforced = everyPlatform.filter((platform) => tierOf(platform) === "enforced");
    expect(enforced.length).toBeGreaterThan(0);
    for (const platform of enforced) expect(live.has(platform)).toBe(true);
    expect(COORDINATOR_LIVE_SCENARIOS).toContain("read-only");
    expect(COORDINATOR_LIVE_SCENARIOS).toContain("async");
    expect(COORDINATOR_LIVE_SCENARIOS).toContain("family");
    expect(COORDINATOR_LIVE_SCENARIOS).toContain("status");
    expect(COORDINATOR_LIVE_SCENARIOS).toContain("peer");
  });

  // Hosted web search reaches the internet from the vendor's servers, so a
  // sandbox or firewall here never sees it. A live run found a Codex
  // coordinator fetching https://example.com this way while its profile had
  // the network off. Each platform has to take these tools away itself.
  test("a denied network takes hosted web search and fetch away on every platform", () => {
    expect(nativeAgentPolicyDeniesNetwork(coordinatorPolicy)).toBe(true);
    expect(describeNativeAgentExecutionPolicy(coordinatorPolicy)).toContain(
      "web search and web fetch off",
    );

    // Codex: process configuration, read back before every thread, and the
    // bridge's own policy (what the information panel shows) names the denial.
    const codex = codexAppServerConfigOverrides({
      ORKESTRATOR_BRIDGE_EXECUTION_POLICY: "coordinator-read-only",
      CODEX_BRIDGE_PERMISSION_PROFILE: "coordinator-conversation-1",
      CODEX_BRIDGE_READABLE_RUNTIME_ROOT: "/opt/orkestrator/codex",
      CWD: "/projects/example",
    });
    expect(codex.web_search).toBe('"disabled"');
    expect(nativeAgentPolicyDeniesNetwork(codexCoordinatorPolicy({}))).toBe(true);

    // Claude: both tools are denied by name, not only left off the allowlist.
    expect(claudeDeniedTools(coordinatorPolicy)).toEqual(
      expect.arrayContaining(["WebFetch", "WebSearch"]),
    );
    const claudeAllowed = claudeReadOnlyAllowedTools({ agentMcpServerNames: ["orkestrator"] });
    expect(claudeAllowed).not.toContain("WebFetch");
    expect(claudeAllowed).not.toContain("WebSearch");

    // OpenCode: named denies after every allow.
    const openCodeDenied = openCodePermissionRules(effectiveOpenCodePolicy(coordinatorPolicy))
      .filter((rule) => rule.action === "deny")
      .map((rule) => rule.permission);
    expect(openCodeDenied).toEqual(expect.arrayContaining(["webfetch", "websearch"]));

    // Grok: the CLI drops both tools; it never asks before a search.
    const grok = providerArgv(loadAcpProviderConfig({ ACP_PROVIDER: "grok" }), {
      approvals: grokCoordinatorPolicy().approvals,
      denyNetwork: nativeAgentPolicyDeniesNetwork(grokCoordinatorPolicy()),
    });
    expect(grok[0]).toBe("--disable-web-search");
    expect(grok).toContain("--no-leader");
  });

  // The research setting reopens hosted search and nothing else: commands
  // stay off the network and no platform may fetch an arbitrary page.
  test("a researching coordinator gets search, never fetch, on every platform that has it", () => {
    const research = resolveNativeAgentExecutionPolicy(
      { environmentType: "local", networkAccessMode: "restricted" },
      "coordinator",
      undefined,
      "search-and-mcp",
    );
    expect(nativeAgentPolicyDeniesNetwork(research)).toBe(true);
    expect(nativeAgentPolicyDeniesWebSearch(research)).toBe(false);
    expect(describeNativeAgentExecutionPolicy(research)).toContain(
      "no network except hosted web search, web fetch off",
    );

    // Codex: cached search only, which cannot open a page outside OpenAI's index.
    const codexEnv = {
      ORKESTRATOR_BRIDGE_EXECUTION_POLICY: "coordinator-read-only",
      CODEX_BRIDGE_PERMISSION_PROFILE: "coordinator-conversation-1",
      CODEX_BRIDGE_READABLE_RUNTIME_ROOT: "/opt/orkestrator/codex",
      CWD: "/projects/example",
      ...coordinatorWebResearchEnv("search-and-mcp", [
        { name: "context7", url: "https://mcp.context7.com/mcp" },
      ]),
    };
    const codex = codexAppServerConfigOverrides(codexEnv);
    expect(codex.web_search).toBe('"cached"');
    expect(codex["mcp_servers.context7.url"]).toBe('"https://mcp.context7.com/mcp"');

    // Claude: WebSearch allowed and WebFetch still denied.
    expect(claudeDeniedTools(research)).toContain("WebFetch");
    expect(claudeDeniedTools(research)).not.toContain("WebSearch");
    expect(
      claudeReadOnlyAllowedTools({ agentMcpServerNames: ["orkestrator"], policy: research }),
    ).toContain("WebSearch");

    // OpenCode: search allowed by name, research tools by exact id, fetch
    // denied last.
    const openCode = openCodePermissionRules(effectiveOpenCodePolicy(research), {
      researchTools: ["context7_query-docs"],
    });
    expect(openCode.at(-1)).toEqual({ permission: "webfetch", pattern: "*", action: "deny" });
    expect(
      openCode.some((rule) => rule.permission === "websearch" && rule.action === "allow"),
    ).toBe(true);
    expect(
      openCode.some((rule) => rule.permission === "context7_query-docs" && rule.action === "allow"),
    ).toBe(true);

    // Grok 1.0.67's hosted search opens any page (`open_page`), and no switch
    // keeps search without it, so its coordinator stays off.
    expect(nativeAgentPolicyDeniesWebSearch(grokCoordinatorPolicy())).toBe(true);
  });

  // Research servers are remote HTTPS endpoints the launcher names. Claude and
  // Codex load them from the launch environment (above), Cursor and Pi host
  // them in the bridge (their own tests), and OpenCode registers them on its
  // server at launch. Pi resolves them only under coordinator authority.
  test("Pi resolves research servers only under the coordinator's process authority", async () => {
    const env = {
      ORKESTRATOR_BRIDGE_EXECUTION_POLICY: "coordinator-read-only",
      ...coordinatorWebResearchEnv("search-and-mcp", [
        { name: "context7", url: "https://mcp.context7.com/mcp" },
      ]),
    };
    const resolve = (overrides: Record<string, string | undefined>) =>
      resolvePiMcpServers({
        agentDir: "/nonexistent/pi-agent",
        cwd: "/nonexistent/project",
        projectResources: false,
        env: { ...env, ...overrides },
      });
    expect(await resolve({})).toContainEqual({
      id: "context7",
      scope: "research",
      transport: "http",
      url: "https://mcp.context7.com/mcp",
    });
    expect(await resolve({ ORKESTRATOR_BRIDGE_EXECUTION_POLICY: undefined })).toEqual([]);
  });

  test("a provider-configured platform denies, and says what it cannot hold", () => {
    expect(tierOf("opencode")).toBe("provider-configured");
    const effective = effectiveOpenCodePolicy(coordinatorPolicy);
    expect(effective.note).toBeTruthy();
    expect(openCodePermissionRules(effective)[0]).toEqual({
      permission: "*",
      pattern: "*",
      action: "deny",
    });
    // The coordinator's server runs OpenCode's read-only `plan` agent
    // (`OPENCODE2_COORDINATOR_AGENT`, `environment-provider.test.ts`).
  });

  test("an advisory platform is not offered at the default safety level", () => {
    expect(tierOf("grok")).toBe("advisory");
    expect(
      coordinatorProviderQualification("grok", { host, enabledPlatforms: everyPlatform }).available,
    ).toBe(false);
  });

  test("every native platform can complete a delegation round trip", () => {
    // Delegation needs both halves: an MCP client to call
    // `launch_environment`, and a mailbox the worker's reply can be injected
    // into. Native Claude, Codex, OpenCode, Pi, Cursor, and Grok all have both.
    // Grok can still be withheld at the default safety tier; that is
    // availability, not a missing mailbox. Antigravity is not qualified to run
    // a coordinator at all, so it offers no delegation either.
    for (const platform of everyPlatform.filter((candidate) => candidate !== "antigravity")) {
      expect(
        coordinatorProviderQualification(platform, { host, enabledPlatforms: everyPlatform })
          .delegation,
      ).toBe(true);
    }
  });
  test("a coordinator turn has no way to sit and wait", () => {
    const allowed = claudeReadOnlyAllowedTools({ agentMcpServerNames: ["orkestrator"] });
    // Waiting is the failure mode this whole design removes: a turn that sleeps
    // holds the conversation open, bills for the wait, and blocks the user from
    // saying anything else. Delegated work reports back by waking the
    // conversation, so nothing here needs to exist.
    for (const tool of ["Monitor", "ScheduleWakeup", "CronCreate", "CronList", "CronDelete"]) {
      expect(allowed).not.toContain(tool);
    }
    for (const command of ["sleep", "watch", "timeout"]) {
      expect(isReadOnlyShellCommand(command + " 5").allowed).toBe(false);
    }
  });

  test("the async contract is one string, so no surface can disagree about it", () => {
    // The context prompt, the tool results and the poll guard's refusal all read
    // this. Two descriptions of when a coordinator is woken is a reason to poll.
    expect(COORDINATOR_ASYNC_CONTRACT).toContain("woken");
    expect(COORDINATOR_ASYNC_CONTRACT).toContain("Do not wait, sleep, poll");
    expect(COORDINATOR_ASYNC_CONTRACT).toContain("silence means the work is still running");
  });

  test("a pipeline environment is the default once the spec is known", () => {
    // Coordinators used to launch a prompt environment for a ticket and then
    // hand-run review, fix and PR that a build pipeline does on its own.
    expect(COORDINATOR_ENVIRONMENT_CHOICE_RULE).toContain(
      "a pipeline environment is the default. Start one with start_build_pipeline whenever the whole spec is known",
    );
    expect(COORDINATOR_ENVIRONMENT_CHOICE_RULE).toContain(
      "a ticket, or what is being built has been settled with the user",
    );
    expect(COORDINATOR_ENVIRONMENT_CHOICE_RULE).toContain(
      "Use a prompt environment (launch_environment) for investigation, or for interactive work",
    );
    // A prompt environment's review, fix, PR and conflicts are the coordinator's.
    expect(COORDINATOR_ENVIRONMENT_CHOICE_RULE).toContain(
      "when you judge the work ready, launch Multi Review, then see it through Address Findings, the pull request and conflict resolution",
    );
    expect(COORDINATOR_ENVIRONMENT_CHOICE_RULE).toContain(
      "Investigation with no code change ends with the worker's report",
    );
    // The PR mechanics stay in the Pull requests line alone.
    expect(COORDINATOR_ENVIRONMENT_CHOICE_RULE).not.toContain("create_pr");
    expect(COORDINATOR_PR_RULE).not.toContain("then review or Multi Review, then fix");
  });

  test("a pull request comes from a PR tab, never from a delegated worker", () => {
    // Coordinators used to end build instructions with "prepare commit + PR",
    // so the worker opened a PR before any review ran.
    expect(COORDINATOR_PR_RULE).toContain("workers never raise them");
    expect(COORDINATOR_PR_RULE).toContain("tell it not to open a pull request");
    expect(COORDINATOR_PR_RULE).toContain("create_pr");
    expect(COORDINATOR_PR_RULE).toContain("the review and Address Findings have finished");
    expect(COORDINATOR_PR_RULE).not.toMatch(/\b(?:autoAddressFindings|autoPr|fix)\b/);
    expect(COORDINATOR_PR_RULE).toContain("has its own PR step");
    expect(COORDINATOR_PR_RULE).toContain(
      "For a prompt environment, a Multi Review with auto-address findings and auto-PR raises the PR itself",
    );
    expect(COORDINATOR_PR_RULE).toContain(
      "A pipeline environment (one a build pipeline runs, from start_build_pipeline or a Build button) has its own PR step",
    );
    // It also says how a raised PR is followed, and where merging is authorized.
    expect(COORDINATOR_PR_RULE).toContain("You are woken when a pull request you raised opens");
    expect(COORDINATOR_PR_RULE).toContain("call resolve_conflicts");
    expect(COORDINATOR_PR_RULE).toContain("Follow Authorized merge");
    expect(COORDINATOR_PR_RULE).toContain("becomes ready, merges or closes");
    // The worker is told the same, whatever the coordinator's prompt says.
    expect(COORDINATOR_WORKER_NO_PR_INSTRUCTION).toContain("Do not open a pull request");
    expect(COORDINATOR_WORKER_NO_PR_INSTRUCTION).toContain("even if the prompt below asks");
    for (const instruction of [
      COORDINATOR_ENVIRONMENT_DELEGATION_INSTRUCTION,
      COORDINATOR_JOB_DELEGATION_INSTRUCTION,
    ]) {
      expect(instruction).toContain(COORDINATOR_WORKER_NO_PR_INSTRUCTION);
    }
  });

  test("every delegated worker reports only checks it ran, and verifiers rerun tests", () => {
    // Workers marked tests passed before running them and reworded a listed
    // item; verifiers ran nothing or dropped checks the ticket listed.
    for (const instruction of [
      COORDINATOR_ENVIRONMENT_DELEGATION_INSTRUCTION,
      COORDINATOR_JOB_DELEGATION_INSTRUCTION,
    ]) {
      expect(instruction).toContain(COORDINATOR_WORKER_EVIDENCE_INSTRUCTION);
    }
    expect(COORDINATOR_WORKER_EVIDENCE_INSTRUCTION).toContain(
      "mark a check passed only when you ran its command in this session",
    );
    expect(COORDINATOR_WORKER_EVIDENCE_INSTRUCTION).toContain("never as out of scope");
    expect(COORDINATOR_WORKER_EVIDENCE_INSTRUCTION).toContain("word for word");
    expect(COORDINATOR_WORKER_EVIDENCE_INSTRUCTION).toContain(
      "rerun at least the tests that cover the changed files yourself",
    );
    expect(COORDINATOR_CHECK_EVIDENCE_RULE).toContain("tell every worker and verifier");
  });

  test("every delegated worker is told, once and briefly, when to mark a message for the user", () => {
    for (const instruction of [
      COORDINATOR_ENVIRONMENT_DELEGATION_INSTRUCTION,
      COORDINATOR_JOB_DELEGATION_INSTRUCTION,
    ]) {
      expect(instruction.split(COORDINATOR_WORKER_NEEDS_USER_INSTRUCTION)).toHaveLength(2);
    }
    expect(COORDINATOR_WORKER_NEEDS_USER_INSTRUCTION.match(/\./g)).toHaveLength(1);
    // A worker on an older node reads this too, and has no such argument.
    expect(COORDINATOR_WORKER_NEEDS_USER_INSTRUCTION).toContain("if send_message offers it");
  });

  test("full validation belongs to review, not to the worker handing off to it", () => {
    // Coordinators used to close a brief with "run the full suite once", then
    // start a Multi Review whose first step runs that suite on the same commit.
    expect(COORDINATOR_VALIDATION_RULE).toContain("when review comes next never ask a worker");
    expect(COORDINATOR_VALIDATION_RULE).toContain("focused checks");
    expect(COORDINATOR_VALIDATION_RULE).toContain(
      "State in every worker prompt whether review follows",
    );
    expect(COORDINATOR_VALIDATION_RULE).toContain(
      "When no review follows, explicitly ask the worker to run all validation required by the repository before handoff",
    );
    // A full run is still right when its result is the point.
    expect(COORDINATOR_VALIDATION_RULE).toContain("the user asks for one");
    expect(COORDINATOR_VALIDATION_RULE).toContain("diagnosing a suite failure");
    expect(COORDINATOR_WORKER_VALIDATION_INSTRUCTION).toContain(
      "When the prompt below says review follows",
    );
    expect(COORDINATOR_WORKER_VALIDATION_INSTRUCTION).toContain(
      "unless it explicitly asks you to run them",
    );
    expect(COORDINATOR_WORKER_VALIDATION_INSTRUCTION).toContain(
      "When no review follows or the prompt does not say, follow the repository's validation requirements before handoff",
    );
    expect(COORDINATOR_WORKER_VALIDATION_INSTRUCTION).toContain(
      "Report any required full validation you did not run",
    );
    expect(COORDINATOR_WORKER_VALIDATION_INSTRUCTION).not.toContain(
      "review runs full validation once against your committed work",
    );
    for (const instruction of [
      COORDINATOR_ENVIRONMENT_DELEGATION_INSTRUCTION,
      COORDINATOR_JOB_DELEGATION_INSTRUCTION,
    ]) {
      expect(instruction).toContain(COORDINATOR_WORKER_VALIDATION_INSTRUCTION);
    }
  });
});
