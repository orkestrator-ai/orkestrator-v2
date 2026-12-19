import { AGENT_PLATFORMS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { NATIVE_AGENT_MAIL_CAPABILITIES } from "@orkestrator/protocol/agent-mail";
import {
  ORKESTRATOR_WORKSPACE_ID,
  COORDINATOR_PROVIDER_TIER_DEFAULT_VERSION,
  DEFAULT_COORDINATOR_PROVIDER_TIER,
  normalizeCoordinatorProviderTierDefaultVersion,
  type CoordinatorProviderQualification,
  type CoordinatorProviderTier,
} from "@orkestrator/protocol/coordinator";
import {
  agentPolicyEnforcement,
  coordinatorEnforcementPolicy,
  type AgentEnforcementHost,
} from "@orkestrator/protocol/graphs/capability-profiles";
import {
  claudeLinuxSandboxStatus,
  type ClaudeLinuxSandboxStatus,
} from "@orkestrator/protocol/node/claude-linux-sandbox";

/**
 * The one table that decides which providers may run a coordinator.
 *
 * Before this existed the same judgement was spelled out in four places — the
 * workspace service, the runtime resolver, the bridge launcher and the trusted
 * session input — and each of them said "codex" as a literal. A platform could
 * therefore be half-qualified: allowed to hold a conversation but refused a
 * bridge, or vice versa. Every one of those call sites now asks this module.
 */

/** Weakest tier a host will admit, lowest to highest permissiveness. */
export const COORDINATOR_PROVIDER_TIER_SETTINGS = [
  "enforced",
  "provider-configured",
  "advisory",
] as const;
export type CoordinatorProviderTierSetting = (typeof COORDINATOR_PROVIDER_TIER_SETTINGS)[number];

export {
  COORDINATOR_PROVIDER_TIER_DEFAULT_VERSION,
  DEFAULT_COORDINATOR_PROVIDER_TIER,
  normalizeCoordinatorProviderTierDefaultVersion,
};

const TIER_RANK: Readonly<Record<CoordinatorProviderTier, number>> = Object.freeze({
  enforced: 0,
  "provider-configured": 1,
  advisory: 2,
  unavailable: 3,
});

export function coordinatorProviderTierSetting(value: unknown): CoordinatorProviderTierSetting {
  if (value === undefined) return DEFAULT_COORDINATOR_PROVIDER_TIER;
  return (COORDINATOR_PROVIDER_TIER_SETTINGS as readonly unknown[]).includes(value)
    ? (value as CoordinatorProviderTierSetting)
    : "enforced";
}

/**
 * What the host can actually offer a provider sandbox with.
 *
 * Claude's read-only boundary rests on its command sandbox, which does not
 * exist on every platform. Reporting `enforced` where the sandbox cannot start
 * would promise an OS guarantee that is not there, so the probe result is an
 * input to the table rather than an assumption inside it.
 */
export type CoordinatorHostCapabilities = AgentEnforcementHost;

const COORDINATOR_ENFORCEMENT_POLICY = coordinatorEnforcementPolicy();

export function defaultCoordinatorHostCapabilities(
  platform: NodeJS.Platform = process.platform,
  linuxSandbox: () => ClaudeLinuxSandboxStatus = () => claudeLinuxSandboxStatus(),
): CoordinatorHostCapabilities {
  // Seatbelt on macOS, which ships with the OS. On Linux the CLI runs commands
  // under bubblewrap with a socat network bridge and a seccomp helper that
  // nests a second user namespace, so the probe runs exactly that: a host
  // missing either program, or whose policy refuses the nested namespace
  // (Ubuntu's AppArmor bwrap profile), is reported as configuration rather
  // than containment instead of failing every command. The pinned CLI's
  // Windows sandbox is behind a vendor flag that is off by default, so
  // Windows is configuration too.
  if (platform === "darwin") return { claudeSandbox: true };
  if (platform === "linux") {
    const status = linuxSandbox();
    return status.available
      ? { claudeSandbox: true }
      : { claudeSandbox: false, claudeSandboxReason: status.reason };
  }
  return { claudeSandbox: false };
}

interface Qualification {
  tier: CoordinatorProviderTier;
  reason?: string;
  delegation: boolean;
}

/** What the platform itself decides, before the delivery half is applied. */
interface TierJudgement {
  tier: CoordinatorProviderTier;
  reason?: string;
  /** Whether it ships an MCP client that can reach the delegation tools. */
  mcpClient: boolean;
}

/**
 * Delegation is a round trip, so an MCP client alone is not enough.
 *
 * `launch_environment` goes out over MCP, but the worker's result comes back as
 * agent mail — and a native mailbox that cannot be injected into never delivers
 * it. Telling the coordinator to create workers on such a platform produces a
 * conversation that dispatches work and then waits for a reply that the mail
 * store is structurally unable to hand over.
 */
function delegationDeliverable(platform: AgentPlatform): boolean {
  return NATIVE_AGENT_MAIL_CAPABILITIES[platform].canInject;
}

const COORDINATOR_SAFETY_LEVEL_REASON =
  "This platform's read-only boundary is weaker than the coordinator safety level allows. Change it in Settings → Coordinator.";

const NO_DELIVERY_CAVEAT =
  "Worker delegation is unavailable because this platform's mailbox cannot receive replies. Inspection and planning work normally.";

/**
 * The tier comes from the shared enforcement matrix, asked about the
 * coordinator's own policy, so a graph node with a read-only profile and the
 * coordinator are always judged by the same rules. Every platform ships an MCP
 * client that can reach the delegation tools.
 */
function judge(platform: AgentPlatform, host: CoordinatorHostCapabilities): TierJudgement {
  const { tier, reason } = agentPolicyEnforcement(COORDINATOR_ENFORCEMENT_POLICY, platform, host);
  return { tier, ...(reason ? { reason } : {}), mcpClient: true };
}

/**
 * Platforms registered for ordinary interactive use whose coordinator
 * boundary has not been qualified at all, whatever tier the enforcement
 * matrix would give them. Antigravity's native tools, project resources, MCP
 * selection, network behaviour and credential withholding have not been
 * tested under a coordinator's read-only policy
 * (docs/architecture/agent-engines.md, "Antigravity").
 */
const UNQUALIFIED_COORDINATOR_PLATFORMS: Readonly<Partial<Record<AgentPlatform, string>>> = {
  antigravity:
    "Antigravity is not qualified to run a coordinator: its read-only boundary has not been tested against its own tools.",
};

function qualify(platform: AgentPlatform, host: CoordinatorHostCapabilities): Qualification {
  const unqualified = UNQUALIFIED_COORDINATOR_PLATFORMS[platform];
  if (unqualified) return { tier: "unavailable", delegation: false, reason: unqualified };
  const { tier, reason, mcpClient } = judge(platform, host);
  const delegation = mcpClient && delegationDeliverable(platform);
  // The caveat travels with the platform rather than being discovered when a
  // worker never reports back, so it has to reach the reason the picker shows.
  const caveat = delegation ? undefined : NO_DELIVERY_CAVEAT;
  const combined = [reason, mcpClient ? caveat : undefined].filter(Boolean).join(" ") || reason;
  return { tier, delegation, ...(combined ? { reason: combined } : {}) };
}

export function coordinatorProviderQualification(
  platform: AgentPlatform,
  options: {
    projectId?: string;
    tierSetting?: unknown;
    enabledPlatforms?: readonly AgentPlatform[];
    host?: CoordinatorHostCapabilities;
  } = {},
): CoordinatorProviderQualification {
  // An advisory provider can read arbitrary paths without asking the
  // bridge. It cannot honour revocation, even in a private working directory.
  const host = options.host ?? defaultCoordinatorHostCapabilities();
  const setting = coordinatorProviderTierSetting(options.tierSetting);
  const { tier, reason, delegation } = qualify(platform, host);
  if (options.projectId === ORKESTRATOR_WORKSPACE_ID && tier === "advisory") {
    return {
      tier,
      available: false,
      delegation: false,
      reason:
        "Orkestrator requires a platform that can restrict native file reads to respect each machine’s home access setting.",
    };
  }
  if (options.enabledPlatforms && !options.enabledPlatforms.includes(platform)) {
    return {
      tier,
      available: false,
      reason: "This agent platform is turned off in settings.",
      delegation,
    };
  }
  if (TIER_RANK[tier] > TIER_RANK[setting]) {
    // What the user can change comes first, then the platform's own caveat.
    return {
      tier,
      available: false,
      reason: [COORDINATOR_SAFETY_LEVEL_REASON, reason].filter(Boolean).join(" "),
      delegation,
    };
  }
  return { tier, available: true, ...(reason ? { reason } : {}), delegation };
}

export function coordinatorProviderQualifications(
  options: Parameters<typeof coordinatorProviderQualification>[1] = {},
): Partial<Record<AgentPlatform, CoordinatorProviderQualification>> {
  return Object.fromEntries(
    AGENT_PLATFORMS.map((platform) => [
      platform,
      coordinatorProviderQualification(platform, options),
    ]),
  );
}

export function coordinatorProviderAllowed(
  platform: AgentPlatform,
  options: Parameters<typeof coordinatorProviderQualification>[1] = {},
): boolean {
  return coordinatorProviderQualification(platform, options).available;
}

export function coordinatorProviderUnavailableMessage(
  platform: AgentPlatform,
  options: Parameters<typeof coordinatorProviderQualification>[1] = {},
): string {
  const qualification = coordinatorProviderQualification(platform, options);
  return (
    qualification.reason ?? "This agent platform is not available for Coordinator on this host."
  );
}
