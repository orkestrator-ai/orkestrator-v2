import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { randomUUID } from "node:crypto";
import { isBackendId, type BackendId } from "@orkestrator/protocol/federation";
import {
  remoteShellExchangeCommand,
  type RemoteAccessChange,
  type RemoteAccessView,
  type RemoteShellView,
  type ShellExchange,
  type ShellReply,
} from "@orkestrator/protocol/contract/domains/nodes";
import type { StorageService } from "../storage/index.js";
import type { ShellPolicy } from "../storage/index.js";
import type { NodeService } from "./node-service.js";
import type { NodeLink } from "./node-link.js";
import type { DiagnosticsLink } from "./diagnostics-link.js";
import { destination, type ShellDestination, type ShellProcess } from "./remote-shell-process.js";
import { shellAgent, type ShellCaller, type ShellToolInput } from "./remote-shell-agent.js";

const APPROVAL = 90_000,
  LIFETIME = 30 * 60_000,
  LEASE = 15_000,
  MAX_SESSIONS = 12;
const MAX_OUTPUT = 128 * 1024;
const refused = { state: "refused" } as const;
type Identity = Pick<ShellExchange, "sourceId" | "targetId" | "agent">;
interface Incoming {
  view: RemoteShellView;
  link: DiagnosticsLink;
  until: number;
  destination: ShellDestination;
  environmentId?: string;
  process?: ShellProcess;
  output: string;
}
interface Outgoing {
  view: RemoteShellView;
  link: NodeLink;
  epoch: number;
  remoteId: string;
  caller: ShellCaller;
  session: string;
  busy: boolean;
}
function blocked(policy: ShellPolicy, peer: string) {
  if (policy.disabled.includes(peer)) return "disabled";
  if (policy.mode === "off") return "off";
  return null;
}
function safeLabel(value: string) {
  return value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim()
    .slice(0, 200);
}
function identity({ sourceId, targetId, agent }: Identity) {
  return { sourceId, targetId, agent };
}
function isActive(link: NodeLink | null): link is NodeLink {
  return !!link?.connected && link.view.activeRouteKind === "https";
}
function validText(value: string | undefined, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= max &&
    !/[\p{Cc}\p{Cf}]/u.test(value) &&
    !!value.trim()
  );
}
function replyError(state: ShellReply["state"]) {
  return state === "off"
    ? "No Orkestrator shell on the target machine."
    : state === "disabled"
      ? "Remote access disabled for this machine."
      : "Shell request refused or expired.";
}

// There is no approval token. The trusted UI consumes the local pending row,
// and only its pinned link can consume the independently minted leaf row.
export class RemoteAccess {
  private incoming = new Map<string, Incoming>();
  private outgoing = new Map<string, Outgoing>();
  private timer?: ReturnType<typeof setTimeout>;
  private unwatch?: () => void;
  private sweepTask?: Promise<void>;
  private stopped = false;
  private closing = new Set<Promise<void>>();
  private pendingRequests = 0;
  private revision = 0;
  private lastMode?: ShellPolicy["mode"];
  constructor(
    private nodes: NodeService,
    private storage: StorageService,
    private now = Date.now,
  ) {}
  private audit(who: Identity, outcome: string) {
    this.storage.nodes.auditShell({ ...identity(who), at: this.now(), outcome });
  }
  private track(work: Promise<unknown>) {
    const task = work
      .then(
        () => {},
        () => {},
      )
      .finally(() => this.closing.delete(task));
    this.closing.add(task);
    return task;
  }
  // A connection epoch is a fence even when the replacement link reaches the
  // same installation. The leaf lease covers a split or a dead source.
  private watch() {
    if (this.stopped || this.timer || this.sweepTask) return;
    if (!this.incoming.size && !this.outgoing.size) {
      this.unwatch?.();
      this.unwatch = undefined;
      return;
    }
    this.unwatch ??= this.nodes.onControllerDetached((id) => {
      for (const row of Array.from(this.incoming.values()))
        if (row.view.sourceId === id) this.finish(row, "detached");
    });
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sweepTask = this.sweep()
        .catch(() => this.revokeAll("unavailable"))
        .finally(() => {
          this.sweepTask = undefined;
          this.watch();
        });
    }, 3000);
    this.timer.unref?.();
  }
  private revokeAll(reason: string) {
    for (const row of Array.from(this.incoming.values())) this.finish(row, reason);
    for (const row of Array.from(this.outgoing.values())) this.release(row, reason);
  }
  revoke(environmentId: string, tabId: string) {
    for (const row of Array.from(this.outgoing.values()))
      if (row.caller.environmentId === environmentId && row.caller.tabId === tabId)
        this.release(row, "revoked");
  }
  async dispose() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.unwatch?.();
    this.revokeAll("shutdown");
    await this.sweepTask;
    await Promise.all(this.closing);
  }
  // Revocation must still finish for every row when storage fails. Admission
  // and approval writes above the process boundary fail closed instead.
  private recordEnd(row: Identity, outcome: string) {
    try {
      this.audit(row, outcome);
    } catch {
      if (this.stopped) return;
      this.stopped = true;
      this.revokeAll("audit unavailable");
    }
  }
  private finish(row: Incoming, outcome: string) {
    if (!this.incoming.delete(row.view.id)) return;
    row.output = "";
    if (row.process) this.track(row.process.stop());
    this.recordEnd(row.view, outcome);
  }
  private release(row: Outgoing, outcome: string, action: "deny" | "close" = "close") {
    if (!this.outgoing.delete(row.view.id)) return;
    if (this.connected(row)) this.track(this.send(row, action));
    this.recordEnd(row.view, outcome);
  }
  private connected(row: Outgoing) {
    return (
      this.nodes.mode() === "command" &&
      this.nodes.link(row.view.targetId as BackendId) === row.link &&
      isActive(row.link) &&
      row.epoch === row.link.view.epoch
    );
  }
  private send(row: Outgoing, action: ShellExchange["action"], input?: string) {
    return row.link.invokeCommand(
      remoteShellExchangeCommand,
      {
        ...identity(row.view),
        action,
        id: row.remoteId,
        ...(input !== undefined ? { input } : {}),
      },
      { timeoutMs: 5000 },
    );
  }
  private async policy() {
    const p = await this.storage.nodes.shellPolicy();
    if (p.revision < this.revision) throw new Error("Remote access changed.");
    // A second backend using this data directory can also save the policy.
    if (this.revision !== p.revision) this.applyPolicy(p);
    return p;
  }
  private applyPolicy(next: ShellPolicy) {
    const tighter = this.lastMode === "always" && next.mode !== "always";
    this.lastMode = next.mode;
    this.revision = next.revision;
    for (const row of Array.from(this.incoming.values()))
      if (tighter || blocked(next, row.view.sourceId)) this.finish(row, "revoked");
    for (const row of Array.from(this.outgoing.values()))
      if (tighter || blocked(next, row.view.targetId)) this.release(row, "revoked");
  }
  async view(pendingOnly = false): Promise<RemoteAccessView> {
    const nodeId = await this.nodes.selfIdentity();
    const machines = pendingOnly
      ? []
      : this.nodes.isLeaf()
        ? this.nodes
            .listControllers()
            .map((c) => ({ id: c.controllerId, name: safeLabel(c.displayName) }))
        : (await this.nodes.listNodes()).nodes.map((n) => ({
            id: n.nodeId,
            name: safeLabel(n.displayName),
          }));
    const p = await this.policy();
    const sessions = [...this.outgoing.values(), ...this.incoming.values()]
      .filter((row) =>
        pendingOnly
          ? "remoteId" in row &&
            row.view.state === "pending" &&
            !row.busy &&
            row.view.expiresAt > this.now()
          : row.view.state === "open",
      )
      .map((row) => row.view);
    return { nodeId, mode: p.mode, revision: p.revision, disabled: p.disabled, machines, sessions };
  }
  async manage(change: RemoteAccessChange) {
    if (this.stopped || change.nodeId !== (await this.nodes.selfIdentity()))
      throw new Error("Wrong remote access owner.");
    const { action, id, mode, revision, disabled } = change;
    if (action === "policy") {
      if (
        !mode ||
        revision === undefined ||
        !disabled ||
        disabled.length > 512 ||
        !disabled.every(isBackendId)
      )
        throw new Error("Invalid remote access policy.");
      const p = await this.policy();
      if (p.revision !== revision) throw new Error("Remote access changed. Refresh and try again.");
      const next = { mode, revision, disabled: Array.from(new Set(disabled)) };
      this.storage.nodes.saveShellPolicy(next);
      this.applyPolicy({ ...next, revision: revision + 1 });
      return { ok: true };
    }
    const row = id ? this.outgoing.get(id) : undefined;
    const target = id ? this.incoming.get(id) : undefined;
    if (action === "terminate" && target) {
      this.finish(target, "terminated");
      return { ok: true };
    }
    if (!row) throw new Error("Shell request no longer available.");
    if (action === "terminate") {
      this.release(row, "terminated");
      return { ok: true };
    }
    if (row.view.state !== "pending" || row.busy || row.view.expiresAt <= this.now())
      throw new Error("Approval already used or expired.");
    if (action === "deny") {
      this.release(row, "denied", "deny");
      return { ok: true };
    }
    if (action !== "approve") throw new Error("Invalid decision.");
    // Claim before the first await. The target also checks its own deadline.
    row.busy = true;
    try {
      if (!(await this.authorized(row))) throw new Error();
      this.audit(row.view, "approved");
      const result = await this.send(row, "approve");
      if (
        result.state !== "open" ||
        result.id !== row.remoteId ||
        result.scope !== row.view.scope ||
        !(await this.authorized(row))
      )
        throw new Error();
      const { purpose: _purpose, ...metadata } = row.view;
      row.view = {
        ...metadata,
        state: "open",
        startedAt: this.now(),
        expiresAt: this.now() + LIFETIME,
      };
      this.audit(row.view, "opened");
      return { ok: true };
    } catch {
      this.release(row, "refused");
      throw new Error("Shell request expired or refused.");
    } finally {
      row.busy = false;
    }
  }
  private async authorized(row: Outgoing) {
    const actor = await shellAgent(this.storage, row.caller);
    const p = await this.policy();
    return (
      !this.stopped &&
      actor?.agent === row.view.agent &&
      actor.session === row.session &&
      this.outgoing.has(row.view.id) &&
      this.connected(row) &&
      row.view.expiresAt > this.now() &&
      !blocked(p, row.view.targetId)
    );
  }
  async tool(caller: ShellCaller, args: ShellToolInput): Promise<Record<string, unknown>> {
    if (!["list", "request", "read", "write", "interrupt", "close"].includes(args.action))
      return { error: "Unknown shell operation." };
    const actor = await shellAgent(this.storage, caller);
    if (!actor || !validText(actor.agent, 480) || this.stopped || this.nodes.mode() !== "command")
      return {
        error: "Remote shell requires an unrestricted interactive agent on a command node.",
      };
    if (args.action === "list") {
      const p = await this.policy();
      return {
        mode: p.mode,
        machines: (await this.nodes.listNodes()).nodes
          .filter((n) => !blocked(p, n.nodeId) && isActive(this.nodes.link(n.nodeId)))
          .map((n) => ({ targetId: n.nodeId, name: safeLabel(n.displayName) })),
      };
    }
    if (args.action === "request") {
      if (++this.pendingRequests > MAX_SESSIONS) {
        this.pendingRequests--;
        return { error: "Too many requests." };
      }
      try {
        return await this.request(caller, actor, args);
      } finally {
        this.pendingRequests--;
      }
    }
    const row = args.id ? this.outgoing.get(args.id) : undefined;
    if (
      !row ||
      row.session !== actor.session ||
      row.view.agent !== actor.agent ||
      row.caller.projectId !== caller.projectId ||
      row.caller.environmentId !== caller.environmentId ||
      row.caller.tabId !== caller.tabId
    )
      return { error: "Unknown or closed shell." };
    if (args.action === "close") {
      this.release(row, "closed");
      return { state: "closed" };
    }
    if (!(await this.authorized(row))) {
      this.release(row, "revoked");
      return { error: "Shell revoked or expired." };
    }
    if (row.view.state === "pending") return { state: "pending" };
    if (row.busy) return { error: "Shell is busy." };
    if (args.action === "write" && (!args.input || Buffer.byteLength(args.input) > 8192))
      return { error: "Send 1–8192 bytes." };
    row.busy = true;
    try {
      const result = await this.send(
        row,
        args.action,
        args.action === "write" ? args.input : undefined,
      );
      if (result.state !== "open" || !this.outgoing.has(row.view.id) || !this.connected(row))
        throw new Error();
      return { state: "open", output: result.output ?? "" };
    } catch {
      this.release(row, "disconnected");
      return { error: "Shell closed. Delivery unknown. Do not retry input." };
    } finally {
      row.busy = false;
    }
  }
  private async request(
    caller: ShellCaller,
    actor: { agent: string; session: string },
    args: ShellToolInput,
  ) {
    const { targetId, purpose, containerEnvironmentId } = args;
    if (
      !isBackendId(targetId) ||
      !validText(purpose, 500) ||
      (containerEnvironmentId !== undefined && !isBackendId(containerEnvironmentId))
    )
      return { error: "Expected a target and a short single-line purpose." };
    const who = { sourceId: await this.nodes.selfIdentity(), targetId, agent: actor.agent };
    this.audit(who, "requested");
    const fail = (error: string) => {
      this.audit(who, "refused");
      return { error };
    };
    const source = safeLabel((await this.nodes.selfProfile()).displayName);
    const node = (await this.nodes.listNodes()).nodes.find((n) => n.nodeId === targetId);
    const policy = await this.policy();
    const link = this.nodes.link(targetId);
    if (blocked(policy, targetId))
      return fail("No Orkestrator shell. Remote access is disabled on the source.");
    if (!node || !isActive(link) || this.nodes.mode() !== "command" || this.stopped)
      return fail("Target requires an attached HTTPS connection.");
    if (this.outgoing.size + this.pendingRequests + this.closing.size > MAX_SESSIONS)
      return fail("Too many shell sessions.");
    const epoch = link.view.epoch;
    let result: ShellReply;
    try {
      result = await link.invokeCommand(
        remoteShellExchangeCommand,
        {
          ...who,
          action: "request",
          ask: policy.mode === "ask",
          ...(containerEnvironmentId ? { containerEnvironmentId } : {}),
        },
        { timeoutMs: 5000 },
      );
    } catch (e) {
      return fail(
        incompatibility(e, remoteShellExchangeCommand.name)
          ? "Unsupported peer: remote shell unavailable."
          : "Remote shell request failed. Check the node connection.",
      );
    }
    if (!result || !["pending", "open", "off", "disabled", "refused"].includes(result.state))
      return fail("Unsupported peer: invalid remote shell response.");
    if (result.state !== "open" && result.state !== "pending")
      return fail(replyError(result.state));
    if (!validText(result.id, 64) || !validText(result.scope, 320))
      return fail("Unsupported peer: missing session details.");
    const id = randomUUID();
    const pending = result.state === "pending";
    const row: Outgoing = {
      link,
      epoch,
      caller,
      session: actor.session,
      remoteId: result.id,
      busy: false,
      view: {
        ...who,
        id,
        source,
        target: safeLabel(node.displayName),
        scope: result.scope,
        state: result.state,
        startedAt: this.now(),
        expiresAt: this.now() + (pending ? APPROVAL : LIFETIME),
        ...(pending ? { purpose } : {}),
      },
    };
    row.busy = true;
    this.outgoing.set(id, row);
    if (
      this.stopped ||
      !this.connected(row) ||
      !(await this.authorized(row).catch(() => false)) ||
      this.revision !== policy.revision ||
      (!pending && policy.mode === "ask")
    ) {
      this.release(row, "revoked");
      return { error: "Shell refused. Policy or connection changed." };
    }
    if (!pending) {
      try {
        this.audit(who, "opened");
      } catch {
        this.release(row, "audit unavailable");
        return { error: "Remote access unavailable." };
      }
    }
    row.busy = false;
    this.watch();
    return { id, state: result.state, scope: result.scope };
  }
  private alive(row: Incoming, p: ShellPolicy) {
    return (
      this.incoming.has(row.view.id) &&
      this.nodes.admitsDiagnostics(row.link) &&
      !blocked(p, row.view.sourceId) &&
      row.until > this.now() &&
      row.view.expiresAt > this.now()
    );
  }
  async exchange(args: ShellExchange, link?: DiagnosticsLink): Promise<ShellReply> {
    if (
      this.stopped ||
      !link ||
      link.controllerId !== args.sourceId ||
      !this.nodes.admitsDiagnostics(link) ||
      !validText(args.agent, 480) ||
      args.targetId !== (await this.nodes.selfIdentity())
    )
      return refused;
    if (args.action === "request") {
      this.audit(args, "requested");
      const deny = (state: ShellReply["state"] = "refused") => {
        this.audit(args, "refused");
        return { state };
      };
      const p = await this.policy();
      const reason = blocked(p, args.sourceId);
      if (reason) return deny(reason);
      if (
        args.id !== undefined ||
        typeof args.ask !== "boolean" ||
        this.incoming.size + this.closing.size >= MAX_SESSIONS ||
        (args.containerEnvironmentId !== undefined && !isBackendId(args.containerEnvironmentId))
      )
        return deny();
      const target = safeLabel((await this.nodes.selfProfile()).displayName);
      const scope = await destination(this.storage, args.containerEnvironmentId).catch(() => null);
      const controller = this.nodes.listControllers().find((c) => c.controllerId === args.sourceId);
      if (
        !scope ||
        !controller ||
        !this.nodes.admitsDiagnostics(link) ||
        this.stopped ||
        this.incoming.size + this.closing.size >= MAX_SESSIONS ||
        p.revision !== this.revision
      )
        return deny();
      const id = randomUUID();
      const view: RemoteShellView = {
        ...identity(args),
        source: safeLabel(controller.displayName),
        target,
        id,
        scope: scope.scope,
        state: "pending",
        startedAt: this.now(),
        expiresAt: this.now() + APPROVAL,
      };
      const row: Incoming = {
        view,
        link,
        environmentId: args.containerEnvironmentId,
        destination: scope,
        until: this.now() + LEASE,
        output: "",
      };
      this.incoming.set(id, row);
      this.watch();
      if (p.mode === "ask" || args.ask) return { id, state: "pending", scope: view.scope };
      return this.open(row);
    }
    const row = args.id ? this.incoming.get(args.id) : undefined;
    if (
      !row ||
      row.link.digest !== link.digest ||
      row.view.sourceId !== args.sourceId ||
      row.view.targetId !== args.targetId ||
      row.view.agent !== args.agent
    )
      return refused;
    const current = row.environmentId
      ? await destination(this.storage, row.environmentId).catch(() => null)
      : row.destination;
    const p = await this.policy();
    if (!this.alive(row, p) || !current || current.containerId !== row.destination.containerId) {
      this.finish(row, "expired or revoked");
      return refused;
    }
    if (args.action === "close") {
      this.finish(row, "closed");
      return { state: "closed" };
    }
    if (args.action === "deny" || args.action === "approve") {
      if (row.view.state !== "pending") return refused;
      if (args.action === "deny") {
        this.finish(row, "denied");
        return { state: "closed" };
      }
      this.audit(row.view, "approved");
      return this.open(row);
    }
    row.until = this.now() + LEASE;
    if (args.action === "heartbeat") return { state: row.view.state };
    if (!row.process) return refused;
    try {
      if (args.action === "write") {
        if (!args.input || Buffer.byteLength(args.input) > 8192) return refused;
        row.process.pty.write(args.input);
      } else if (args.action === "interrupt") row.process.pty.write("\x03");
      else if (args.action !== "read") return refused;
      // Only reads drain the buffer. A lost response ends the session.
      let output = args.action === "read" ? row.output.slice(0, 16384) : "";
      if (/[\uD800-\uDBFF]$/.test(output)) output = output.slice(0, -1);
      row.output = row.output.slice(output.length);
      return { state: "open", output };
    } catch {
      this.finish(row, "failed");
      return refused;
    }
  }
  private open(row: Incoming): ShellReply {
    row.view = {
      ...row.view,
      state: "open",
      startedAt: this.now(),
      expiresAt: this.now() + LIFETIME,
    };
    try {
      row.process = row.destination.launch();
      row.process.pty.onExit(() => this.finish(row, "exited"));
      row.process.pty.onData((data) => {
        if (!this.incoming.has(row.view.id)) return;
        if (row.output.length + data.length > MAX_OUTPUT) {
          this.finish(row, "output limit");
          return;
        }
        row.output += data;
      });
      this.audit(row.view, "opened");
      return { state: "open", scope: row.view.scope, id: row.view.id };
    } catch {
      this.finish(row, "failed");
      return refused;
    }
  }
  async sweep() {
    const p = await this.policy();
    for (const row of Array.from(this.incoming.values()))
      if (!this.alive(row, p))
        this.finish(row, row.view.expiresAt <= this.now() ? "expired" : "disconnected");
    await Promise.all(
      Array.from(this.outgoing.values(), async (row) => {
        if (row.busy) return;
        try {
          if (!(await this.authorized(row))) {
            this.release(row, row.view.expiresAt <= this.now() ? "expired" : "revoked");
            return;
          }
          const result = await this.send(row, "heartbeat");
          if (result.state !== "pending" && result.state !== "open")
            this.release(row, "disconnected");
        } catch {
          this.release(row, "disconnected");
        }
      }),
    );
  }
}
