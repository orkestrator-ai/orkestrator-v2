import { HOME_STATUS_READS } from "./home-status.js";
import { CREDENTIAL_HUMAN_ONLY_COMMANDS } from "@orkestrator/protocol/contract/domains/config";
import { GITHUB_ANY_REPOSITORY_WRITE_COMMANDS } from "@orkestrator/protocol/contract/domains/pull-requests";
import { StorageService } from "../storage/service.js";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type {
  ControlMcpCredentialPolicy,
  ControlMcpCredentialSummary,
} from "@orkestrator/protocol/control-mcp";
import {
  coordinatorRuntimeId,
  ORKESTRATOR_WORKSPACE_ID,
  readCoordinatorMachineFilter,
} from "@orkestrator/protocol/coordinator";
import { mergeSteeredIntoTurn } from "../merge-requests.js";
import { AgentVoiceChats, type AgentVoiceChatHost } from "../agent-voice-chats.js";
import { ConfirmTokens } from "./confirm.js";
import {
  ControlMcpCredentialStore,
  DEFAULT_CONTROL_MCP_CREDENTIAL_ID,
  writeControlMcpDescriptor,
  type CreateControlMcpCredentialInput,
  type StoredControlMcpCredential,
} from "./credentials.js";
import type { ControlMcpCaller } from "./caller.js";
import { createNodeTargets } from "./nodes.js";
import { controlMcpAuthority } from "../public-api/index.js";
import {
  COORDINATOR_CAPABILITIES,
  HOME_CAPABILITIES,
  coordinatorToolGranted,
  coordinatorRoleCapabilities,
  createControlMcp,
  RETIRED_COORDINATOR_TOOLS,
  type CoordinatorControlScope,
} from "./tools.js";
import type { CoordinatorArtifacts } from "./coordinator-artifacts.js";
import type { TranscriptArtifactToolHost } from "../transcript-artifacts/index.js";
import { CoordinatorPollTracker } from "./poll-guard.js";
import { isRecord, type JsonRecord } from "./tool-support.js";
import { DEFAULT_CONTROL_MCP_PORT } from "../../fixed-ports.js";
import type { ControlMcpInvoker, InvokeOptions } from "../control-shared-actions.js";
import {
  callToolInProcess,
  listToolsInProcess,
  type InProcessToolInfo,
  type InProcessToolResult,
} from "../mcp-in-process.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { missingEnvironmentMessage } from "../missing-environment.js";

const log = createLogger("control-mcp");

const CONTROL_MCP_PATH = "/mcp";
const CONTROL_MCP_DESCRIPTOR = "control-mcp.json";
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_COORDINATOR_CREDENTIALS = 512;

/**
 * The only backend commands an Orkestrator home credential reaches, per
 * capability: the home-folder tools (`home-tools.ts`) and the visible project
 * directory with its status reads (`home-projects.ts`, `home-status.ts`).
 * Writes are confined to the main's delegations, which the backend checks
 * against the credential's own conversation and mailbox incarnation
 * (`registry-home-delegation.ts`). The status reads take other projects' ids,
 * which the status tool supplies only from the freshly filtered directory.
 */
const HOME_CAPABILITY_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  home: [
    "list_nodes",
    "get_node_status",
    "get_backend_profile",
    "read_orkestrator_home",
    "show_coordinator_images",
  ],
  "home-projects": [
    "get_node_status",
    "get_portal_layout",
    "get_node_summaries",
    "get_projects",
    "get_backend_profile",
    "list_waiting_on_user",
    ...HOME_STATUS_READS,
  ],
  "home-delegation": [
    "delegate_home_project_work",
    "list_home_project_work",
    "answer_home_project_question",
    "ack_home_project_update",
    "ask_home_project_status",
    "get_home_status_update",
    "get_home_agent_access",
  ],
};
/** What the status and waiting tools ask a connected node for, through `invoke_on_node`. */
const HOME_ROUTED_READS: ReadonlySet<string> = new Set([
  "get_projects",
  "list_waiting_on_user",
  ...HOME_STATUS_READS,
]);

/**
 * What a project coordinator's tools can never reach, whatever its
 * capabilities. The user-only part is described to Orkestrator by `USER_ONLY`
 * in `coordinator/agent-access.ts`.
 */
export const COORDINATOR_DENIED_COMMANDS: ReadonlySet<string> = new Set([
  // Home delegation is Orkestrator's main's alone (HOME_CAPABILITY_COMMANDS).
  "delegate_home_project_work",
  "deliver_home_project_work",
  "deliver_home_project_answer",
  "answer_home_project_question",
  "list_home_project_work",
  "ack_home_project_update",
  // Status questions and the fleet's waiting list likewise. A project
  // coordinator only answers one (`answer_home_status_question`).
  "ask_home_project_status",
  "deliver_home_status_question",
  "get_home_status_targets",
  "get_home_status_update",
  "list_waiting_on_user",
  "get_home_agent_access",
  "read_agent_access",
  "read_orkestrator_home",
  // Settings and the project's settings are the user's, the origin check's
  // above all.
  "update_global_config",
  "patch_global_config",
  "update_repository_config",
  "patch_repository_settings",
  "remove_project",
  "start_git_workflow",
  "get_git_workflow",
  "start_project_removal",
  "get_project_removal",
  "create_complete_ticket",
  "get_ticket_operation",
  "launch_ticket_build",
  "merge_environment_pr",
  // Arming auto-merge is merge authority by another name.
  "set_environment_auto_merge",
  "delete_environment",
  "write_file",
  "move_file",
  // Only the user approves a request; a coordinator only creates one.
  "resolve_node_action_request",
  // Runs only from the user's approval of an `apply-root-changes` request.
  "apply_project_root_changes",
  "apply_controller_root_patch",
  // Run only from the user's approval of an `update-agents-md` request.
  "open_project_agents_md_pr",
  "merge_project_agents_md_pr",
  // Run only from the user's approval of an `answer-worker-question`
  // request; a coordinator never answers a worker's interaction itself.
  "answer_project_worker_question",
  "answer_controller_worker_question",
  // Reached only through `answer_coordinator_worker_plan`, which checks
  // that this coordinator started the work.
  "answer_controller_worker_plan",
  "resolve_native_agent_interaction",
  // Runs only from the user's approval of a `message-project-home` request.
  "send_approved_project_home_message",
  // A coordinator names its attachments; only the backend's own send
  // commands write them for a recipient.
  "prepare_node_mail_attachments",
  "place_node_mail_attachments",
  // Pictures are shown through `show_coordinator_images` only, which checks
  // where a file may come from.
  "read_node_image",
  // Setup commands run on the host; only the user approves them.
  "approve_environment_setup",
  "approve_project_setup_commands",
  "approve_setup_commands_on_nodes",
  // Agent credentials: only a person grants access to a secret or
  // stores one (docs/architecture/agent-credentials.md).
  ...CREDENTIAL_HUMAN_ONLY_COMMANDS,
  // Remote shells: only the user sets the policy or answers a request,
  // and only the command node's own service speaks to a target.
  "manage_remote_access",
  "remote_shell_exchange",
  // Ends what the other machine's user trusted, so only the user starts it.
  "repair_node_link",
  // What the user has yet to be told is theirs to take.
  "take_node_link_repair_notice",
  // A coordinator saves its project's notes only through
  // `save_coordinator_project_notes`, which checks who asked.
  "commit_project_notes",
  "save_project_notes",
  "restore_project_notes_version",
  "dismiss_project_notes_conflict",
  // The pull request viewer's writes name any owner/repo. A
  // coordinator changes GitHub only through the project-bound
  // commands behind github_write (coordinator.md, "GitHub").
  ...GITHUB_ANY_REPOSITORY_WRITE_COMMANDS,
]);

export function homeCommandGranted(
  capabilities: readonly string[],
  command: string,
  args: Record<string, unknown>,
): boolean {
  if (command === "invoke_on_node")
    return capabilities.includes("home-projects") && HOME_ROUTED_READS.has(String(args.command));
  return Object.entries(HOME_CAPABILITY_COMMANDS).some(
    ([capability, commands]) => capabilities.includes(capability) && commands.includes(command),
  );
}

export type ControlMcpInfo = {
  url: string;
  descriptorFile: string;
};

export type ControlMcpSettings = {
  enabled: boolean;
  running: boolean;
  url: string;
  /** The `default` credential's token, for clients set up before named credentials. */
  token: string;
  error: string | null;
  /** Every operator credential, with its token so Copy setup works. */
  credentials: ControlMcpCredentialSummary[];
};

export type ControlMcpServerOptions = {
  bindAddress?: string;
  port?: number;
  /** Backoff for re-binding a fixed port another process holds; tests shorten it. */
  retry?: { initialDelayMs: number; maxDelayMs: number };
  /**
   * Writes one agent voice chat reply: the backend's one-shot replier
   * (`agent-voice-chat-replies.ts`), or a script in tests. Omitted: every
   * reply fails as unavailable.
   */
  agentVoiceChatReply?: AgentVoiceChatHost["reply"];
  /** The transcript artifact service; omitted or null: coordinators have no artifact tools. */
  artifactTools?: () => TranscriptArtifactToolHost | null;
};

/** What `backend-instance.json` publishes about the Control MCP. */
export type ControlMcpEndpointState = {
  running: boolean;
  /** The listener when running; the fixed URL it keeps retrying otherwise. */
  url?: string;
};

const DEFAULT_BIND_RETRY = { initialDelayMs: 5_000, maxDelayMs: 5 * 60_000 };

export type CoordinatorControlConnection = {
  url: string;
  token: string;
};

export type { ControlMcpInvoker } from "../control-shared-actions.js";
export type { CoordinatorControlScope } from "./tools.js";
export { readControlMcpDescriptor } from "./credentials.js";

function configuredControlMcpPort(): number {
  const configured = process.env.ORKESTRATOR_CONTROL_MCP_PORT?.trim();
  if (!configured) return DEFAULT_CONTROL_MCP_PORT;
  if (!/^\d+$/.test(configured)) throw new Error("ORKESTRATOR_CONTROL_MCP_PORT is invalid");
  const port = Number(configured);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new Error("ORKESTRATOR_CONTROL_MCP_PORT is invalid");
  }
  return port;
}

/**
 * The port a backend asks for instead of the configured one, or undefined.
 *
 * Only the backend of the platform default data directory (the installed app)
 * owns the fixed port. The test runner, every agent-test backend (fixtures,
 * dev profiles, qualification services, headless backends an agent starts) and
 * every backend of another data directory (`mise run dev`, a second service,
 * a hand-started `serve`) take an ephemeral one, so none of them can hold the
 * user's port: a forgotten qualification service once kept it for hours and
 * the desktop came up without a control MCP. An explicit
 * ORKESTRATOR_CONTROL_MCP_PORT still wins outside the test runner.
 */
export function controlMcpPortOverride(
  runtimeFlavor: "production" | "development" | "agent-test" | undefined,
  env: NodeJS.ProcessEnv,
  defaultDataDir = true,
): 0 | undefined {
  if (env.NODE_ENV === "test") return 0;
  if (env.ORKESTRATOR_CONTROL_MCP_PORT?.trim()) return undefined;
  if (runtimeFlavor === "agent-test" || !defaultDataDir) return 0;
  return undefined;
}

/** Bun and Node both report a taken port as EADDRINUSE; Bun's message names the port. */
function isAddressInUse(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    (error as NodeJS.ErrnoException).code === "EADDRINUSE" ||
    /\bport \d+ in use\b/i.test(error.message)
  );
}

function bearerToken(request: IncomingMessage): string | null {
  const authorization = request.headers.authorization;
  if (!authorization || Array.isArray(authorization)) return null;
  const match = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(authorization);
  return match?.[1] ?? null;
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const raw of request) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    bytes += chunk.byteLength;
    if (bytes > MAX_REQUEST_BYTES) {
      request.resume();
      throw new Error("Control MCP request body is too large");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
  } catch {
    throw new Error("Control MCP request body must be valid JSON");
  }
}

function jsonResponse(response: ServerResponse, status: number, body: JsonRecord): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}

export class ControlMcpServer {
  private server: Server | null = null;
  private readonly credentials = new ControlMcpCredentialStore(() => this.persistCredentials());
  private credentialsLoaded = false;
  /** Per process: a restart invalidates outstanding confirm tokens. */
  private readonly confirmTokens = new ConfirmTokens();
  /** Per listener run, in memory only: stop() ends every agent voice chat. */
  private agentVoiceChats = new AgentVoiceChats();
  private readonly voiceStorage: StorageService;
  private readonly agentVoiceChatReply: AgentVoiceChatHost["reply"];
  private readonly artifactTools: () => TranscriptArtifactToolHost | null;
  private info: ControlMcpInfo | null = null;
  private startError: string | null = null;
  private lifecycle: Promise<void> = Promise.resolve();
  private readonly bindAddress: string;
  private readonly port: number;
  private readonly bindRetry: { initialDelayMs: number; maxDelayMs: number };
  /** Set by start(), cleared by stop(): whether a lost bind should be retried. */
  private wanted = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs: number;
  private readonly stateListeners = new Set<() => void>();
  /**
   * Live for as long as the bridge holding the token: it is revoked when that
   * process exits, its conversation closes or its project is removed, and every
   * request revalidates the scope. A clock would add nothing but a dead token
   * in a bridge that sat idle past it, which can never be given a new one.
   */
  private readonly coordinatorCredentials = new Map<string, { scope: CoordinatorControlScope }>();
  /** Repeated-unchanged-read counters, per conversation and question. */
  private readonly coordinatorPolls = new CoordinatorPollTracker();

  constructor(
    private readonly dataDir: string,
    private readonly invoke: ControlMcpInvoker,
    options: ControlMcpServerOptions = {},
  ) {
    this.voiceStorage = new StorageService(dataDir, { snapshots: false });
    this.bindAddress = options.bindAddress ?? "127.0.0.1";
    this.port = options.port ?? configuredControlMcpPort();
    this.bindRetry = options.retry ?? DEFAULT_BIND_RETRY;
    this.retryDelayMs = this.bindRetry.initialDelayMs;
    this.artifactTools = options.artifactTools ?? (() => null);
    this.agentVoiceChatReply =
      options.agentVoiceChatReply ??
      (async () => {
        throw new Error("Agent voice chat replies are unavailable");
      });
  }

  /** Called whenever the listener starts, stops or fails to bind. */
  onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** Null when the Control MCP is disabled. */
  getEndpointState(): ControlMcpEndpointState | null {
    if (process.env.ORKESTRATOR_CONTROL_MCP_DISABLED === "1") return null;
    if (this.server && this.info) return { running: true, url: this.info.url };
    return this.port === 0 ? { running: false } : { running: false, url: this.configuredUrl() };
  }

  getInfo(): ControlMcpInfo | null {
    return this.info;
  }

  getSettings(): ControlMcpSettings {
    const enabled = process.env.ORKESTRATOR_CONTROL_MCP_DISABLED !== "1";
    return {
      enabled,
      running: Boolean(this.server),
      url: this.info?.url ?? this.configuredUrl(),
      token: enabled ? (this.credentials.get(DEFAULT_CONTROL_MCP_CREDENTIAL_ID)?.token ?? "") : "",
      error: this.startError,
      credentials: enabled ? this.credentials.summaries() : [],
    };
  }

  /** Create a named operator credential; its token is returned once here and in settings. */
  async createCredential(input: CreateControlMcpCredentialInput): Promise<ControlMcpSettings> {
    await this.mutateCredentials(() => this.credentials.create(input));
    return this.getSettings();
  }

  /** Replace one credential's token; every other client keeps working. */
  async rotateCredential(credentialId: string): Promise<ControlMcpSettings> {
    await this.mutateCredentials(() => this.credentials.rotate(credentialId));
    return this.getSettings();
  }

  /** Remove one credential; its client is refused from the next request. */
  async revokeCredential(credentialId: string): Promise<ControlMcpSettings> {
    await this.mutateCredentials(() => this.credentials.revoke(credentialId));
    return this.getSettings();
  }

  private async mutateCredentials(change: () => Promise<unknown>): Promise<void> {
    const run = this.lifecycle.then(async () => {
      if (process.env.ORKESTRATOR_CONTROL_MCP_DISABLED === "1") {
        throw new Error("Orkestrator control MCP is disabled");
      }
      // Never write a list that was not read first: that would drop every
      // stored credential.
      if (!this.credentialsLoaded) {
        await this.credentials.load(path.join(this.dataDir, CONTROL_MCP_DESCRIPTOR));
        this.credentialsLoaded = true;
      }
      await change();
    });
    this.lifecycle = run.catch(() => undefined);
    await run;
  }

  issueCoordinatorCredential(scope: CoordinatorControlScope): CoordinatorControlConnection {
    if (!this.server || !this.info || process.env.ORKESTRATOR_CONTROL_MCP_DISABLED === "1") {
      throw new Error("Orkestrator control MCP is disabled or unavailable");
    }
    if (
      scope.capabilities.length === 0 ||
      scope.capabilities.some(
        (capability) =>
          HOME_CAPABILITIES.has(capability) !== (scope.projectId === ORKESTRATOR_WORKSPACE_ID),
      ) ||
      scope.capabilities.some((capability) => !COORDINATOR_CAPABILITIES.has(capability))
    ) {
      throw new Error("Coordinator capabilities are invalid");
    }
    this.revokeCoordinatorCredentials(scope.coordinatorId, scope.conversationId);
    while (this.coordinatorCredentials.size >= MAX_COORDINATOR_CREDENTIALS) {
      const oldest = this.coordinatorCredentials.keys().next().value;
      if (!oldest) break;
      this.coordinatorCredentials.delete(oldest);
    }
    const token = randomBytes(32).toString("base64url");
    this.coordinatorCredentials.set(token, { scope: Object.freeze({ ...scope }) });
    return { url: this.info.url, token };
  }

  revokeCoordinatorCredentials(coordinatorId: string, conversationId?: string): void {
    for (const [token, credential] of this.coordinatorCredentials) {
      const scope = credential.scope;
      if (
        scope.coordinatorId === coordinatorId &&
        (conversationId === undefined || scope.conversationId === conversationId)
      ) {
        this.coordinatorCredentials.delete(token);
      }
    }
    // A conversation that lost its credential is starting over. Carrying its
    // poll history forward would refuse the first read of the next one.
    this.coordinatorPolls.forget(coordinatorId, conversationId);
  }

  /**
   * Bind the listener. A fixed port another process holds is retried with
   * capped backoff until it frees or stop() runs; the first failure still
   * rejects so the caller can log it.
   */
  async start(): Promise<void> {
    this.wanted = true;
    this.clearRetry();
    await this.attemptStart();
  }

  private async attemptStart(): Promise<void> {
    const start = this.lifecycle.then(async () => {
      if (this.server) return;
      const descriptorFile = path.join(this.dataDir, CONTROL_MCP_DESCRIPTOR);
      if (process.env.ORKESTRATOR_CONTROL_MCP_DISABLED === "1") {
        this.startError = null;
        return;
      }
      if (!this.credentialsLoaded) {
        await this.credentials.load(descriptorFile);
        this.credentialsLoaded = true;
      }
      const server = createServer((request, response) => {
        void this.handle(request, response).catch((error: unknown) => {
          if (!response.headersSent) {
            jsonResponse(response, 500, {
              error: error instanceof Error ? error.message : "Control MCP request failed",
            });
          } else {
            response.destroy(error instanceof Error ? error : new Error(String(error)));
          }
        });
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.port, this.bindAddress, () => {
          server.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        throw new Error("Control MCP server did not receive a TCP port");
      }
      this.server = server;
      server.unref();
      this.startError = null;
      this.info = {
        url: `http://${this.bindAddress}:${address.port}${CONTROL_MCP_PATH}`,
        descriptorFile,
      };
      try {
        await this.credentials.flush(true);
      } catch (error) {
        this.server = null;
        this.info = null;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        throw error;
      }
    });
    this.lifecycle = start.catch(() => undefined);
    try {
      await start;
    } catch (error) {
      const retrying = this.wanted && this.port !== 0 && isAddressInUse(error);
      this.startError = retrying
        ? `Port ${this.port} is in use by another process. Orkestrator keeps retrying and starts the local MCP server once the port is free.`
        : error instanceof Error
          ? error.message
          : String(error);
      if (retrying) this.scheduleRetry();
      this.notifyStateChange();
      throw error;
    }
    if (this.retryDelayMs !== this.bindRetry.initialDelayMs) {
      log.info("listener.port-free", { port: this.port });
    }
    this.retryDelayMs = this.bindRetry.initialDelayMs;
    this.notifyStateChange();
  }

  private scheduleRetry(): void {
    if (this.retryTimer) return;
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, this.bindRetry.maxDelayMs);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.wanted) return;
      // A failure reschedules itself and is already recorded in startError.
      void this.attemptStart().catch(() => undefined);
    }, delay);
    this.retryTimer.unref?.();
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryDelayMs = this.bindRetry.initialDelayMs;
  }

  private notifyStateChange(): void {
    for (const listener of this.stateListeners) {
      try {
        listener();
      } catch (error) {
        log.warn("state-listener.failed", { error: formatLogError(error) });
      }
    }
  }

  async stop(): Promise<void> {
    this.wanted = false;
    this.clearRetry();
    const stop = this.lifecycle.then(async () => {
      const server = this.server;
      this.server = null;
      this.coordinatorCredentials.clear();
      this.voiceStorage.close();
      this.agentVoiceChats.dispose();
      this.agentVoiceChats = new AgentVoiceChats();
      try {
        if (server) {
          await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
            server.closeAllConnections?.();
          });
        }
        await this.credentials.dispose();
      } finally {
        this.info = null;
      }
    });
    this.lifecycle = stop.catch(() => undefined);
    try {
      await stop;
    } finally {
      this.notifyStateChange();
    }
  }

  /** Rotate the `default` credential (the original single token). */
  async rotateToken(): Promise<ControlMcpSettings> {
    return this.rotateCredential(DEFAULT_CONTROL_MCP_CREDENTIAL_ID);
  }

  private configuredUrl(): string {
    const port = this.port === 0 ? "<dynamic>" : String(this.port);
    return `http://${this.bindAddress}:${port}${CONTROL_MCP_PATH}`;
  }

  private async persistCredentials(): Promise<void> {
    await writeControlMcpDescriptor(
      this.info?.descriptorFile ?? path.join(this.dataDir, CONTROL_MCP_DESCRIPTOR),
      {
        version: 2,
        url: this.info?.url ?? this.configuredUrl(),
        pid: process.pid,
        credentials: [...this.credentials.list()],
      },
    );
  }

  private operatorCaller(
    credential: StoredControlMcpCredential,
    messagingEnabled: boolean,
  ): ControlMcpCaller {
    return {
      credential,
      profile: credential.profile,
      authority: controlMcpAuthority(credential.id),
      invoke: this.invoke,
      confirmTokens: this.confirmTokens,
      agentVoiceChats: {
        chats: this.agentVoiceChats,
        reply: this.agentVoiceChatReply,
        bindInterrupt: (input) => this.voiceStorage.publicOperations.bindVoiceInterrupt(input),
      },
      messagingEnabled,
    };
  }

  /**
   * Revalidates a coordinator scope against the stored workspace and returns
   * the command invoker its tools run through: every project, environment
   * and command it names is checked at this boundary.
   */
  private async coordinatorInvoker(coordinatorScope: CoordinatorControlScope): Promise<
    | {
        ok: true;
        invoke: ControlMcpInvoker;
        scope: CoordinatorControlScope;
        /** The revalidated conversation's tab. */
        tabId?: string;
      }
    | { ok: false; status: 401 | 409; error: string }
  > {
    const snapshot = await this.invoke<unknown>("get_project_coordinator", {
      projectId: coordinatorScope.projectId,
    });
    const workspace =
      isRecord(snapshot) && isRecord(snapshot.workspace) ? snapshot.workspace : null;
    const conversations =
      workspace && Array.isArray(workspace.conversations) ? workspace.conversations : [];
    const conversation = conversations.find(
      (item) => isRecord(item) && item.id === coordinatorScope.conversationId,
    );
    if (
      !workspace ||
      workspace.id !== coordinatorScope.coordinatorId ||
      (workspace.projectId === ORKESTRATOR_WORKSPACE_ID) !==
        (coordinatorScope.projectId === ORKESTRATOR_WORKSPACE_ID) ||
      !isRecord(conversation) ||
      conversation.closedAt !== undefined ||
      // A converted conversation retains its mailbox and session, but an
      // in-flight bridge start may still carry its old main capabilities.
      (coordinatorScope.projectId !== ORKESTRATOR_WORKSPACE_ID &&
        conversation.role === "side" &&
        coordinatorScope.capabilities.some(
          (capability) => !coordinatorRoleCapabilities("side").includes(capability),
        )) ||
      conversation.mailboxIncarnationId !== coordinatorScope.mailboxIncarnationId
    ) {
      return { ok: false, status: 401, error: "Coordinator credential is no longer valid" };
    }
    if (workspace.lifecycleState !== "ready") {
      return { ok: false, status: 409, error: "Coordinator is paused or unavailable" };
    }
    // This conversation's own bridge failed to start. Only its credential is
    // refused; the main and every other conversation keep theirs.
    if (typeof conversation.startupError === "string" && conversation.startupError) {
      return { ok: false, status: 409, error: "This coordinator conversation could not start" };
    }
    const invoke: ControlMcpInvoker = async <T>(
      command: string,
      args: Record<string, unknown> = {},
      options?: InvokeOptions,
    ) => {
      if (coordinatorScope.projectId === ORKESTRATOR_WORKSPACE_ID) {
        if (!homeCommandGranted(coordinatorScope.capabilities, command, args))
          // Home has no project of its own, so any project it names is another's.
          throw new Error(
            typeof args.projectId === "string"
              ? "Coordinator credential cannot access another project"
              : "Coordinator capability denied",
          );
        return this.invoke<T>(command, args, options);
      }
      const projectId = typeof args.projectId === "string" ? args.projectId : undefined;
      if (projectId && projectId !== coordinatorScope.projectId) {
        throw new Error("Coordinator credential cannot access another project");
      }
      if (typeof args.environmentId === "string") {
        const ownRuntime = coordinatorRuntimeId(
          coordinatorScope.coordinatorId,
          coordinatorScope.conversationId,
        );
        if (args.environmentId !== ownRuntime) {
          const target =
            typeof args.nodeId === "string"
              ? await createNodeTargets(this.invoke, coordinatorScope).targetOrSelf(args.nodeId)
              : null;
          const environment = target
            ? await target.environment(args.environmentId)
            : await this.invoke<unknown>("get_environment", {
                environmentId: args.environmentId,
              });
          if (
            !isRecord(environment) ||
            environment.projectId !== (target?.projectId ?? coordinatorScope.projectId)
          ) {
            throw new Error(
              missingEnvironmentMessage(
                args.environmentId,
                target ? { nodeId: target.nodeId, name: target.nodeName } : undefined,
              ),
            );
          }
          // The project home runs writable sessions in the checkout the
          // coordinator may only read. Delegating to it would bypass that
          // boundary, so it is never a worker.
          if (environment.projectHome === true) {
            throw new Error("Coordinator credential cannot act on the project checkout");
          }
        }
      }
      if (COORDINATOR_DENIED_COMMANDS.has(command))
        throw new Error("Coordinator capability denied");
      // A command routed to a connected node is held to the same list, so a
      // denied command cannot reach a leaf by being wrapped.
      if (
        command === "invoke_on_node" &&
        COORDINATOR_DENIED_COMMANDS.has(String(args.command ?? ""))
      )
        throw new Error("Coordinator capability denied");
      return this.invoke<T>(command, args, options);
    };
    if (coordinatorScope.projectId === ORKESTRATOR_WORKSPACE_ID) {
      // A side conversation reads home folders only; the project directory
      // and delegation are the main's, including for a credential issued
      // before a conversion.
      if (
        conversation.role !== "main" &&
        (coordinatorScope.capabilities.includes("home-projects") ||
          coordinatorScope.capabilities.includes("home-delegation"))
      )
        return {
          ok: false,
          status: 401,
          error: "Home directory tools require the main conversation",
        };
      return {
        ok: true,
        invoke,
        scope: {
          ...coordinatorScope,
          homeMachineFilter: readCoordinatorMachineFilter(conversation.homeMachineFilter),
        },
      };
    }
    return {
      ok: true,
      invoke,
      scope: {
        ...coordinatorScope,
        // A scheduled fire stands for the turn that set it, not the newest one.
        ...(isRecord(conversation.statusTurn) && !coordinatorScope.turnOrigin
          ? {
              statusTurn: true as const,
              ...(mergeSteeredIntoTurn(conversation) ? { mergeSteered: true as const } : {}),
            }
          : {}),
      },
      ...(typeof conversation.tabId === "string" && conversation.tabId
        ? { tabId: conversation.tabId }
        : {}),
    };
  }

  private coordinatorServer(coordinatorScope: CoordinatorControlScope, invoke: ControlMcpInvoker) {
    return () => createControlMcp(invoke, coordinatorScope, undefined, undefined);
  }

  /**
   * Runs one coordinator tool in-process for a scheduled job, through the
   * same scope revalidation, capability check and command boundary as an
   * HTTP request with that coordinator's credential.
   */
  async callCoordinatorTool(
    coordinatorScope: CoordinatorControlScope,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<InProcessToolResult> {
    const replacement = RETIRED_COORDINATOR_TOOLS.get(tool);
    if (replacement) {
      return {
        isError: true,
        text: `capability-denied: ${tool} was removed from the coordinator's tools; use ${replacement} instead`,
      };
    }
    if (!coordinatorToolGranted(coordinatorScope, tool)) {
      return { isError: true, text: "capability-denied: Coordinator capability denied" };
    }
    const checked = await this.coordinatorInvoker(coordinatorScope);
    if (!checked.ok)
      return {
        isError: true,
        text: `${checked.status === 409 ? "owner-unavailable" : "capability-denied"}: ${checked.error}`,
      };
    return callToolInProcess(this.coordinatorServer(checked.scope, checked.invoke), tool, args);
  }

  /** The tools a coordinator scope lists, as its own `tools/list` would. */
  async listCoordinatorTools(
    coordinatorScope: CoordinatorControlScope,
  ): Promise<InProcessToolInfo[]> {
    const checked = await this.coordinatorInvoker(coordinatorScope);
    if (!checked.ok) throw new Error(checked.error);
    return listToolsInProcess(this.coordinatorServer(checked.scope, checked.invoke));
  }

  /** The policy of one operator credential, or null once it is revoked. */
  credentialPolicy(credentialId: string): ControlMcpCredentialPolicy | null {
    const credential = this.credentials.get(credentialId);
    return credential
      ? {
          id: credential.id,
          profile: credential.profile,
          capabilities: credential.capabilities,
          deniedActions: credential.deniedActions,
        }
      : null;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://control-mcp.invalid");
    if (url.pathname !== CONTROL_MCP_PATH) {
      jsonResponse(response, 404, { error: "Not found" });
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST", "cache-control": "no-store" });
      response.end();
      return;
    }
    const presentedToken = bearerToken(request);
    let coordinatorScope = presentedToken
      ? this.coordinatorCredentials.get(presentedToken)?.scope
      : undefined;
    const operatorCredential = coordinatorScope
      ? null
      : this.credentials.authenticate(presentedToken);
    if (!operatorCredential && !coordinatorScope) {
      response.setHeader("www-authenticate", 'Bearer realm="orkestrator-control"');
      jsonResponse(response, 401, { error: "Invalid control MCP credential" });
      return;
    }
    let body: unknown;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      jsonResponse(response, 400, {
        error: error instanceof Error ? error.message : "Invalid request body",
      });
      return;
    }
    let scopedInvoke: ControlMcpInvoker = this.invoke;
    let artifacts: CoordinatorArtifacts | undefined;
    if (coordinatorScope) {
      const checked = await this.coordinatorInvoker(coordinatorScope);
      if (!checked.ok) {
        if (checked.status === 401) this.coordinatorCredentials.delete(presentedToken!);
        jsonResponse(response, checked.status, { error: checked.error });
        return;
      }
      const messages = Array.isArray(body) ? body : [body];
      for (const message of messages) {
        if (!isRecord(message) || message.method !== "tools/call") continue;
        const requestedTool = isRecord(message.params) ? message.params.name : undefined;
        if (
          typeof requestedTool !== "string" ||
          !coordinatorToolGranted(coordinatorScope, requestedTool)
        ) {
          jsonResponse(response, 403, { error: "Coordinator capability denied" });
          return;
        }
      }
      scopedInvoke = checked.invoke;
      coordinatorScope = checked.scope;
      const host = checked.tabId ? this.artifactTools() : null;
      if (host && checked.tabId) artifacts = { host, tabId: checked.tabId };
    }
    const pollGuard = coordinatorScope ? this.coordinatorPolls.guard(coordinatorScope) : undefined;
    if (operatorCredential) this.credentials.markUsed(operatorCredential.id);
    const handler = createMcpHandler(
      () =>
        createControlMcp(
          scopedInvoke,
          coordinatorScope,
          pollGuard,
          operatorCredential
            ? (messagingEnabled) => this.operatorCaller(operatorCredential, messagingEnabled)
            : undefined,
          artifacts,
        ),
      { legacy: "stateless" },
    );
    try {
      await toNodeHandler(handler)(request, response, body);
    } finally {
      await handler.close().catch(() => undefined);
    }
  }
}
