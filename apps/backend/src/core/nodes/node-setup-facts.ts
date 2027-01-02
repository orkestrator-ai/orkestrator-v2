import type {
  NodeImageState,
  NodeRunKind,
  NodeSetup,
  NodeSetupSignIn,
  NodeSetupTool,
  NodeSignInState,
  NodeToolState,
} from "@orkestrator/protocol/contract/domains/nodes";
import { AGENT_PLATFORMS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type {
  HostImageStatus,
  HostMaintenanceSnapshot,
  HostRestartImpact,
  HostTask,
  HostToolStatus,
} from "@orkestrator/protocol/host-maintenance";

import { scrubDiagnostic } from "./node-log.js";

/**
 * The setup part of `get_node_diagnostics`, put together from facts that were
 * read one by one: by the machine itself (`core/node-setup.ts`), or by a command
 * node from an older machine's ordinary commands (`control-mcp/node-setup-read.ts`).
 * A fact left `undefined` could not be read, and is listed as unknown.
 *
 * Nothing a command printed gets in here: a task's error becomes one of a few
 * fixed causes, and the remaining texts are Orkestrator's own, without paths.
 */
export interface NodeSetupFacts {
  run?: { kind: NodeRunKind; unit?: string | null; startedAt?: string | null };
  /** The machine's own system, for the restart command. */
  platform?: NodeJS.Platform;
  /** Undefined lists every provider and says which are enabled is unknown. */
  enabled?: readonly AgentPlatform[];
  tools?: readonly HostToolStatus[];
  signIns: Partial<Record<AgentPlatform, NodeSetupSignIn>>;
  github?: { credential?: "gh" | "token"; signIn?: NodeSetupSignIn };
  maintenance?: Pick<HostMaintenanceSnapshot, "job" | "tasks">;
  /** `null`: Docker is not reachable on that machine. */
  image?: HostImageStatus | null;
  impact?: HostRestartImpact;
}

const UNKNOWN_SIGN_IN: NodeSetupSignIn = { state: "unknown", checkedAt: null };

/** The managed tool a platform runs; Cursor's agent is part of Orkestrator. */
const PLATFORM_TOOLS: Readonly<Record<AgentPlatform, string | null>> = {
  claude: "claude",
  codex: "codex",
  cursor: null,
  grok: "grok",
  opencode: "opencode2",
  pi: "pi",
  antigravity: "antigravity",
};

export function signIn(
  state: NodeSignInState,
  checkedAt: string | null = null,
  note?: string,
): NodeSetupSignIn {
  return { state, checkedAt, ...(note ? { note } : {}) };
}

/** One line of Orkestrator's own text, without credentials, paths or addresses. */
export function plainText(text: string): string {
  return scrubDiagnostic(text.split(/[\r\n]/, 1)[0]!)
    .replace(/(^|[\s"'`(=,:])~?\/(?!\/)[^\s"'`),]+/g, "$1[path]")
    .replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g, "[address]")
    .trim();
}

const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
const versionOf = (value: string | null | undefined) =>
  value && VERSION.test(value) ? value : null;

/**
 * Why a task failed, in fixed words. Its stored error can be what `docker`,
 * `tar` or another command printed, so that text itself is never repeated.
 */
const FAILURE_CAUSES: ReadonlyArray<readonly [RegExp, string]> = [
  [/no space left|\bENOSPC\b|disk quota/i, "The disk is full."],
  [/backend restarted before/i, "Orkestrator restarted before this finished. Start it again."],
  [/host restarted on|went back to|rolled back/i, "The new version did not stay running."],
  [
    /app restarted (?:before|without)/i,
    "Orkestrator restarted, but the update had not been installed.",
  ],
  [/update helper stopped/i, "The update helper stopped before it reported a result."],
  [
    /cannot connect to the docker daemon|docker daemon|docker\.sock/i,
    "Docker is not running or cannot be reached.",
  ],
  [/checksum|digest|sha-?256|signature/i, "The downloaded file failed its integrity check."],
  [/is not usable by this backend/i, "The downloaded image does not fit this Orkestrator version."],
  [/manifest unknown|not found|\bENOENT\b|HTTP 404/i, "Something it needed was not found."],
  [/\bEACCES\b|\bEPERM\b|permission denied|denied|unauthorized/i, "Access was refused."],
  [/tim(?:ed|e) ?out|\bETIMEDOUT\b/i, "It took too long and was stopped."],
  [
    /\bENOTFOUND\b|\bEAI_AGAIN\b|\bECONN\w+|fetch failed|network|no such host|could not resolve|unable to connect|tls|certificate/i,
    "The network connection failed.",
  ],
  [/unsupported (?:platform|architecture)/i, "It is not available for this kind of machine."],
];

export function taskFailure(error: string | null): string | null {
  if (error === null) return null;
  const known = FAILURE_CAUSES.find(([pattern]) => pattern.test(error))?.[1];
  const http = /\bHTTP (\d{3})\b/.exec(error)?.[1];
  if (http) return `The server answered HTTP ${http}.${known ? ` ${known}` : ""}`;
  return known ?? "The cause is not one of the known ones. Settings shows the full message.";
}

/** How to restart Orkestrator, as an instruction for someone at that machine. */
export function restartInstruction(
  kind: NodeRunKind,
  unit: string | null,
  platform: NodeJS.Platform | undefined,
): string {
  const systemd = (name: string) => `systemctl --user restart ${name}`;
  const launchd = (name: string) => `launchctl kickstart -k gui/$(id -u)/${name}`;
  switch (kind) {
    case "desktop":
      return "Quit the Orkestrator app on that machine and open it again.";
    case "service":
      if (unit) return `Run: ${platform === "darwin" ? launchd(unit) : systemd(unit)}`;
      return `Run on Linux: ${systemd("orkestrator-backend.service")}. On macOS: ${launchd("ai.orkestrator.backend")}. With its own data folder the name has a suffix; orkestrator service status shows it.`;
    case "portable":
      return "On the computer that runs its container: ork-worker stop, then ork-worker.";
    case "manual":
      return "It was started by hand: stop that process and start it again with the same command.";
  }
}

function toolOf(name: string | null, tools: readonly HostToolStatus[] | undefined): NodeSetupTool {
  const answer = (state: NodeToolState, version: string | null, pinned: string | null) => ({
    state,
    version,
    pinnedVersion: pinned,
  });
  if (name === null) return answer("built-in", null, null);
  const tool = tools?.find((entry) => entry.name === name);
  if (!tool) return answer("unknown", null, null);
  const state = (["managed", "path", "missing"] as const).find((value) => value === tool.source);
  return answer(
    state ?? "unknown",
    versionOf(tool.installedVersion),
    versionOf(tool.pinnedVersion),
  );
}

const time = (value: string | null | undefined) =>
  value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const word = (value: string) => (/^[a-z][a-z0-9-]{0,63}$/.test(value) ? value : "unknown");

function tasksOf(maintenance: NonNullable<NodeSetupFacts["maintenance"]>): NodeSetup["tasks"] {
  const tasks = Object.values(maintenance.tasks ?? {})
    .filter((task): task is HostTask => Boolean(task))
    .map((task) => ({
      kind: word(task.kind),
      state: word(task.state),
      stage: task.state === "running" && task.stage ? plainText(task.stage) : null,
      error: taskFailure(task.error),
      version: versionOf(typeof task.result?.version === "string" ? task.result.version : null),
      startedAt: time(task.startedAt) ?? "",
      completedAt: time(task.completedAt),
      ...(task.result?.restartRequired === true ? { needsRestart: true } : {}),
    }));
  const job = maintenance.job;
  if (job) {
    tasks.push({
      kind: "orkestrator-update",
      state: word(job.state),
      stage: null,
      error: taskFailure(job.error),
      version: versionOf(job.targetVersion ?? job.requestedVersion),
      startedAt: time(job.requestedAt) ?? "",
      completedAt: time(job.completedAt),
    });
  }
  return tasks.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function imageOf(image: HostImageStatus | null | undefined): NodeSetup["image"] {
  const state: NodeImageState =
    image === undefined
      ? "unknown"
      : image === null
        ? "no-docker"
        : !image.present
          ? "missing"
          : image.compatible === false
            ? "incompatible"
            : image.olderThanBackend
              ? "outdated"
              : "ready";
  return {
    state,
    name: image?.name ? plainText(image.name) : null,
    builtForVersion: versionOf(image?.builtForVersion),
    olderThanBackend: image?.olderThanBackend ?? null,
    outdatedEnvironments: image ? image.outdatedEnvironments.length : null,
  };
}

export function composeNodeSetup(facts: NodeSetupFacts): NodeSetup {
  const { run, maintenance, impact } = facts;
  const detachedShells = Math.min(impact?.containerTerminals ?? 0, impact?.terminals ?? 0);
  const unit = run?.unit ?? null;
  const platforms = facts.enabled ?? AGENT_PLATFORMS;
  const github = facts.github?.signIn ?? UNKNOWN_SIGN_IN;
  const providers = platforms.map((platform) => ({
    platform,
    tool: toolOf(PLATFORM_TOOLS[platform], facts.tools),
    signIn: facts.signIns[platform] ?? UNKNOWN_SIGN_IN,
  }));
  const unknown = [
    ...(run ? [] : ["how it runs", "how to restart it"]),
    ...(run?.kind === "service" && !unit ? ["service name"] : []),
    ...(run?.startedAt ? [] : ["running since"]),
    ...(facts.enabled ? [] : ["which providers are enabled"]),
    ...(facts.tools ? [] : ["tools"]),
    ...providers
      .filter((entry) => entry.signIn.state === "unknown")
      .map((entry) => `${entry.platform} sign-in`),
    ...(github.state === "unknown" ? ["github sign-in"] : []),
    ...(maintenance ? [] : ["install and update tasks"]),
    ...(facts.image === undefined ? ["container image"] : []),
    ...(impact ? [] : ["what a restart would interrupt"]),
  ];
  return {
    run: {
      kind: run?.kind ?? null,
      unit,
      startedAt: time(run?.startedAt),
      restart: run ? restartInstruction(run.kind, unit, facts.platform) : null,
    },
    providers,
    github: {
      credential: facts.github?.credential ?? null,
      tool: toolOf("gh", facts.tools),
      signIn: github,
    },
    tasks: maintenance ? tasksOf(maintenance) : null,
    image: imageOf(facts.image),
    restartInterrupts: impact
      ? {
          workingAgents: impact.workingAgents,
          waitingAgents: impact.waitingAgents,
          unknownAgents: impact.unknownAgents ?? 0,
          activePipelines: impact.activePipelines,
          hostShellsEnded: impact.terminals - detachedShells,
          containerShellsDetached: detachedShells,
          hostServers: impact.hostServers,
        }
      : null,
    unknown,
  };
}
