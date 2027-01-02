import { NODE_DIAGNOSTICS_WIRE_BYTES } from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";
import {
  BRIDGE_AUTHORITY_HEADER,
  signBridgeRequest,
  type BridgeAuthorityKeyPair,
} from "@orkestrator/protocol/node/bridge-authority";
import { SHELL_TARGET } from "./remote-access-authority.js";
import {
  isLinkRefusal,
  LINK_HEADER,
  LINK_STABLE_HEADER,
  linkProofDigest,
  leavesLinkUntested,
  readableDiagnostics,
  withholdsForLink,
} from "./diagnostics-link.js";
import { WorkerGitHubSync } from "./worker-github.js";
import { assertPortableDispatch, workerSession } from "../portable-worker.js";
import {
  BACKEND_CAPABILITIES,
  domainRange,
  hasBackendCapability,
  type BackendHello,
  CODED_INVOKE_BODY_MIN_BYTES,
  codedInvokeBodyWorthSending,
} from "@orkestrator/protocol/backend-profile";
import {
  buildInvokeEnvelope,
  type AnyCommandDef,
  type EncodedArgsOf,
  type EncodedResultOf,
} from "@orkestrator/protocol/contract/command";
import type { InvokeEnvelope } from "@orkestrator/protocol/contract/envelope";
import { fromWire } from "@orkestrator/protocol/contract/errors";
import {
  CONTROLLER_HEADER,
  SHELL_KEY_HEADER,
  NodeRefusalError,
  orderedNodeRoutes,
  parseNodeRefusal,
  type AttachControllerResult,
  type NodeAttachmentState,
  type NodeConnectionState,
  type NodeConnectionView,
  type NodeMode,
  type NodeRecord,
  type NodeRoute,
} from "@orkestrator/protocol/command-nodes";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  checkBackendRoute,
  isConnectionCheckError,
} from "@orkestrator/protocol/node/node-link/backend-hello";
import {
  classifyRouteFailure,
  openRoute,
  sanitizeDiagnostic,
  type OpenedRoute,
  type SshTunnelProvider,
} from "@orkestrator/protocol/node/node-link/routes";
import { ReconnectBackoff } from "@orkestrator/protocol/reconnect-backoff";

import { isLocalNetworkHost, type RelayTarget } from "./node-relay.js";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const gzipAsync = promisify(gzip);

/**
 * The gzip form of an invoke body for a node that advertises
 * `coded-invoke-bodies`, or null when it is small or does not shrink enough
 * (an already compressed payload), so the body goes as it is.
 */
export async function codedInvokeBody(json: string): Promise<Buffer | null> {
  const sourceBytes = Buffer.byteLength(json);
  if (sourceBytes < CODED_INVOKE_BODY_MIN_BYTES) return null;
  const coded = await gzipAsync(json, { level: 6 });
  return codedInvokeBodyWorthSending(sourceBytes, coded.byteLength) ? coded : null;
}

/**
 * The command node's connection to one registered node.
 *
 * Routes are tried in the user's order. Each is verified with the
 * authenticated hello before anything else uses it:
 * - the node must prove the registered identity (a mismatch quarantines the
 *   link: another route is never tried to get around it);
 * - SSH host-key and TLS certificate failures quarantine the same way;
 * - a rejected gateway token stops the link (every route shares it);
 * - ordinary network failures fall through to the next route.
 * After the hello the link (re)asserts the attachment on the node, which is
 * idempotent and refreshes the controller's name and portal origins.
 */

export const NODE_HELLO_TIMEOUT_MS = 10_000;
export const NODE_INVOKE_TIMEOUT_MS = 60_000;
export const NODE_HEARTBEAT_MS = 30_000;
/** The leaf is between two bindings until this is answered, so give up sooner than on other commands. */
const REBIND_TIMEOUT_MS = 20_000;
const MAX_INVOKE_RESPONSE_BYTES = 64 * 1024 * 1024;
/** Commands whose answer has a published bound far below the generic ceiling. */
const RESPONSE_BYTE_LIMITS: Readonly<Record<string, number>> = {
  remote_shell_exchange: 256 * 1024,
  get_node_diagnostics: NODE_DIAGNOSTICS_WIRE_BYTES,
};

/** Commands a leaf admits only with the proof its attachment is bound to. */
const LINK_PROOF_COMMANDS: ReadonlySet<string> = new Set([
  "get_node_diagnostics",
  "get_remote_access",
  "manage_remote_access",
  "remote_shell_exchange",
]);

/** The envelope fields an invoke adds next to `command` and `args`. */
export type ContractEnvelope = Pick<InvokeEnvelope, "domain" | "version" | "critical">;

/**
 * The envelope a defined command's invoke carries to a node with this hello,
 * or `undefined` when the hello advertises no range for the command's domain
 * (a pre-contract node, §11.4, or one with no defined commands there yet):
 * that node gets today's `{ command, args }`. The version sent is the
 * definition's own; a node whose range excludes it answers
 * `unsupported-version` with its range.
 */
export function contractEnvelopeFor<C extends AnyCommandDef>(
  hello: BackendHello | null,
  def: C,
  args: EncodedArgsOf<C>,
): ContractEnvelope | undefined {
  if (!domainRange(hello, def.domain.name)) return undefined;
  const { domain, version, critical } = buildInvokeEnvelope(def, args);
  return critical ? { domain, version, critical } : { domain, version };
}

/** Why a node is unavailable, when waiting for it to reconnect will not help. */
export type NodeUnavailableReason = "needs-update" | "credential-rejected";

export class NodeUnavailableError extends Error {
  readonly code = "node-unavailable";
  constructor(
    message: string,
    readonly reason?: NodeUnavailableReason,
  ) {
    super(message);
    this.name = "NodeUnavailableError";
  }
}

/** The request reached the network but its outcome is not known. */
export class NodeOutcomeUnknownError extends Error {
  readonly code = "outcome-unknown";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "NodeOutcomeUnknownError";
  }
}

/**
 * A connected node answered, but its body could not be used: malformed JSON,
 * an incomplete envelope or more than the response budget. On a successful
 * HTTP status it travels as the `cause` of a {@link NodeOutcomeUnknownError}
 * (the command may have run), so a caller that treats a lost connection as
 * "offline" can still tell an unreadable answer apart (see
 * {@link isInvalidNodeResponse}).
 */
export class NodeInvalidResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NodeInvalidResponseError";
  }
}

/** The node responded with a body that could not be read, wrapped or not. */
export function isInvalidNodeResponse(error: unknown): boolean {
  return (
    error instanceof NodeInvalidResponseError ||
    (error instanceof NodeOutcomeUnknownError && error.cause instanceof NodeInvalidResponseError)
  );
}

export interface NodeLinkTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface NodeLinkDeps {
  selfId: BackendId;
  /**
   * This command node's attachment proof for the leaf (`orklink_` and 43
   * base64url characters), stable across restarts. `undefined` while it is
   * not known yet, or the leaf's identity is still provisional: the link then
   * attaches without a proof, because the leaf binds the first one it sees,
   * and offers it later (`offerProof`).
   */
  linkProof?: () => Promise<string | undefined>;
  shellSigner?: BridgeAuthorityKeyPair;
  /** Name and client origins the command node registers on its leaves. */
  attachInfo(): Promise<{ displayName: string; portalOrigins: string[] }>;
  fetchImpl?: typeof fetch;
  ssh: SshTunnelProvider | null;
  timers?: NodeLinkTimers;
  heartbeatMs?: number;
  resolveGitHub?: () => Promise<string | undefined>;
  onGitHubChange?: () => void;
  onGitHubRevoked?: (node: NodeRecord) => Promise<void>;
  /** Connection state changed; the service republishes `nodes-changed`. */
  onChange(): void;
  /** Durable facts learned from a hello or an attachment, persisted by the service. */
  onVerified(update: {
    hello: BackendHello;
    attachment: NodeAttachmentState;
    connectedAt: string;
  }): void;
  /** A provisional (never verified) record proved its real identity. */
  onIdentity?(installationId: BackendId): Promise<"adopted" | "refused">;
}

export interface RebindOptions {
  /** The connection the caller checked. */
  epoch?: number;
  endTrustedKey?: boolean;
  /** Nobody was asked, so the leaf keeps a proof that is marked as lasting. */
  unmarkedOnly?: boolean;
}

/** Anything but `rebound` changed nothing on the leaf. */
export type RebindOutcome = "rebound" | "key-trusted" | "lasting-proof";

interface ActiveRoute {
  route: NodeRoute;
  opened: OpenedRoute;
  hello: BackendHello;
  unsubscribeClosed?: () => void;
  retained?: number;
  detached?: boolean;
}

const defaultTimers: NodeLinkTimers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class NodeLink {
  readonly github: WorkerGitHubSync;
  /** The proof once known. A failed or early read is never kept. */
  private knownLinkProof: string | undefined;
  /** This connection's attachment carried the proof. */
  private proofOffered = false;
  /** The leaf is bound to another proof. Kept until it says otherwise. */
  private linkRefused = false;
  /** With `linkRefused`: this connection's attachment said that the bound proof is unmarked. */
  private unmarkedProof = false;
  private record: NodeRecord;
  private readonly deps: NodeLinkDeps;
  private readonly fetchImpl: typeof fetch;
  private readonly timers: NodeLinkTimers;
  private readonly backoff = new ReconnectBackoff({
    initialDelayMs: 2_000,
    maxDelayMs: 60_000,
    healthyAfterMs: 30_000,
  });
  private state: NodeConnectionState = "connecting";
  private epoch = 0;
  private attempt = 0;
  private active: ActiveRoute | null = null;
  private lastError: { code: string; message: string } | undefined;
  private remoteMode: NodeMode | undefined;
  private retryTimer: unknown = null;
  private heartbeatTimer: unknown = null;
  private running = false;
  private connecting: Promise<void> | null = null;
  private connectingAttempt = 0;
  private rebindRun: Promise<void> | null = null;

  constructor(record: NodeRecord, deps: NodeLinkDeps) {
    this.record = record;
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.github = new WorkerGitHubSync(
      () => {
        const transport = this.transport();
        return transport?.portableWorker &&
          this.active &&
          this.record.nodeId === this.active.hello.installationId
          ? {
              node: this.record,
              transport,
              epoch: this.epoch,
              generation: this.active.hello.generation,
            }
          : null;
      },
      deps.resolveGitHub ?? (async () => undefined),
      this.fetchImpl,
      deps.onGitHubChange ?? (() => {}),
      deps.onGitHubRevoked,
    );
    this.timers = deps.timers ?? defaultTimers;
    this.state = this.idleState();
  }

  adoptIdentity(nodeId: BackendId): void {
    this.record = { ...this.record, nodeId };
    // The proof names the leaf, so one made for the old identity is not its proof.
    this.knownLinkProof = undefined;
    this.linkRefused = false;
    this.unmarkedProof = false;
  }

  get nodeId(): BackendId {
    return this.record.nodeId;
  }

  get view(): NodeConnectionView {
    const view: NodeConnectionView = { state: this.state, epoch: this.epoch };
    if (this.active) {
      view.activeRouteId = this.active.route.id;
      view.activeRouteKind = this.active.route.kind;
    }
    if (this.remoteMode) view.remoteMode = this.remoteMode;
    if (this.lastError) view.lastError = { ...this.lastError };
    if (this.linkRefused) view.linkRefused = true;
    return view;
  }

  /**
   * The leaf refuses this command node's proof, and said on this connection
   * that the one it holds lacks the mark of a lasting proof
   * (`AttachControllerResult.boundLinkStable`).
   */
  get boundToUnmarkedProof(): boolean {
    return this.linkRefused && this.unmarkedProof;
  }

  get connected(): boolean {
    return this.state === "connected" && this.active !== null;
  }

  /** Why this link cannot connect by itself, when the user has to act first. */
  get unavailableReason(): NodeUnavailableReason | undefined {
    if (this.state === "needs-update") return "needs-update";
    return this.state === "needs-credential" ? "credential-rejected" : undefined;
  }

  /** The hello of the active route, when connected. */
  get hello(): BackendHello | null {
    return this.active?.hello ?? null;
  }

  /** The machine's name, for messages to people. */
  get displayName(): string {
    return this.label();
  }

  /** Its enabled HTTPS addresses, in route order: what another machine may be able to use. */
  get httpsOrigins(): string[] {
    return orderedNodeRoutes(this.record).flatMap((route) =>
      route.kind === "https" && route.origin.startsWith("https:") ? [route.origin] : [],
    );
  }

  /** Start connecting. `interactive` lets SSH prompt the user (a user-initiated connect). */
  start(options: { interactive?: boolean } = {}): Promise<void> {
    this.running = true;
    if (!this.record.enabled || !this.record.credential) {
      this.setState(this.idleState());
      return Promise.resolve();
    }
    return this.connect(options.interactive === true);
  }

  /** Stop and release every transport. Never touches anything on the node. */
  stop(state: NodeConnectionState = "disabled"): void {
    this.running = false;
    this.attempt += 1;
    this.clearTimers();
    this.dropActive();
    this.setState(state);
  }

  /**
   * Send the attachment again on the live route, with this node's current
   * name and portal origins (`NodeService.portalOriginsChanged`). Best
   * effort: a failure leaves the link as it is, and the next connect sends
   * them anyway.
   */
  async reattach(): Promise<void> {
    const active = this.active;
    const token = this.record.credential?.token;
    if (!active || !token || !this.connected) return;
    const { attempt, epoch } = this;
    try {
      await this.attach(active.opened.baseUrl, token, {
        active,
        // A repair meanwhile keeps the route, but changes what the leaf is bound to.
        current: () => this.active === active && this.attempt === attempt && this.epoch === epoch,
      });
    } catch {
      // Unreachable or refused now: the link's own heartbeat and reconnects decide.
    }
  }

  /**
   * Attach again with the link proof when this connection attached without
   * one, because it was not known yet. Best effort, like {@link reattach}.
   */
  async offerProof(): Promise<void> {
    if (!this.connected || this.proofOffered) return;
    if (await this.linkProof()) await this.reattach();
  }

  /**
   * A repair, by the user or by itself: clear the proof the leaf is bound to and
   * attach again with this command node's own, both over the live route.
   *
   * A leaf that advertises `node-link-release` stays attached meanwhile, so
   * mail, ticket changes and transfers there keep their destination. It answers
   * `key-trusted`, with nothing changed, when that would end a trusted key and
   * `endTrustedKey` is not set, and `lasting-proof` when `unmarkedOnly` is set and
   * the bound proof is marked as a lasting one. An older leaf has to detach, and has no command
   * node for one round trip. Neither gives a holder of the leaf's token a way to
   * replace a binding that detaching and attaching did not.
   *
   * `epoch` is the connection the caller checked; on any other one nothing is
   * sent. Nothing is sent before the proof is known either: an attachment
   * without one would leave the binding open to the next client that offers
   * one. Once the leaf may have let go, any failure reconnects, and connecting
   * attaches again.
   */
  async rebind(options: RebindOptions = {}): Promise<RebindOutcome> {
    const proof = await this.linkProof();
    if (!proof)
      throw new NodeUnavailableError("This machine is still starting. Try again in a moment.");
    const { active, token } = this.liveRoute();
    if (options.epoch !== undefined && options.epoch !== this.epoch)
      throw new NodeUnavailableError(
        `The connection to ${this.label()} changed. Nothing was changed there. Try again in a moment.`,
      );
    const run = this.replaceBinding(active, token, proof, options);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.rebindRun = settled;
    try {
      return await run;
    } finally {
      if (this.rebindRun === settled) this.rebindRun = null;
    }
  }

  /** Settles, never rejecting, once a running {@link rebind} sends nothing more. */
  get rebinding(): Promise<void> | null {
    return this.rebindRun;
  }

  private async replaceBinding(
    active: ActiveRoute,
    token: string,
    proof: string,
    options: RebindOptions,
  ): Promise<RebindOutcome> {
    const { baseUrl } = active.opened;
    // A heartbeat that the leaf answers in between says "not attached", which
    // would drop this connection. Outdate one in flight and start again after.
    this.attempt += 1;
    this.clearTimers();
    try {
      const released = await this.request<{
        detached: boolean;
        keyTrusted?: boolean;
        linkStable?: boolean;
      }>(
        baseUrl,
        token,
        "detach_controller",
        {
          controllerId: this.deps.selfId,
          ...(hasBackendCapability(active.hello, BACKEND_CAPABILITIES.nodeLinkRelease)
            ? {
                linkOnly: true,
                linkDigest: linkProofDigest(proof),
                endTrustedKey: options.endTrustedKey === true,
                ...(options.unmarkedOnly ? { unmarkedOnly: true } : {}),
              }
            : {}),
        },
        { active, timeoutMs: REBIND_TIMEOUT_MS },
      );
      if (released?.keyTrusted || released?.linkStable) {
        if (this.active === active) this.scheduleHeartbeat();
        return released.keyTrusted ? "key-trusted" : "lasting-proof";
      }
      // `active`: a link stopped, forgotten or rerouted by now attaches nothing.
      const attached = await this.attach(baseUrl, token, {
        active,
        timeoutMs: REBIND_TIMEOUT_MS,
        current: () => this.active === active,
      });
      if (attached.state.status !== "attached")
        throw new NodeUnavailableError(attached.message ?? "The node refused the attachment.");
      if (this.active !== active)
        throw new NodeUnavailableError(`The connection to ${this.label()} changed.`);
      this.remoteMode = attached.mode;
    } catch (error) {
      if (this.active === active) {
        this.lostConnection({
          code: "link-repair-interrupted",
          message: "Repairing the link stopped halfway. Attaching again.",
        });
      }
      throw new Error(
        this.running
          ? `Repairing the link of ${this.label()} stopped halfway. It is attached again as soon as it can be reached; then check its logs.`
          : `Repairing the link of ${this.label()} stopped, because this machine disconnected from it.`,
        { cause: error },
      );
    }
    // The leaf dropped what belonged to the old binding (on an older leaf also
    // inherited settings and a transferred GitHub login), so this counts as a
    // new connection.
    this.epoch += 1;
    this.github.invalidate();
    this.setState("connected");
    if (this.record.workerGitHub !== undefined) void this.github.sync();
    this.scheduleHeartbeat();
    return "rebound";
  }

  /** What the leaf last said about this command node's proof, and on attaching about the bound one. */
  private noteLink(refused: boolean, unmarkedProof = refused && this.unmarkedProof): void {
    if (this.linkRefused === refused && this.unmarkedProof === unmarkedProof) return;
    this.linkRefused = refused;
    this.unmarkedProof = unmarkedProof;
    this.deps.onChange();
  }

  /** Routes, credential or enablement changed: reconnect from scratch. */
  update(record: NodeRecord): void {
    const reconnect =
      this.running &&
      (JSON.stringify(record.routes) !== JSON.stringify(this.record.routes) ||
        JSON.stringify(record.routeOrder) !== JSON.stringify(this.record.routeOrder) ||
        record.credential?.token !== this.record.credential?.token ||
        record.enabled !== this.record.enabled ||
        record.nodeId !== this.record.nodeId);
    if (JSON.stringify(record.workerGitHub) !== JSON.stringify(this.record.workerGitHub))
      this.github.invalidate();
    this.record = record;
    if (!reconnect) return;
    this.attempt += 1;
    this.clearTimers();
    this.dropActive();
    this.lastError = undefined;
    void this.start();
  }

  /**
   * Run one command on the node over the active route. `envelope` is the
   * contract envelope a domain client picked for this peer (plan item 1010),
   * sent next to `command` and `args`; without it the body is today's
   * `{ command, args }`.
   */
  async invoke<T>(
    command: string,
    args: Record<string, unknown> = {},
    options: { timeoutMs?: number; signal?: AbortSignal; envelope?: ContractEnvelope } = {},
  ): Promise<T> {
    const { active, token } = this.liveRoute();
    if (
      command === "begin_node_file_write" &&
      Object.hasOwn(args, "expectedSha256") &&
      !hasBackendCapability(active.hello, BACKEND_CAPABILITIES.nodeFileSync)
    ) {
      throw new NodeUnavailableError("Update Orkestrator on the destination before syncing.");
    }
    if (LINK_PROOF_COMMANDS.has(command)) await this.offerProof();
    return this.request<T>(active.opened.baseUrl, token, command, args, {
      ...options,
      codedBodies: hasBackendCapability(active.hello, BACKEND_CAPABILITIES.codedInvokeBodies),
      active,
    });
  }

  private liveRoute(): { active: ActiveRoute; token: string } {
    const active = this.active;
    const token = this.record.credential?.token;
    if (!active || !token || this.state !== "connected") {
      throw new NodeUnavailableError(`${this.label()} is not connected.`, this.unavailableReason);
    }
    return { active, token };
  }

  /**
   * Run one defined command on the node over the active route. The invoke
   * carries the contract envelope (`domain`, `version`, `critical`) when the
   * node's hello advertises the command's domain ({@link contractEnvelopeFor});
   * otherwise it is today's `{ command, args }`. A domain client passes the
   * envelope it picked instead (`options.envelope`, `undefined` for its
   * legacy adapter), so the version sent is the negotiated one. The result is
   * the node's wire value, not decoded here: the domain adapters (plan item
   * 1009) do that.
   */
  async invokeCommand<C extends AnyCommandDef>(
    def: C,
    args: EncodedArgsOf<C>,
    options: { timeoutMs?: number; signal?: AbortSignal; envelope?: ContractEnvelope } = {},
  ): Promise<EncodedResultOf<C>> {
    const { active, token } = this.liveRoute();
    const { envelope: picked, ...rest } = options;
    const envelope = "envelope" in options ? picked : contractEnvelopeFor(active.hello, def, args);
    const codedBodies = hasBackendCapability(active.hello, BACKEND_CAPABILITIES.codedInvokeBodies);
    if (LINK_PROOF_COMMANDS.has(def.name)) await this.offerProof();
    return this.request<EncodedResultOf<C>>(
      active.opened.baseUrl,
      token,
      def.name,
      args as Record<string, unknown>,
      { ...rest, ...(envelope ? { envelope } : {}), codedBodies, active },
    );
  }

  /**
   * For a forgotten node: verify its identity over the first working route
   * and run one command without attaching (used to confirm a detach).
   */
  async invokeWithoutAttaching<T>(
    command: string,
    args: Record<string, unknown>,
    options: { timeoutMs?: number } = {},
  ): Promise<T> {
    const token = this.record.credential?.token;
    if (!token) throw new NodeUnavailableError(`${this.label()} has no credential.`);
    let lastError: unknown = new NodeUnavailableError("No route is enabled.");
    for (const route of orderedNodeRoutes(this.record)) {
      let opened: OpenedRoute | null = null;
      try {
        opened = await openRoute(route, { interactive: false, ssh: this.deps.ssh });
        const outcome = await checkBackendRoute(opened.baseUrl, token, {
          timeoutMs: NODE_HELLO_TIMEOUT_MS,
          fetchImpl: this.fetchImpl,
        });
        if (outcome.hello.installationId !== this.record.nodeId) {
          throw new NodeUnavailableError("The route reached a different machine.");
        }
        return await this.request<T>(opened.baseUrl, token, command, args, options);
      } catch (error) {
        lastError = error;
        if (
          error instanceof NodeOutcomeUnknownError ||
          classifyRouteFailure(error).quarantine ||
          isCertificateFailure(error)
        )
          break;
      } finally {
        opened?.release();
      }
    }
    throw lastError;
  }

  /** Base URL and headers for a relayed request (M2). Never sent to clients. */
  transport(): RelayTarget | null {
    const token = this.record.credential?.token;
    if (!this.active || !token || this.state !== "connected") return null;
    const baseUrl = this.active.opened.baseUrl;
    return {
      baseUrl,
      headers: { authorization: `Bearer ${token}`, [CONTROLLER_HEADER]: this.deps.selfId },
      // An SSH route's base URL is a loopback forward of a remote machine, so
      // only an HTTPS route's own host says whether the hop is local.
      localNetwork:
        this.active.route.kind === "https" && isLocalNetworkHost(new URL(baseUrl).hostname),
      codedInvokeBodies: hasBackendCapability(
        this.active.hello,
        BACKEND_CAPABILITIES.codedInvokeBodies,
      ),
      // The relay applies the same portable dispatch check as `request`.
      ...(workerSession(token) ? { portableWorker: true } : {}),
    };
  }

  private label(): string {
    return this.record.profileCache?.displayName ?? this.record.fallbackName;
  }

  private idleState(): NodeConnectionState {
    if (!this.record.enabled) return "disabled";
    if (!this.record.credential) return "needs-credential";
    return "connecting";
  }

  private connect(interactive: boolean): Promise<void> {
    if (this.connecting) {
      if (this.connectingAttempt === this.attempt) return this.connecting;
      return this.connecting.then(() => {
        if (this.running) return this.connect(interactive);
      });
    }
    const run = this.connectOnce(interactive).finally(() => {
      if (this.connecting === run) this.connecting = null;
    });
    this.connecting = run;
    this.connectingAttempt = this.attempt;
    return run;
  }

  private async connectOnce(interactive: boolean): Promise<void> {
    const attempt = ++this.attempt;
    const token = this.record.credential?.token;
    if (!token) {
      this.setState("needs-credential");
      return;
    }
    this.clearTimers();
    this.dropActive();
    this.setState("connecting");
    const routes = orderedNodeRoutes(this.record);
    if (routes.length === 0) {
      this.fail("unavailable", { code: "no-route", message: "No route is enabled." }, false);
      return;
    }
    let lastFailure: { code: string; message: string } | undefined;
    for (const route of routes) {
      if (attempt !== this.attempt) return;
      let opened: OpenedRoute | null = null;
      try {
        opened = await openRoute(route, { interactive, ssh: this.deps.ssh });
        const outcome = await checkBackendRoute(opened.baseUrl, token, {
          timeoutMs: NODE_HELLO_TIMEOUT_MS,
          fetchImpl: this.fetchImpl,
        });
        if (attempt !== this.attempt) {
          opened.release();
          return;
        }
        const hello = outcome.hello;
        if (hello.endpointRole !== "client") {
          opened.release();
          this.fail(
            "quarantined",
            {
              code: "control-endpoint",
              message:
                "The route reaches the node's control listener. Point it at a client endpoint.",
            },
            false,
          );
          return;
        }
        if (hello.installationId !== this.record.nodeId) {
          const adopted =
            this.record.nodeId.startsWith("provisional:") && this.deps.onIdentity
              ? await this.deps.onIdentity(hello.installationId)
              : "refused";
          if (adopted !== "adopted") {
            opened.release();
            this.fail(
              "quarantined",
              {
                code: "identity-mismatch",
                message: "The route reached a different machine than the one registered.",
              },
              false,
            );
            return;
          }
          // The service re-keys this live link; keep the interactive SSH lease.
          if (attempt !== this.attempt) {
            opened.release();
            return;
          }
        }
        if (!hasBackendCapability(hello, BACKEND_CAPABILITIES.nodeAttachment)) {
          opened.release();
          this.fail("needs-update", needsUpdate(), false);
          return;
        }
        const attachment = await this.attach(opened.baseUrl, token, {
          current: () => attempt === this.attempt,
        });
        if (attempt !== this.attempt) {
          opened.release();
          return;
        }
        const connectedAt = new Date().toISOString();
        this.deps.onVerified({ hello, attachment: attachment.state, connectedAt });
        if (attachment.state.status !== "attached") {
          opened.release();
          this.fail(
            "unavailable",
            {
              code: attachment.state.reason ?? "attachment-refused",
              message: attachment.message ?? "The node refused the attachment.",
            },
            false,
          );
          return;
        }
        this.remoteMode = attachment.mode;
        this.active = { route, opened, hello };
        if (opened.onClosed) {
          this.active.unsubscribeClosed = opened.onClosed((failure) => {
            if (this.active?.opened !== opened) return;
            this.lostConnection({
              code: failure.code,
              message: sanitizeDiagnostic(failure.message),
            });
          });
        }
        this.lastError = undefined;
        this.backoff.connected();
        this.epoch += 1;
        this.setState("connected");
        // The proof may have become known while this attachment was in flight.
        void this.offerProof();
        if (this.record.workerGitHub !== undefined) void this.github.sync();
        this.scheduleHeartbeat();
        return;
      } catch (error) {
        opened?.release();
        if (attempt !== this.attempt) return;
        if (isCertificateFailure(error)) {
          this.fail(
            "quarantined",
            {
              code: "certificate-failed",
              message:
                "The node's TLS certificate was not trusted. Orkestrator did not try another route.",
            },
            false,
          );
          return;
        }
        const classified = classifyRouteFailure(error);
        const failure = { code: classified.code, message: classified.message };
        if (classified.quarantine) {
          this.fail("quarantined", failure, false);
          return;
        }
        if (isConnectionCheckError(error) && error.code === "authentication-required") {
          this.fail(
            "needs-credential",
            { code: "authentication-required", message: "The node rejected its gateway token." },
            false,
          );
          return;
        }
        if (isConnectionCheckError(error) && error.code === "incompatible") {
          this.fail("needs-update", failure, false);
          return;
        }
        lastFailure = failure;
      }
    }
    this.fail(
      "unavailable",
      lastFailure ?? { code: "unreachable", message: "No route reached the node." },
      true,
    );
  }

  private async attach(
    baseUrl: string,
    token: string,
    {
      current,
      ...options
    }: {
      timeoutMs?: number;
      active?: ActiveRoute;
      /**
       * Whether the answer is still about the connection it was asked on. A late
       * one says nothing about the next: it must not allow a repair there.
       */
      current: () => boolean;
    },
  ): Promise<{ state: NodeAttachmentState; mode?: NodeMode; message?: string }> {
    const info = await this.deps.attachInfo();
    const proof = await this.linkProof();
    try {
      const result = await this.request<AttachControllerResult>(
        baseUrl,
        token,
        "attach_controller",
        {
          controllerId: this.deps.selfId,
          displayName: info.displayName,
          portalOrigins: info.portalOrigins,
          // In the signed body, so a trusted key vouches for this proof only.
          ...(proof ? { linkDigest: linkProofDigest(proof) } : {}),
        },
        { ...options, proof },
      );
      if (current()) {
        if (proof) this.proofOffered = true;
        // An answer that does not say which proof is bound ends what an earlier one said.
        const refused =
          typeof result?.linkAccepted === "boolean" ? !result.linkAccepted : this.linkRefused;
        this.noteLink(refused, result?.linkAccepted === false && result.boundLinkStable === false);
      }
      return {
        state: {
          status: "attached",
          attachedAt: this.record.attachment.attachedAt ?? new Date().toISOString(),
        },
        mode: result.mode,
      };
    } catch (error) {
      const refusal = parseNodeRefusal(error instanceof Error ? error.message : String(error));
      if (refusal) {
        return { state: { status: "refused", reason: refusal.code }, message: refusal.message };
      }
      throw error;
    }
  }

  /**
   * The proof that binds diagnostics and remote shells to this link on the
   * leaf. Stable across this command node's restarts, so a restarted command
   * node presents the proof the leaf already holds and the leaf never has to
   * accept a replacement. `undefined` until the node service can derive it; a
   * made-up one would be bound for good and refused after the next restart.
   */
  private async linkProof(): Promise<string | undefined> {
    this.knownLinkProof ??= await this.deps.linkProof?.().catch(() => undefined);
    return this.knownLinkProof;
  }

  private async request<T>(
    baseUrl: string,
    token: string,
    command: string,
    args: Record<string, unknown>,
    options: {
      timeoutMs?: number;
      signal?: AbortSignal;
      envelope?: ContractEnvelope;
      /** The node's hello advertises `coded-invoke-bodies`. */
      codedBodies?: boolean;
      /** The proof `attach` read, or `undefined` for none; without this key the known one is used. */
      proof?: string | undefined;
      /** Send only while this is still the live route and `token` its credential. */
      active?: ActiveRoute;
    } = {},
  ): Promise<T> {
    // Nothing has been sent yet, so a caller that already gave up gets its
    // own reason rather than a request the listener below would never stop.
    options.signal?.throwIfAborted();
    if (workerSession(token)) assertPortableDispatch(command);
    const json = JSON.stringify(
      options.envelope ? { command, args, ...options.envelope } : { command, args },
    );
    const coded = options.codedBodies ? await codedInvokeBody(json) : null;
    const needsProof = command === "attach_controller" || LINK_PROOF_COMMANDS.has(command);
    // `attach` decides once, so its header and signed digest cannot differ.
    const proof =
      "proof" in options ? options.proof : needsProof ? await this.linkProof() : undefined;
    const signer = proof && command !== "get_node_diagnostics" ? this.deps.shellSigner : undefined;
    const signature = signer
      ? signBridgeRequest(signer.privateKey, {
          method: "POST",
          url: SHELL_TARGET,
          body: json,
        })
      : undefined;
    options.signal?.throwIfAborted();
    // Offering the proof and coding the body wait. The link may have been
    // disabled, or given another route or credential, in the meantime.
    if (options.active) {
      const live = this.liveRoute();
      if (live.active !== options.active || live.token !== token)
        throw new NodeUnavailableError(
          `The connection to ${this.label()} changed before the command was sent.`,
        );
    }
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      options.timeoutMs ?? NODE_INVOKE_TIMEOUT_MS,
    );
    const onAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    let response: Response;
    try {
      response = await this.fetchImpl(new URL("/__orkestrator/invoke", baseUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(coded ? { "content-encoding": "gzip" } : {}),
          [CONTROLLER_HEADER]: this.deps.selfId,
          ...(proof ? { [LINK_HEADER]: proof } : {}),
          ...(proof && command === "attach_controller" ? { [LINK_STABLE_HEADER]: "1" } : {}),
          ...(signature ? { [BRIDGE_AUTHORITY_HEADER]: signature } : {}),
          ...(signer && command === "attach_controller"
            ? { [SHELL_KEY_HEADER]: signer.publicKey }
            : {}),
        },
        body: coded
          ? new Uint8Array(coded.buffer as ArrayBuffer, coded.byteOffset, coded.byteLength)
          : json,
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
      // Nothing was answered: the command may or may not have run.
      throw new NodeOutcomeUnknownError(
        `The connection to ${this.label()} was lost before it answered.`,
        { cause: error },
      );
    }
    try {
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        if (reader)
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > (RESPONSE_BYTE_LIMITS[command] ?? MAX_INVOKE_RESPONSE_BYTES))
              throw new NodeInvalidResponseError("The node's response was too large.");
            chunks.push(value);
          }
      } finally {
        await reader?.cancel().catch(() => undefined);
      }
      const text = Buffer.concat(chunks).toString("utf8");
      let payload: { result?: T; error?: unknown; code?: unknown } = {};
      try {
        payload = JSON.parse(text) as typeof payload;
      } catch {
        if (response.ok) throw new NodeInvalidResponseError("The node returned malformed JSON.");
      }
      if (response.status === 401) {
        throw new NodeUnavailableError(
          `${this.label()} rejected its gateway token.`,
          "credential-rejected",
        );
      }
      if (!response.ok) {
        const message =
          typeof payload.error === "string"
            ? payload.error
            : `The node answered HTTP ${response.status}.`;
        const refusal = parseNodeRefusal(message);
        if (refusal) throw new NodeRefusalError(refusal.code, refusal.message);
        // A typed incompatibility keeps its class, code and bounded details (1005).
        const incompatible = fromWire(payload);
        if (incompatible) throw incompatible;
        const error = new Error(message);
        if (typeof payload.code === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(payload.code))
          Object.assign(error, { code: payload.code });
        if (proof && command === "get_node_diagnostics" && isLinkRefusal(error))
          this.noteLink(true);
        throw error;
      }
      // A command that returns nothing is serialized as `{}`: it ran and answered.
      if (
        !payload ||
        typeof payload !== "object" ||
        Array.isArray(payload) ||
        !("result" in payload || Object.keys(payload).length === 0)
      ) {
        throw new NodeInvalidResponseError("The node returned an incomplete response.");
      }
      if (command === "get_node_diagnostics") {
        if (withholdsForLink(payload.result)) {
          if (proof) this.noteLink(true);
          // An answer nobody can read does not show that the link works, and
          // neither does one that was not asked for anything it protects.
        } else if (!leavesLinkUntested(payload.result) && readableDiagnostics(payload.result)) {
          this.noteLink(false);
        }
      }
      return payload.result as T;
    } catch (error) {
      if (
        (response.ok ||
          (command === "public_action" && response.status >= 500) ||
          controller.signal.aborted) &&
        !(error instanceof NodeRefusalError)
      ) {
        throw new NodeOutcomeUnknownError(`${this.label()} did not finish answering in time.`, {
          cause: error,
        });
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  private scheduleHeartbeat(): void {
    const ms = this.deps.heartbeatMs ?? NODE_HEARTBEAT_MS;
    this.heartbeatTimer = this.timers.setTimeout(() => {
      this.heartbeatTimer = null;
      void this.heartbeat();
    }, ms);
  }

  private async heartbeat(): Promise<void> {
    const active = this.active;
    const token = this.record.credential?.token;
    if (!active || !token || !this.running) return;
    const attempt = this.attempt;
    try {
      // Named, so the node's hello also says whether this command node is
      // still attached there (network-bytes 2015).
      const outcome = await checkBackendRoute(active.opened.baseUrl, token, {
        timeoutMs: NODE_HELLO_TIMEOUT_MS,
        fetchImpl: this.fetchImpl,
        headers: { [CONTROLLER_HEADER]: this.deps.selfId },
      });
      if (attempt !== this.attempt || this.active !== active) return;
      if (outcome.hello.installationId !== this.record.nodeId) {
        this.lostConnection({
          code: "identity-mismatch",
          message: "The route now reaches a different machine.",
        });
        return;
      }
      if (outcome.hello.generation !== active.hello.generation) {
        // The node restarted: re-assert the attachment on a fresh connect.
        this.lostConnection({ code: "restarted", message: "The node restarted." });
        return;
      }
      active.hello = outcome.hello;
      // A user on the node may have detached this command node there. The
      // hello says so; a node from before that answer is asked separately.
      const attached =
        outcome.hello.controllerAttached ??
        (await this.request<Array<{ controllerId: string }>>(
          active.opened.baseUrl,
          token,
          "list_controllers",
          {},
        ).then((controllers) =>
          controllers.some((entry) => entry.controllerId === this.deps.selfId),
        ));
      if (attempt !== this.attempt || this.active !== active) return;
      if (!attached) {
        this.lostConnection({
          code: "detached-on-node",
          message: "The node was detached on that machine.",
        });
        return;
      }
      void this.offerProof();
      if (this.record.workerGitHub !== undefined) void this.github.sync();
      this.scheduleHeartbeat();
    } catch (error) {
      if (attempt !== this.attempt || this.active !== active) return;
      const classified = classifyRouteFailure(error);
      this.lostConnection({ code: classified.code, message: classified.message });
    }
  }

  private lostConnection(failure: { code: string; message: string }): void {
    if (!this.running) return;
    this.attempt += 1;
    this.clearTimers();
    this.dropActive();
    this.backoff.disconnected();
    this.lastError = failure;
    this.setState("connecting");
    void this.connect(false);
  }

  private fail(
    state: NodeConnectionState,
    failure: { code: string; message: string },
    retry: boolean,
  ): void {
    this.dropActive();
    this.lastError = failure;
    this.setState(state);
    if (retry && this.running) {
      const delay = this.backoff.nextDelayMs();
      this.retryTimer = this.timers.setTimeout(() => {
        this.retryTimer = null;
        if (this.running) void this.connect(false);
      }, delay);
    }
  }

  /** Keep the authenticated transport alive even when the registry link stops. */
  retainTransport(): {
    invoke<T>(
      command: string,
      args: Record<string, unknown>,
      options?: { timeoutMs?: number },
    ): Promise<T>;
    release(): void;
  } {
    const active = this.active;
    const token = this.record.credential?.token;
    if (!active || !token || this.state !== "connected")
      throw new NodeUnavailableError(`${this.label()} is not connected. Connect to it first.`);
    active.retained = (active.retained ?? 0) + 1;
    let released = false;
    return {
      invoke: <T>(command: string, args: Record<string, unknown>, options = {}) =>
        this.request<T>(active.opened.baseUrl, token, command, args, options),
      release: () => {
        if (released) return;
        released = true;
        active.retained = (active.retained ?? 1) - 1;
        if (active.detached && active.retained === 0) active.opened.release();
      },
    };
  }

  private dropActive(): void {
    const active = this.active;
    this.active = null;
    this.proofOffered = false;
    this.unmarkedProof = false;
    if (!active) return;
    this.github.invalidate();
    active.unsubscribeClosed?.();
    active.detached = true;
    if (!active.retained) active.opened.release();
    this.epoch += 1;
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) this.timers.clearTimeout(this.retryTimer);
    if (this.heartbeatTimer !== null) this.timers.clearTimeout(this.heartbeatTimer);
    this.retryTimer = null;
    this.heartbeatTimer = null;
  }

  private setState(state: NodeConnectionState): void {
    this.state = state;
    this.deps.onChange();
  }
}

function needsUpdate(): { code: string; message: string } {
  return {
    code: "needs-update",
    message: "This node runs an Orkestrator version without command nodes. Update it to attach it.",
  };
}

const CERTIFICATE_ERROR =
  /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|SSL|ALTNAME|UNABLE_TO_GET_ISSUER/i;

/** A TLS verification failure anywhere in the cause chain. */
export function isCertificateFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && CERTIFICATE_ERROR.test(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
