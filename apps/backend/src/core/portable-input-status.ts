import { SCRUB_OPENCODE2_CONTAINER_CREDENTIALS } from "./opencode2/container-credentials.js";
import {
  AGENT_PLATFORMS,
  normalizeAgentPlatforms,
  type AgentPlatform,
} from "@orkestrator/protocol/agent-platforms";
import {
  DOCKER_LABEL_ENVIRONMENT_ID,
  DOCKER_LABEL_INPUTS_REVISION,
  DOCKER_LABEL_OWNER,
} from "./constants.js";
import {
  CONTAINER_ROOT_USER_ARGS,
  detectDockerTopology,
  dockerOwnerNamespace,
  enqueueContainerBridgeOperation,
  imageCapabilities,
} from "./containers/index.js";
import { hasLegacyHostMounts, inspectRuntimeShape } from "./legacy-runtime-shape.js";
import { runCommand } from "./shell.js";
import { type CommandContext, dockerExec } from "./commands/index.js";
import type { EnvironmentInputStatus } from "@orkestrator/protocol/container-recovery";
import {
  pruneInputRevisions,
  readInputsManifest,
  SHARED_SKILLS_INPUT,
  scrubStagedProvider,
  stagedInputRelayPaths,
} from "./portable-inputs.js";
import { CONTAINER_CURSOR_API_KEY_FILE } from "./agent-credential-files.js";
import { CONTAINER_CURSOR_SDK_AUTH_FILE } from "./cursor-sdk-bridge.js";
import { parseContainerLifecycle } from "@orkestrator/protocol/container-lifecycle";
import { imageRelaysStagedInputs } from "@orkestrator/protocol/image-manifest";

/**
 * Which providers' portable inputs a new container receives: the enabled
 * platforms, narrowed further in agent-test profiles to the providers whose
 * credentials the profile explicitly authorized, and never a provider the
 * user revoked for this environment. Git identity is always staged outside
 * agent-test profiles.
 */
export function selectedInputProviders(
  context: Pick<CommandContext, "runtimeFlavor" | "credentialSources">,
  enabledAgentPlatforms: unknown,
  revoked: readonly string[] = [],
): Set<AgentPlatform | "git"> {
  const enabled = normalizeAgentPlatforms(enabledAgentPlatforms);
  const selected = new Set<AgentPlatform | "git">();
  for (const platform of enabled) {
    if (context.runtimeFlavor === "agent-test" && !context.credentialSources?.has(platform)) {
      continue;
    }
    if (revoked.includes(platform)) continue;
    selected.add(platform);
  }
  if (context.runtimeFlavor !== "agent-test") selected.add("git");
  return selected;
}

/**
 * Whether a provider's credential may be handed to this environment's
 * container (created, staged or synced): enabled, authorized for agent-test
 * profiles, and not revoked for the environment.
 */
export function providerCredentialsAllowed(
  context: Pick<CommandContext, "runtimeFlavor" | "credentialSources">,
  enabledAgentPlatforms: unknown,
  environment: { revokedInputProviders?: readonly string[] } | null | undefined,
  provider: AgentPlatform,
): boolean {
  return selectedInputProviders(
    context,
    enabledAgentPlatforms,
    environment?.revokedInputProviders ?? [],
  ).has(provider);
}

/**
 * Several of a container's labels in one `docker inspect` (efficiency report
 * D-1). Labels never change for a container's life, so a start reads them
 * once and passes them on. A label that is absent answers `null`; a failed
 * read answers `null` for every label, as {@link containerLabel} does.
 */
export async function containerLabels<Name extends string>(
  containerId: string,
  labels: readonly Name[],
): Promise<Record<Name, string | null>> {
  const answer = Object.fromEntries(labels.map((label) => [label, null])) as Record<
    Name,
    string | null
  >;
  if (labels.length === 0) return answer;
  try {
    const { stdout } = await runCommand(
      "docker",
      [
        "inspect",
        "-f",
        labels.map((label) => `{{ index .Config.Labels "${label}" }}`).join("\t"),
        containerId,
      ],
      { timeoutMs: 10_000 },
    );
    const values = stdout.replace(/\r?\n$/, "").split("\t");
    labels.forEach((label, index) => {
      const value = values[index]?.trim();
      answer[label] = value && value !== "<no value>" ? value : null;
    });
  } catch {
    // Every label stays unknown.
  }
  return answer;
}

export async function containerLabel(containerId: string, label: string): Promise<string | null> {
  try {
    const { stdout } = await runCommand(
      "docker",
      ["inspect", "-f", `{{ index .Config.Labels "${label}" }}`, containerId],
      { timeoutMs: 10_000 },
    );
    const value = stdout.trim();
    return value && value !== "<no value>" ? value : null;
  } catch {
    return null;
  }
}

async function hasImmutableProviderSecret(
  containerId: string,
  provider: AgentPlatform,
): Promise<boolean> {
  if (provider !== "claude" && provider !== "cursor") return false;
  try {
    const { stdout } = await runCommand(
      "docker",
      ["inspect", "-f", "{{json .Config.Env}}", containerId],
      { timeoutMs: 10_000 },
    );
    const values = JSON.parse(stdout) as unknown;
    const prefix = provider === "claude" ? "ANTHROPIC_API_KEY=" : "CURSOR_API_KEY=";
    return (
      Array.isArray(values) &&
      values.some((value) => typeof value === "string" && value.startsWith(prefix))
    );
  } catch {
    return true;
  }
}

/**
 * Removes staged revisions no container of the environment binds anymore.
 * The referenced set comes from Docker labels of every container labelled
 * for the environment (recovery copies included); when Docker cannot be
 * asked, nothing is pruned.
 */
export async function pruneEnvironmentInputRevisions(
  environmentId: string,
  context: Pick<CommandContext, "storage">,
): Promise<number> {
  const owner = dockerOwnerNamespace(context.storage.getDataDir());
  let stdout: string;
  try {
    ({ stdout } = await runCommand(
      "docker",
      [
        "ps",
        "-a",
        "--filter",
        `label=${DOCKER_LABEL_ENVIRONMENT_ID}=${environmentId}`,
        "--filter",
        `label=${DOCKER_LABEL_OWNER}=${owner}`,
        "--format",
        `{{.Label "${DOCKER_LABEL_INPUTS_REVISION}"}}`,
      ],
      { timeoutMs: 15_000 },
    ));
  } catch {
    return 0;
  }
  const referenced = new Set(
    stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
  return pruneInputRevisions(context.storage.getDataDir(), environmentId, referenced);
}

/**
 * What agent inputs an environment's runtime was given. `host-mounts` needs
 * the cleanup review's evidence (no inputs-revision label and a bind at an old
 * mount point); a runtime with neither staged inputs nor such a bind, or one
 * Docker says is gone, has `none`; a failed inspect is `unknown`.
 */
export async function environmentInputStatus(
  environmentId: string,
  context: Pick<CommandContext, "storage" | "runtimeFlavor" | "credentialSources">,
): Promise<EnvironmentInputStatus> {
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  const base: EnvironmentInputStatus = {
    environmentId,
    mode: "none",
    revision: null,
    stagedAt: null,
    providers: [],
    missingProviders: [],
    disabledProviders: [],
    revokedProviders: [...(environment.revokedInputProviders ?? [])],
  };
  if (environment.environmentType !== "containerized" || !environment.containerId) return base;
  const config = await context.storage.loadConfig();
  const revoked = environment.revokedInputProviders ?? [];
  const selected = selectedInputProviders(context, config.global.enabledAgentPlatforms, revoked);
  // The cleanup review's evidence, read the same way: a missing label alone
  // is not a host mount, and Docker's silence is not an answer.
  const shape = await inspectRuntimeShape(environment.containerId);
  if (shape === "unchecked") return { ...base, mode: "unknown" };
  if (shape === "missing") return base;
  const revision = shape.inputsRevision;
  if (!revision) {
    let hostMounts: boolean;
    try {
      hostMounts = hasLegacyHostMounts(revision, shape.mountsJson);
    } catch {
      return { ...base, mode: "unknown" };
    }
    return hostMounts ? { ...base, mode: "host-mounts" } : base;
  }
  const manifest = await readInputsManifest(context.storage.getDataDir(), environmentId, revision);
  if (!manifest) return { ...base, mode: "unknown", revision };
  const staged = new Set(manifest.providers.map((entry) => entry.provider));
  const unreadableOnRootless = await stagedInputsUnreadableOnRootless(
    environment.containerId,
    context,
  );
  return {
    environmentId,
    mode: "staged",
    revision,
    stagedAt: manifest.stagedAt,
    providers: manifest.providers,
    missingProviders: [...selected].filter((provider) => !staged.has(provider)),
    disabledProviders: [...staged].filter(
      (provider) =>
        provider !== "git" &&
        provider !== SHARED_SKILLS_INPUT &&
        !selected.has(provider) &&
        !revoked.includes(provider),
    ),
    revokedProviders: [...revoked],
    ...(unreadableOnRootless ? { unreadableOnRootless } : {}),
  };
}

/**
 * Whether a rootless daemon runs this container from an image whose
 * entrypoint cannot relay the owner-only staged mounts to `node`. Unknown
 * (Docker or the manifest unreadable) is not reported as unreadable.
 */
async function stagedInputsUnreadableOnRootless(
  containerId: string,
  context: Pick<CommandContext, "storage">,
): Promise<boolean> {
  if (!(await detectDockerTopology()).rootless) return false;
  try {
    const { stdout } = await runCommand("docker", ["inspect", "-f", "{{.Image}}", containerId], {
      timeoutMs: 10_000,
    });
    const capabilities = await imageCapabilities(stdout.trim() || undefined, context);
    return capabilities !== null && !imageRelaysStagedInputs(capabilities);
  } catch {
    return false;
  }
}

/** Imported credential files inside a container, per provider. */
export const IMPORTED_CREDENTIAL_FILES: Record<AgentPlatform, readonly string[]> = {
  claude: ["/home/node/.claude/.credentials.json"],
  codex: ["/home/node/.codex/auth.json"],
  opencode: ["/home/node/.local/share/opencode/auth.json"],
  grok: ["/home/node/.grok/auth.json", "/home/node/.grok/xai-api-key"],
  pi: ["/home/node/.pi/agent/auth.json"],
  cursor: [CONTAINER_CURSOR_API_KEY_FILE, CONTAINER_CURSOR_SDK_AUTH_FILE],
  // Nothing is imported: Antigravity does not run in containers yet.
  antigravity: [],
};

export interface RevocationResult {
  provider: AgentPlatform;
  /** Imported credential files were removed from the running container. */
  removed: boolean;
  /**
   * The runtime still exposes the provider's inputs through a mount the
   * backend cannot empty (whole-home mounts of an older runtime, or an
   * unreadable record): a rebuild completes the revocation.
   */
  pendingRebuild: boolean;
  /** The provider's bridge process was stopped (it restarts without the credential). */
  processesStopped: boolean;
}

/** In-container processes the backend launched for a provider. */
const PROVIDER_PROCESS_PATTERNS: Record<AgentPlatform, string> = {
  claude: "[/]opt/claude-bridge/",
  codex: "[/]opt/codex-bridge/",
  cursor: "[/]opt/cursor-bridge/",
  pi: "[/]opt/pi-bridge/",
  grok: "[/]opt/acp-bridge/",
  opencode: "[o]pencode(2)? serve",
  // No Antigravity container bridge starts yet; named so a future one is not
  // mistaken for Grok's.
  antigravity: "[/]opt/acp-bridge/dist/index.js --provider=[a]ntigravity",
};

/**
 * Revokes one provider's credentials for an environment, durably: the
 * environment records the revocation (so no later staging or credential sync
 * hands them back), the provider's staged inputs are emptied (so a restart
 * imports nothing), the imported files are removed from the running
 * container and the provider's bridge is stopped. Terminals the user started
 * may still hold what they already read. It never touches the host's own
 * credentials or an account-wide key: rotating that is the user's action with
 * the provider.
 */
export async function revokeProviderCredentials(
  environmentId: string,
  provider: AgentPlatform,
  context: Pick<CommandContext, "storage" | "runtimeFlavor" | "credentialSources" | "runtime">,
): Promise<RevocationResult> {
  if (!AGENT_PLATFORMS.includes(provider)) throw new Error("Unknown provider");
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment?.containerId) throw new Error(`Environment has no container: ${environmentId}`);
  const containerId = environment.containerId;
  // Recorded first: whatever happens below, nothing hands the credential back.
  await context.storage.updateEnvironment(environmentId, {
    revokedInputProviders: [...new Set([...(environment.revokedInputProviders ?? []), provider])],
  });
  return enqueueContainerBridgeOperation(context, provider, containerId, async () => {
    const revision = await containerLabel(containerId, DOCKER_LABEL_INPUTS_REVISION);
    const scrubbed = revision
      ? await scrubStagedProvider(context.storage.getDataDir(), environmentId, revision, provider)
      : false;
    const parsed = parseContainerLifecycle(environment.containerLifecycle);
    if (parsed.supported) {
      for (const runtime of parsed.record.retainedRuntimes ?? []) {
        const retainedRevision = await containerLabel(
          runtime.containerId,
          DOCKER_LABEL_INPUTS_REVISION,
        );
        if (retainedRevision) {
          await scrubStagedProvider(
            context.storage.getDataDir(),
            environmentId,
            retainedRevision,
            provider,
          );
        }
      }
    }
    const immutableSecret = await hasImmutableProviderSecret(containerId, provider);
    const files = IMPORTED_CREDENTIAL_FILES[provider];
    // A rootless runtime also holds node's relayed copy of the staged mounts.
    const relayed = stagedInputRelayPaths(provider);
    const quoted = (paths: readonly string[]) => paths.map((file) => `'${file}'`).join(" ");
    let removed = false;
    try {
      await dockerExec(containerId, `rm -f ${quoted(files)} && rm -rf ${quoted(relayed)}`);
      removed = true;
    } catch {
      removed = false;
    }
    let processesStopped = false;
    try {
      await runCommand(
        "docker",
        [
          "exec",
          ...CONTAINER_ROOT_USER_ARGS,
          containerId,
          "sh",
          "-c",
          `pkill -TERM -f '${PROVIDER_PROCESS_PATTERNS[provider]}' || true`,
        ],
        { timeoutMs: 15_000 },
      );
      processesStopped = true;
    } catch {
      processesStopped = false;
    }
    if (provider === "opencode") {
      try {
        await runCommand(
          "docker",
          [
            "exec",
            ...CONTAINER_ROOT_USER_ARGS,
            containerId,
            "sh",
            "-c",
            `for attempt in $(seq 1 50); do
              pgrep -f '[o]pencode(2)? serve' >/dev/null; opencode_process_status=$?
              [ "$opencode_process_status" -ne 1 ] || break
              [ "$opencode_process_status" -eq 0 ] || exit 1
              sleep 0.1
            done
            pgrep -f '[o]pencode(2)? serve' >/dev/null; opencode_process_status=$?
            [ "$opencode_process_status" -eq 1 ] || exit 1
            ${SCRUB_OPENCODE2_CONTAINER_CREDENTIALS}`,
          ],
          { timeoutMs: 15_000 },
        );
      } catch {
        removed = false;
        processesStopped = false;
      }
    }
    return {
      provider,
      removed,
      pendingRebuild: !scrubbed || immutableSecret || !removed || !processesStopped,
      processesStopped,
    };
  });
}

/**
 * Allows a revoked provider again. Its credential sync resumes at the next
 * start; its staged configuration returns with the next rebuild.
 */
export async function restoreProviderCredentials(
  environmentId: string,
  provider: AgentPlatform,
  context: Pick<CommandContext, "storage">,
): Promise<{ provider: AgentPlatform; pendingRebuild: boolean }> {
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  await context.storage.updateEnvironment(environmentId, {
    revokedInputProviders: (environment.revokedInputProviders ?? []).filter(
      (entry) => entry !== provider,
    ),
  });
  return { provider, pendingRebuild: true };
}
