import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { createHash, randomUUID } from "node:crypto";
import { isBackendId, type BackendId } from "@orkestrator/protocol/federation";
import {
  remoteShellExchangeCommand,
  type RemoteAccessChange,
  type RemoteAccessView,
  type RemoteShellView,
  type ShellExchange,
  type ShellReply,
} from "@orkestrator/protocol/contract/domains/nodes";
import type { ShellAudit, ShellPolicy, StorageService } from "../storage/index.js";
import { ShellPolicyConflict } from "./shell-policy-conflict.js";
import type { NodeService } from "./node-service.js";
import type { NodeLink } from "./node-link.js";
import type { DiagnosticsLink } from "./diagnostics-link.js";
import { destination, type ShellDestination, type ShellProcess } from "./remote-shell-process.js";
import {
  couldUseShell,
  shellAgent,
  type ShellCaller,
  type ShellToolInput,
} from "./remote-shell-agent.js";

const APPROVAL = 90_000,
  LIFETIME = 30 * 60_000,
  LEASE = 15_000,
  // How long unread output outlives the shell.
  DRAIN = 60_000,
  MAX_SESSIONS = 12;
const MAX_OUTPUT = 128 * 1024;
const READ_UNITS = 16_384;
const STOP_ATTEMPTS = 3;
// A target answers a close before the source stops waiting for it.
const STOP_REPLY_MS = 8_000,
  // The last read waits for the stop too, but inside its own I/O timeout.
  READ_STOP_MS = 3_000,
  CLOSE_TIMEOUT_MS = 10_000,
  LAUNCH_TIMEOUT_MS = 15_000,
  IO_TIMEOUT_MS = 5_000;
const REQUESTS_PER_MINUTE = 20,
  MAX_RATE_KEYS = 256;
/** Finished sessions remembered so a late close is answered with what happened. */
const MAX_FINISHED = 64;
const UNCONFIRMED =
  "Access has ended, but the shell process is not confirmed stopped. Check the target machine.";
const refused = { state: "refused" } as const;
type Identity = Pick<ShellExchange, "sourceId" | "targetId" | "agent">;
type AuditSubject = Omit<ShellAudit, "at" | "outcome">;
/** Who is asking, from transport metadata only. Nothing set means read-only. */
export interface RemoteAccessActor {
  /** This machine's own desktop window. */
  desktop?: boolean;
  /** A command node whose confirmed key signed the request. */
  controllerId?: string;
  /** A command node whose key this machine has not confirmed. */
  unconfirmed?: boolean;
}
interface Incoming {
  view: RemoteShellView;
  link: DiagnosticsLink;
  until: number;
  destination: ShellDestination;
  environmentId?: string;
  launching?: boolean;
  process?: ShellProcess;
  output: string;
  /** Set once the shell has gone and only its unread output is left. */
  ended?: { reason: string; exitCode?: number };
  /** Set once the process is being stopped; the row is in `ending` until proven. */
  stop?: { attempts: number; failed: boolean; running?: Promise<boolean> };
}
interface Outgoing {
  view: RemoteShellView;
  link: NodeLink;
  epoch: number;
  remoteId: string;
  environmentId?: string;
  caller: ShellCaller;
  session: string;
  busy: boolean;
  /** The target said the shell is gone; the row lives on to read its output. */
  ended?: EndReason;
}
/** A request waiting for something. Revocation has no row to find yet, so it marks this. */
interface Admission {
  caller: ShellCaller;
  revoked: boolean;
}
const INELIGIBLE =
  "Remote shell requires an unrestricted interactive agent on a command node, in its current conversation. In such a tab it works while the turn is not in Plan mode and the tab keeps its default agent and approval mode; no other tab can use it. Continue without it.";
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
type EndReason = "exited" | "output limit" | "ended by the target";
/** A peer's reason is free text. Only a known one is kept, audited or shown. */
function endReason(reason: string | undefined): EndReason {
  return reason === undefined || reason === "exited"
    ? "exited"
    : reason === "output limit"
      ? reason
      : "ended by the target";
}
function identity({ sourceId, targetId, agent }: Identity) {
  return { sourceId, targetId, agent };
}
/** A session answers only the link, agent and pair of machines it was opened for. */
function belongs(row: Pick<Incoming, "link" | "view">, args: Identity, link: DiagnosticsLink) {
  return (
    row.link.digest === link.digest &&
    row.view.sourceId === args.sourceId &&
    row.view.targetId === args.targetId &&
    row.view.agent === args.agent
  );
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
function subject(row: Incoming | Outgoing): AuditSubject {
  const remoteId = "remoteId" in row ? row.remoteId : row.view.id;
  return {
    ...identity(row.view),
    scope: scopeOf(row.environmentId),
    // The same on both machines, and useless as a session id.
    ref: createHash("sha256").update(remoteId).digest("hex").slice(0, 12),
  };
}
function scopeOf(environmentId?: string) {
  return environmentId ? `container:${environmentId}` : "machine";
}
async function within<T>(work: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => (timer = setTimeout(() => resolve(late), ms))),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const POLICY_RANK = { off: 0, ask: 1, always: 2 };
const NOT_RECORDED = "The change could not be recorded, so nothing changed.";
function replyError(state: ShellReply["state"]) {
  return state === "off"
    ? "No Orkestrator shell on the target machine."
    : state === "disabled"
      ? "Remote access disabled for this machine."
      : "Shell request refused or expired. Check the controller in Remote access on the target.";
}

// There is no approval token. The trusted UI consumes the local pending row,
// and only its pinned link can consume the independently minted leaf row.
//
// Ending a session is two facts, audited apart: access goes at once, and the
// process is stopped when that is proven. An unproven stop stays in `ending`,
// is retried, counts toward the session limit and shows as `closing`.
export class RemoteAccess {
  private incoming = new Map<string, Incoming>();
  private outgoing = new Map<string, Outgoing>();
  private ending = new Map<string, Incoming>();
  /** Sessions whose process is known to be gone, oldest first. */
  private finished = new Map<string, Pick<Incoming, "link" | "view">>();
  private admissions = new Set<Admission>();
  private rates = new Map<string, number[]>();
  private timer?: ReturnType<typeof setTimeout>;
  private unwatch?: () => void;
  private sweepTask?: Promise<void>;
  /** Shut down: no more access. */
  private stopped = false;
  /**
   * The last audit write failed, and every session was ended for it. Each new
   * one records itself before it does anything, so none opens until the store
   * works again; ending access and stopping processes never wait for that.
   */
  private auditFailed = false;
  private closing = new Set<Promise<unknown>>();
  private revision = 0;
  private lastMode?: ShellPolicy["mode"];
  constructor(
    private nodes: NodeService,
    private storage: StorageService,
    private now = Date.now,
    private resolve: typeof destination = destination,
  ) {
    this.unpair = nodes.onShellControllerPaired((id) => void this.track(this.unblockPaired(id)));
  }
  private unpair: () => void;
  private entry(who: AuditSubject, outcome: string): ShellAudit {
    return { ...who, at: this.now(), outcome };
  }
  private audit(who: AuditSubject, outcome: string) {
    this.storage.nodes.auditShell(this.entry(who, outcome));
    this.auditFailed = false;
  }
  /** Keeps shutdown waiting for `work`, which must not reject. */
  private track<T>(work: Promise<T>): Promise<T> {
    this.closing.add(work);
    void work.finally(() => this.closing.delete(work)).catch(() => undefined);
    return work;
  }
  // A connection epoch is a fence even when the replacement link reaches the
  // same installation. The leaf lease covers a split or a dead source.
  private watch() {
    if (this.stopped || this.timer || this.sweepTask) return;
    const rows = this.incoming.size + this.outgoing.size;
    if (!rows) {
      this.unwatch?.();
      this.unwatch = undefined;
      if (!Array.from(this.ending.values()).some((row) => this.retries(row))) return;
    } else this.unwatch ??= this.watchControllers();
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
  /** Ends a controller's shells once it detaches, or its trusted key goes with its link. */
  private watchControllers(): () => void {
    const end = (id: string) => {
      for (const row of Array.from(this.incoming.values()))
        if (row.view.sourceId === id) void this.finish(row, "detached");
    };
    const stops = [this.nodes.onControllerDetached(end), this.nodes.onControllerLinkReleased(end)];
    return () => stops.forEach((stop) => stop());
  }
  private revokeAll(reason: string) {
    for (const admission of this.admissions) admission.revoked = true;
    for (const row of Array.from(this.incoming.values())) void this.finish(row, reason);
    for (const row of Array.from(this.outgoing.values())) void this.release(row, reason);
  }
  revoke(environmentId: string, tabId: string) {
    const match = (caller: ShellCaller) =>
      caller.environmentId === environmentId && caller.tabId === tabId;
    for (const admission of this.admissions) if (match(admission.caller)) admission.revoked = true;
    for (const row of Array.from(this.outgoing.values()))
      if (match(row.caller)) void this.release(row, "revoked");
  }
  async dispose() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.unwatch?.();
    this.unpair();
    this.revokeAll("shutdown");
    const finished = (async () => {
      await this.sweepTask;
      await Promise.all(this.closing);
      await Promise.all(Array.from(this.ending.values(), (row) => this.settle(row)));
    })();
    await within(finished, CLOSE_TIMEOUT_MS, undefined);
  }
  // Revocation must still finish for every row when storage fails. Admission
  // and approval writes above the process boundary fail closed instead.
  private recordEnd(who: AuditSubject, outcome: string) {
    try {
      this.audit(who, outcome);
    } catch {
      if (this.auditFailed) return;
      this.auditFailed = true;
      this.revokeAll("audit unavailable");
    }
  }
  /** Ends access now. Resolves true once the process is known to have stopped. */
  private finish(row: Incoming, outcome: string): Promise<boolean> {
    const held = this.incoming.delete(row.view.id);
    row.output = "";
    const stopped = this.stopProcess(row);
    if (held && !row.ended) this.recordEnd(subject(row), outcome);
    return stopped;
  }
  private stopProcess(row: Incoming): Promise<boolean> {
    if (!row.process) {
      this.remember(row);
      return Promise.resolve(true);
    }
    if (!row.stop) {
      row.stop = { attempts: 0, failed: false };
      this.ending.set(row.view.id, row);
    }
    return this.settle(row);
  }
  private settle(row: Incoming): Promise<boolean> {
    const stop = row.stop;
    if (!stop || !this.ending.has(row.view.id)) return Promise.resolve(true);
    stop.running ??= this.track(
      (async () => {
        stop.attempts++;
        const confirmed = await row.process!.stop().catch(() => false);
        stop.running = undefined;
        if (confirmed) {
          this.ending.delete(row.view.id);
          this.remember(row);
          this.recordEnd(subject(row), "process stopped");
        } else {
          if (!stop.failed) this.recordEnd(subject(row), "stop unconfirmed");
          stop.failed = true;
          this.watch();
        }
        return confirmed;
      })(),
    );
    return stop.running;
  }
  private remember({ link, view }: Incoming) {
    this.finished.set(view.id, { link, view });
    if (this.finished.size > MAX_FINISHED) this.finished.delete(this.finished.keys().next().value!);
  }
  private retries(row: Incoming) {
    return !!row.stop?.failed && row.stop.attempts < STOP_ATTEMPTS;
  }
  /** The shell went away on its own, or wrote too much. Its output stays readable. */
  private exited(row: Incoming, reason: string, exitCode?: number) {
    if (row.ended || !this.incoming.has(row.view.id)) return;
    row.ended = { reason, ...(exitCode === undefined ? {} : { exitCode }) };
    row.view = {
      ...row.view,
      expiresAt: Math.min(row.view.expiresAt, this.now() + DRAIN),
    };
    void this.stopProcess(row);
    this.recordEnd(subject(row), reason);
  }
  /** Ends access now. Resolves true only when the target says the process is gone. */
  private release(
    row: Outgoing,
    outcome: string,
    action: "deny" | "close" = "close",
  ): Promise<boolean> {
    if (!this.outgoing.delete(row.view.id)) return Promise.resolve(true);
    // A busy pending row can be mid-approval, so its shell can already exist.
    const launched = row.view.state === "open" || row.busy;
    const reply: Promise<ShellReply["state"]> = this.connected(row)
      ? this.send(row, action, CLOSE_TIMEOUT_MS).then(
          (result) => result.state,
          () => "closing",
        )
      : Promise.resolve("closing");
    this.recordEnd(subject(row), row.ended ?? outcome);
    if (!launched) {
      void this.track(reply);
      return Promise.resolve(true);
    }
    return this.track(
      reply.then((state) => {
        // Anything else, "refused" included, says nothing about the process.
        this.recordStop(row, state === "closed");
        return state === "closed";
      }),
    );
  }
  private recordStop(row: Outgoing, stopped: boolean) {
    this.recordEnd(subject(row), stopped ? "process stopped" : "stop unconfirmed");
  }
  private connected(row: Outgoing) {
    return (
      this.nodes.mode() === "command" &&
      this.nodes.link(row.view.targetId as BackendId) === row.link &&
      isActive(row.link) &&
      row.epoch === row.link.view.epoch
    );
  }
  private send(
    row: Outgoing,
    action: ShellExchange["action"],
    timeoutMs = IO_TIMEOUT_MS,
    input?: string,
  ) {
    return row.link.invokeCommand(
      remoteShellExchangeCommand,
      {
        ...identity(row.view),
        action,
        id: row.remoteId,
        ...(input !== undefined ? { input } : {}),
      },
      { timeoutMs },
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
      if (tighter || blocked(next, row.view.sourceId)) void this.finish(row, "revoked");
    for (const row of Array.from(this.outgoing.values()))
      if (tighter || blocked(next, row.view.targetId)) void this.release(row, "revoked");
  }
  async view(pendingOnly = false, actor: RemoteAccessActor = {}): Promise<RemoteAccessView> {
    const nodeId = await this.nodes.selfIdentity();
    const machines = pendingOnly
      ? []
      : this.nodes.isLeaf()
        ? this.nodes.listControllers().map((c) => {
            const key = this.nodes.shellController(c.controllerId);
            const name = safeLabel(c.displayName);
            return { id: c.controllerId, name, ...(key ? { key } : {}) };
          })
        : (await this.nodes.listNodes()).nodes.map((n) => ({
            id: n.nodeId,
            name: safeLabel(n.displayName),
          }));
    const p = await this.policy();
    const sessions = pendingOnly
      ? Array.from(this.outgoing.values())
          .filter((row) => row.view.state === "pending" && !row.busy)
          .filter((row) => row.view.expiresAt > this.now())
          .map((row) => row.view)
      : [
          ...[...this.outgoing.values(), ...this.incoming.values()]
            .filter((row) => row.view.state === "open" && !row.ended)
            .map((row) => row.view),
          ...Array.from(this.ending.values())
            .filter((row) => row.stop?.failed)
            .map((row) => ({ ...row.view, state: "closing" as const })),
        ];
    const blocks = !!actor.controllerId && p.disabled.includes(actor.controllerId);
    return {
      nodeId,
      mode: p.mode,
      revision: p.revision,
      disabled: p.disabled,
      machines,
      sessions,
      ...(this.nodes.mode() !== "leaf" ? { fingerprint: this.nodes.shellFingerprint() } : {}),
      changes: actor.desktop
        ? "allowed"
        : actor.controllerId
          ? blocks
            ? "blocked"
            : "allowed"
          : actor.unconfirmed
            ? "unconfirmed"
            : "desktop",
      unblock: !!actor.desktop || (!!actor.controllerId && !blocks && this.nodes.portable),
      auditFailed: this.auditFailed,
    };
  }
  async manage(change: RemoteAccessChange, actor: RemoteAccessActor) {
    if (!actor.desktop && (!actor.controllerId || !["policy", "terminate"].includes(change.action)))
      throw new Error("Remote access changes require the command machine's local desktop.");
    if (change.nodeId !== (await this.nodes.selfIdentity()))
      throw new Error("Wrong remote access owner.");
    if (this.stopped) throw new Error("Remote access is shutting down.");
    const { action, id } = change;
    if (action === "policy") return this.changePolicy(change, actor);
    const row = id ? this.outgoing.get(id) : undefined;
    const target = id ? (this.incoming.get(id) ?? this.ending.get(id)) : undefined;
    const terminated = async (work: Promise<boolean>) => {
      if (!(await within(work, STOP_REPLY_MS, false))) throw new Error(UNCONFIRMED);
      return { ok: true };
    };
    const { controllerId } = actor;
    if (!actor.desktop && controllerId && (await this.policy()).disabled.includes(controllerId)) {
      // A blocked controller can still end what it started, and nothing else.
      if (!target || target.view.sourceId !== controllerId)
        throw new Error("This machine blocks remote access changes from the command node.");
    }
    if (action === "terminate" && target) return terminated(this.finish(target, "terminated"));
    if (!row) throw new Error("Shell request no longer available.");
    if (action === "terminate") return terminated(this.release(row, "terminated"));
    if (row.view.state !== "pending" || row.busy || row.view.expiresAt <= this.now())
      throw new Error("Approval already used or expired.");
    if (action === "deny") {
      void this.release(row, "denied", "deny");
      return { ok: true };
    }
    if (action !== "approve") throw new Error("Invalid decision.");
    // Claim before the first await. The target also checks its own deadline.
    row.busy = true;
    try {
      if (!(await this.authorized(row))) throw new Error();
      this.audit(subject(row), "approved");
      const result = await this.send(row, "approve", LAUNCH_TIMEOUT_MS);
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
      this.audit(subject(row), "opened");
      return { ok: true };
    } catch {
      void this.release(row, "refused");
      throw new Error("Shell request expired or refused.");
    } finally {
      row.busy = false;
    }
  }
  private async changePolicy(change: RemoteAccessChange, actor: RemoteAccessActor) {
    const { mode, revision, disabled, nodeId, controllers = [] } = change;
    if (
      !mode ||
      revision === undefined ||
      !disabled ||
      disabled.length > 512 ||
      !disabled.every(isBackendId) ||
      // A key is confirmed on this machine, for a controller it lets in.
      (controllers.length &&
        (!actor.desktop ||
          mode === "off" ||
          controllers.length > 512 ||
          controllers.some(({ id }) => disabled.some((peer) => peer === id))))
    )
      throw new Error("Invalid remote access policy.");
    const p = await this.policy();
    if (p.revision !== revision) throw new ShellPolicyConflict();
    const next = { mode, revision, disabled: Array.from(new Set(disabled)) };
    const unblocked = p.disabled.some((peer) => !next.disabled.some((kept) => kept === peer));
    if (!actor.desktop) {
      if (actor.controllerId && p.disabled.includes(actor.controllerId))
        throw new Error("This machine blocks remote access changes from the command node.");
      if (unblocked && !this.nodes.portable)
        throw new Error("Only the machine's own desktop can unblock a command node.");
    }
    // Matched before anything is saved: a key that changed since the user
    // looked at it stops the whole change.
    const reviewed = this.nodes.reviewShellControllers(controllers);
    if (!reviewed) throw new Error("A command node's key changed. Check it and try again.");
    const looser = unblocked || controllers.length > 0 || POLICY_RANK[mode] > POLICY_RANK[p.mode];
    this.savePolicy(
      next,
      {
        // The controller that asked, or this machine's own desktop.
        sourceId: actor.desktop ? nodeId : (actor.controllerId ?? nodeId),
        targetId: nodeId,
        agent: "settings",
      },
      `policy ${mode}, ${next.disabled.length} blocked` +
        (reviewed.size ? `, ${reviewed.size} key${reviewed.size === 1 ? "" : "s"} reviewed` : ""),
      looser,
    );
    await this.nodes.confirmShellControllers(reviewed);
    return { ok: true };
  }
  /** Saves and applies a policy with its audit event, or neither. */
  private savePolicy(next: ShellPolicy, who: AuditSubject, outcome: string, looser: boolean) {
    try {
      this.storage.nodes.saveShellPolicy(next, this.entry(who, outcome));
      this.auditFailed = false;
    } catch (error) {
      if (error instanceof ShellPolicyConflict) throw error;
      // Taking access away must work without the audit store. Giving it must not.
      if (looser) throw new Error(NOT_RECORDED, { cause: error });
      this.storage.nodes.saveShellPolicy(next);
      this.recordEnd(who, outcome);
    }
    this.applyPolicy({ ...next, revision: next.revision + 1 });
  }
  /**
   * A fresh single-use code from the worker's own terminal is its user letting
   * this controller in, and the only way back for the last one it blocked.
   */
  private async unblockPaired(id: BackendId) {
    try {
      const p = await this.policy();
      if (this.stopped || !p.disabled.includes(id)) return;
      const targetId = await this.nodes.selfIdentity();
      const disabled = p.disabled.filter((peer) => peer !== id);
      this.savePolicy(
        { ...p, disabled },
        { sourceId: id, targetId, agent: "pairing" },
        `policy ${p.mode}, ${disabled.length} blocked`,
        true,
      );
    } catch {
      // Still blocked. Another code can be redeemed.
    }
  }
  private async authorized(row: Outgoing) {
    const actor = await shellAgent(this.storage, row.caller);
    const p = await this.policy();
    return (
      !this.stopped &&
      row.caller.live?.() !== false &&
      actor?.agent === row.view.agent &&
      actor.session === row.session &&
      this.outgoing.has(row.view.id) &&
      this.connected(row) &&
      row.view.expiresAt > this.now() &&
      !blocked(p, row.view.targetId)
    );
  }
  /** Whether to list the tool: false where {@link tool} would refuse for as long as the tab lives. */
  async offered(caller: ShellCaller): Promise<boolean> {
    return this.nodes.mode() === "command" && couldUseShell(this.storage, caller);
  }
  /** The caller's agent, if this credential belongs to the tab's current conversation. */
  private async eligible(caller: ShellCaller) {
    const actor = await shellAgent(this.storage, caller);
    return actor &&
      caller.live?.() !== false &&
      caller.conversation === actor.session &&
      validText(actor.agent, 480) &&
      !this.stopped &&
      this.nodes.mode() === "command"
      ? actor
      : null;
  }
  async tool(caller: ShellCaller, args: ShellToolInput): Promise<Record<string, unknown>> {
    if (!["list", "request", "read", "write", "interrupt", "close"].includes(args.action))
      return { error: "Unknown shell operation." };
    if (args.action === "request") return this.request(caller, args);
    const actor = await this.eligible(caller);
    if (!actor) return { error: INELIGIBLE };
    if (args.action === "list") {
      const p = await this.policy();
      return {
        mode: p.mode,
        machines: (await this.nodes.listNodes()).nodes
          .filter((n) => !blocked(p, n.nodeId) && isActive(this.nodes.link(n.nodeId)))
          .map((n) => ({ targetId: n.nodeId, name: safeLabel(n.displayName) })),
      };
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
    if (args.action === "close")
      return (await this.release(row, "closed"))
        ? { state: "closed" }
        : { state: "closing", error: UNCONFIRMED };
    if (!(await this.authorized(row))) {
      void this.release(row, "revoked");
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
        IO_TIMEOUT_MS,
        args.action === "write" ? args.input : undefined,
      );
      if (!this.outgoing.has(row.view.id) || !this.connected(row)) throw new Error();
      if (result.state === "open") return { state: "open", output: result.output ?? "" };
      if (!["exited", "closed", "closing"].includes(result.state)) throw new Error();
      row.ended = endReason(result.reason);
      if (args.action !== "read")
        return {
          state: "exited",
          error: "The shell has exited. Nothing was sent. Read its remaining output.",
        };
      if (result.state !== "exited") {
        this.outgoing.delete(row.view.id);
        this.recordEnd(subject(row), row.ended);
        this.recordStop(row, result.state === "closed");
      }
      return {
        state: result.state,
        output: result.output ?? "",
        reason: row.ended,
        ...(result.state === "closing" ? { error: UNCONFIRMED } : {}),
        ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
      };
    } catch {
      void this.release(row, "disconnected");
      return { error: "Shell closed. Delivery unknown. Do not retry input." };
    } finally {
      row.busy = false;
    }
  }
  /** Bounds one tab's requests, so an agent cannot flood the user or a target. */
  private limited(caller: ShellCaller) {
    const now = this.now();
    for (const [key, times] of Array.from(this.rates))
      if (times.every((at) => now - at >= 60_000)) this.rates.delete(key);
    const key = `${caller.environmentId}\0${caller.tabId}`;
    const recent = (this.rates.get(key) ?? []).filter((at) => now - at < 60_000);
    if (
      recent.length >= REQUESTS_PER_MINUTE ||
      (!this.rates.has(key) && this.rates.size >= MAX_RATE_KEYS)
    )
      return true;
    this.rates.set(key, [...recent, now]);
    return false;
  }
  private async request(caller: ShellCaller, args: ShellToolInput) {
    const admission: Admission = { caller, revoked: false };
    this.admissions.add(admission);
    const who: AuditSubject = {
      sourceId: "unknown",
      targetId: isBackendId(args.targetId) ? args.targetId : "invalid",
      agent: safeLabel(`${caller.environmentId} / ${caller.tabId}`),
      scope: isBackendId(args.containerEnvironmentId)
        ? scopeOf(args.containerEnvironmentId)
        : args.containerEnvironmentId === undefined
          ? scopeOf()
          : "invalid",
    };
    // Every refusal goes through here, so each attempt leaves its outcome.
    const fail = (error: string) => {
      this.recordEnd(who, "refused");
      return { error };
    };
    try {
      who.sourceId = await this.nodes.selfIdentity();
      const actor = await this.eligible(caller);
      if (actor) who.agent = actor.agent;
      this.audit(who, "requested");
      if (!actor) return fail(INELIGIBLE);
      return await this.admit(admission, actor, args, who, fail);
    } catch {
      return fail("Remote shell unavailable.");
    } finally {
      this.admissions.delete(admission);
    }
  }
  private async admit(
    admission: Admission,
    actor: { agent: string; session: string },
    args: ShellToolInput,
    who: AuditSubject,
    fail: (error: string) => { error: string },
  ): Promise<Record<string, unknown>> {
    const { targetId, purpose, containerEnvironmentId } = args;
    if (
      !isBackendId(targetId) ||
      !validText(purpose, 500) ||
      (containerEnvironmentId !== undefined && !isBackendId(containerEnvironmentId))
    )
      return fail("Expected a target and a short single-line purpose.");
    if (this.admissions.size > MAX_SESSIONS || this.limited(admission.caller))
      return fail("Too many requests.");
    const source = safeLabel((await this.nodes.selfProfile()).displayName);
    const node = (await this.nodes.listNodes()).nodes.find((n) => n.nodeId === targetId);
    const policy = await this.policy();
    const link = this.nodes.link(targetId);
    if (blocked(policy, targetId))
      return fail("No Orkestrator shell. Remote access is disabled on the source.");
    if (!node || !isActive(link) || this.nodes.mode() !== "command" || this.stopped)
      return fail("Target requires an attached HTTPS connection.");
    if (this.outgoing.size + this.admissions.size + this.closing.size > MAX_SESSIONS)
      return fail("Too many shell sessions.");
    if (admission.revoked) return fail("Shell revoked.");
    const epoch = link.view.epoch;
    const party = { sourceId: who.sourceId, targetId, agent: actor.agent };
    let result: ShellReply;
    try {
      result = await link.invokeCommand(
        remoteShellExchangeCommand,
        {
          ...party,
          action: "request",
          ask: policy.mode === "ask",
          ...(containerEnvironmentId ? { containerEnvironmentId } : {}),
        },
        { timeoutMs: LAUNCH_TIMEOUT_MS },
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
      caller: admission.caller,
      session: actor.session,
      remoteId: result.id,
      ...(containerEnvironmentId ? { environmentId: containerEnvironmentId } : {}),
      busy: false,
      view: {
        ...party,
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
      admission.revoked ||
      this.stopped ||
      !this.connected(row) ||
      !(await this.authorized(row).catch(() => false)) ||
      !this.outgoing.has(id) ||
      this.revision !== policy.revision ||
      (!pending && policy.mode === "ask")
    ) {
      void this.release(row, "revoked");
      return { error: "Shell refused. Policy or connection changed." };
    }
    if (!pending) {
      try {
        this.audit(subject(row), "opened");
      } catch {
        void this.release(row, "audit unavailable");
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
  /** The row's destination still resolves to the container it was approved for. */
  private async unmoved(row: Incoming) {
    if (!row.environmentId) return true;
    const current = await this.resolve(this.storage, row.environmentId).catch(() => null);
    return current?.containerId === row.destination.containerId;
  }
  async exchange(args: ShellExchange, link?: DiagnosticsLink): Promise<ShellReply> {
    if (args.action === "request") return this.admitIncoming(args, link);
    if (!(await this.proven(args, link))) return refused;
    const past = args.action === "close" && args.id ? this.finished.get(args.id) : undefined;
    const held = args.id ? (this.incoming.get(args.id) ?? this.ending.get(args.id)) : undefined;
    // Its own access ended first; the source still learns the process is gone.
    if (!held && past && belongs(past, args, link!)) return { state: "closed" };
    if (!held || !belongs(held, args, link!)) return refused;
    const row = held;
    // Stopping takes nothing but the identity above: no policy can refuse it.
    if (args.action === "close" || (args.action === "deny" && row.view.state === "pending")) {
      const outcome = args.action === "deny" ? "denied" : "closed";
      const stopped = await within(this.finish(row, outcome), STOP_REPLY_MS, false);
      return { state: stopped ? "closed" : "closing" };
    }
    if (!this.incoming.has(row.view.id)) return refused;
    const unmoved = await this.unmoved(row);
    if (!this.alive(row, await this.policy()) || !unmoved) {
      void this.finish(row, "expired or revoked");
      return refused;
    }
    if (args.action === "approve") {
      if (row.view.state !== "pending" || row.launching) return refused;
      this.audit(subject(row), "approved");
      return this.open(row);
    }
    row.until = this.now() + LEASE;
    if (args.action === "heartbeat")
      return row.ended
        ? { state: "exited", reason: row.ended.reason }
        : { state: row.view.state === "open" ? "open" : "pending" };
    if (!row.process || row.view.state !== "open") return refused;
    try {
      if (args.action === "read") return await this.read(row);
      if (args.action !== "write" && args.action !== "interrupt") return refused;
      if (args.action === "write" && (!args.input || Buffer.byteLength(args.input) > 8192))
        return refused;
      if (row.ended) return { state: "exited", reason: row.ended.reason };
      row.process.write(args.action === "write" ? args.input! : "\x03");
      return { state: "open", output: "" };
    } catch {
      void this.finish(row, "failed");
      return refused;
    }
  }
  // Only reads drain the buffer. A lost response loses that slice.
  private async read(row: Incoming): Promise<ShellReply> {
    let output = row.output.slice(0, READ_UNITS);
    // Half a character waits for its other half, unless none is coming.
    if (/[\uD800-\uDBFF]$/.test(output) && (!row.ended || output.length < row.output.length))
      output = output.slice(0, -1);
    row.output = row.output.slice(output.length);
    if (!row.ended) return { state: "open", output };
    if (row.output) return { state: "exited", output, ...row.ended };
    const stopped = await within(this.finish(row, row.ended.reason), READ_STOP_MS, false);
    return { state: stopped ? "closed" : "closing", output, ...row.ended };
  }
  private async proven(args: ShellExchange, link?: DiagnosticsLink) {
    return (
      // Shutdown refuses everything except learning that a shell has stopped.
      (!this.stopped || args.action === "close") &&
      !!link &&
      link.controllerId === args.sourceId &&
      this.nodes.admitsDiagnostics(link) &&
      validText(args.agent, 480) &&
      args.targetId === (await this.nodes.selfIdentity())
    );
  }
  private async admitIncoming(args: ShellExchange, link?: DiagnosticsLink): Promise<ShellReply> {
    const who: AuditSubject = {
      // Only the link proves a source. An unproven name is not worth recording.
      sourceId: link?.controllerId ?? "unverified",
      targetId: await this.nodes.selfIdentity(),
      agent: validText(args.agent, 480) ? args.agent : "invalid",
      scope:
        args.containerEnvironmentId === undefined || isBackendId(args.containerEnvironmentId)
          ? scopeOf(args.containerEnvironmentId)
          : "invalid",
    };
    const deny = (state: ShellReply["state"] = "refused"): ShellReply => {
      this.recordEnd(who, "refused");
      return { state };
    };
    try {
      this.audit(who, "requested");
      const p = await this.policy();
      if (!link || !(await this.proven(args, link))) {
        // A new, unconfirmed attachment still gets the default-off reason.
        return deny(p.mode === "off" ? "off" : "refused");
      }
      const reason = blocked(p, args.sourceId);
      if (reason) return deny(reason);
      const full = () =>
        new Set([...this.incoming.keys(), ...this.ending.keys()]).size >= MAX_SESSIONS;
      if (
        args.id !== undefined ||
        typeof args.ask !== "boolean" ||
        full() ||
        (args.containerEnvironmentId !== undefined && !isBackendId(args.containerEnvironmentId))
      )
        return deny();
      const target = safeLabel((await this.nodes.selfProfile()).displayName);
      const scope = await this.resolve(this.storage, args.containerEnvironmentId).catch(() => null);
      const controller = this.nodes.listControllers().find((c) => c.controllerId === args.sourceId);
      if (
        !scope ||
        !controller ||
        !this.nodes.admitsDiagnostics(link) ||
        this.stopped ||
        full() ||
        p.revision !== this.revision
      )
        return deny();
      const id = randomUUID();
      const row: Incoming = {
        view: {
          ...identity(args),
          source: safeLabel(controller.displayName),
          target,
          id,
          scope: scope.scope,
          state: "pending",
          startedAt: this.now(),
          expiresAt: this.now() + APPROVAL,
        },
        link,
        ...(args.containerEnvironmentId ? { environmentId: args.containerEnvironmentId } : {}),
        destination: scope,
        until: this.now() + LEASE,
        output: "",
      };
      this.incoming.set(id, row);
      this.watch();
      if (p.mode === "ask" || args.ask) return { id, state: "pending", scope: row.view.scope };
      return await this.open(row);
    } catch {
      return deny();
    }
  }
  // From `launch()` on, whatever ends the row also stops the process.
  private async open(row: Incoming): Promise<ShellReply> {
    row.launching = true;
    row.until = this.now() + LEASE;
    row.view = { ...row.view, expiresAt: this.now() + APPROVAL };
    try {
      const shell = (row.process = row.destination.launch());
      await shell.ready;
      const unmoved = await this.unmoved(row);
      if (!this.alive(row, await this.policy()) || !unmoved || this.stopped) throw new Error();
      this.audit(subject(row), "opened");
      row.view = {
        ...row.view,
        state: "open",
        startedAt: this.now(),
        expiresAt: this.now() + LIFETIME,
      };
      row.until = this.now() + LEASE;
      shell.onExit(({ exitCode }) => this.exited(row, "exited", exitCode));
      shell.onData((data) => {
        if (row.ended || !this.incoming.has(row.view.id)) return;
        row.output += data.slice(0, MAX_OUTPUT - row.output.length);
        if (row.output.length >= MAX_OUTPUT) this.exited(row, "output limit");
      });
      return { state: "open", scope: row.view.scope, id: row.view.id };
    } catch {
      void this.finish(row, "failed");
      return refused;
    } finally {
      row.launching = false;
    }
  }
  async sweep() {
    for (const row of Array.from(this.ending.values()))
      if (this.retries(row)) void this.settle(row);
    const p = await this.policy();
    for (const row of Array.from(this.incoming.values()))
      if (!this.alive(row, p))
        void this.finish(row, row.view.expiresAt <= this.now() ? "expired" : "disconnected");
    await Promise.all(
      Array.from(this.outgoing.values(), async (row) => {
        if (row.busy) return;
        try {
          if (!(await this.authorized(row))) {
            void this.release(row, row.view.expiresAt <= this.now() ? "expired" : "revoked");
            return;
          }
          const result = await this.send(row, "heartbeat");
          if (result.state === "exited") row.ended = endReason(result.reason);
          else if (result.state !== "pending" && result.state !== "open")
            void this.release(row, "disconnected");
        } catch {
          void this.release(row, "disconnected");
        }
      }),
    );
  }
}
