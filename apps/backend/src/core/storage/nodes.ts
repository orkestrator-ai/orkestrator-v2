import type { RemoteShellMode } from "@orkestrator/protocol/contract/domains/nodes";
import type { NodeAttachments, NodeRegistry } from "@orkestrator/protocol/command-nodes";
import {
  parseControllerSettingsStore,
  type ControllerSettingsStore,
} from "@orkestrator/protocol/controller-settings";
import {
  applyRepositoryEnvironmentOrder,
  parsePortalLayout,
  type PortalLayout,
  type PortalLayoutUpdate,
  type RepositoryEnvironmentOrderUpdate,
} from "@orkestrator/protocol/portal-layout";

import {
  parseFleetUpdatePolicy,
  type FleetUpdatePolicy,
} from "@orkestrator/protocol/fleet-currency";

import {
  readStoredNodeAttachments,
  readStoredNodeRegistry,
  ShellPolicyConflict,
} from "../nodes/index.js";
import type { StorageContext } from "./context.js";
import { createLogger } from "@orkestrator/protocol/logger";

export type ShellPolicy = { mode: RemoteShellMode; disabled: string[]; revision: number };
export type ShellAudit = {
  at: number;
  sourceId: string;
  targetId: string;
  agent: string;
  outcome: string;
  /** `machine`, or `container:<environment id>`. */
  scope?: string;
  /** Correlates one session's events across both machines; not its id. */
  ref?: string;
  /** Repeats of the same attempt folded into this event, the last at `lastAt`. */
  count?: number;
  lastAt?: number;
};
/** Attempts have their own budget, so a noisy agent cannot push out who had access. */
const SHELL_AUDIT_ATTEMPTS = 100;
const SHELL_AUDIT_ACCESS = 400;
const SHELL_AUDIT_FOLD_MS = 60_000;
const isShellAttempt = (event: ShellAudit) =>
  event.outcome === "requested" || event.outcome === "refused";

/** Appends one event in place, folding repeated attempts and trimming each budget. */
export function appendShellAudit(events: ShellAudit[], entry: ShellAudit) {
  const attempt = isShellAttempt(entry);
  const repeated =
    attempt &&
    !entry.ref &&
    events.findLast(
      (event) =>
        !event.ref &&
        event.outcome === entry.outcome &&
        event.sourceId === entry.sourceId &&
        event.targetId === entry.targetId &&
        event.agent === entry.agent &&
        event.scope === entry.scope &&
        entry.at - event.at < SHELL_AUDIT_FOLD_MS,
    );
  if (repeated) {
    repeated.count = (repeated.count ?? 1) + 1;
    repeated.lastAt = entry.at;
    return;
  }
  events.push(entry);
  const limit = attempt ? SHELL_AUDIT_ATTEMPTS : SHELL_AUDIT_ACCESS;
  if (events.filter((event) => isShellAttempt(event) === attempt).length > limit)
    events.splice(
      events.findIndex((event) => isShellAttempt(event) === attempt),
      1,
    );
}
const defaultPolicy = (): ShellPolicy => ({ mode: "off", disabled: [], revision: 0 });

const log = createLogger("storage");

/** Result of a registry or attachment mutation: `next: null` writes nothing. */
export interface NodeStoreMutation<TStore, TResult> {
  next: TStore | null;
  result: TResult;
}

/**
 * Command-node stores.
 *
 * - `node-registry` (command node): the nodes this backend controls, with
 *   their routes and gateway credentials. Written only through the
 *   sensitive writer; credentials never leave the backend (see
 *   `nodes/node-views.ts` for the client projection).
 * - `node-attachments` (leaf): the command nodes attached to this backend
 *   and when each last contacted it. No credentials.
 */
/**
 * Where a leaf agent's mail goes when a command node's coordinator should get
 * it (see `nodes/node-mail.ts`). Set by the backend; absent in fixtures.
 */
export interface NodeMailRouter {
  route(input: {
    fromEnvironmentId: string;
    fromTabId?: string;
    toEnvironmentId: string;
    replyToMessageId?: string;
  }): Promise<{ controllerId: string; controllerName?: string } | null>;
  enqueue(
    destination: { controllerId: string },
    item: {
      requestId: string;
      fromEnvironmentId: string;
      fromTabId: string;
      allowLocalFallback?: false;
      subject?: string;
      body: string;
      /** See `AgentMailMessage.needsUser`. */
      needsUser?: true;
    },
  ): Promise<{ seq: number }>;
}

export class NodesRepository {
  constructor(private readonly context: StorageContext) {}

  private reportedDroppedNodes = false;
  /** Leaf → command node mail routing; consulted by the agent mail tools. */
  nodeMailRouter: NodeMailRouter | null = null;

  private shellPolicyFile(): string {
    return this.context.file("remote-access.json");
  }
  private shellAuditFile(): string {
    return this.context.file("remote-shell-audit.json");
  }
  async shellPolicy(): Promise<ShellPolicy> {
    const value = await this.context.loadJson(this.shellPolicyFile(), defaultPolicy);
    if (
      !value ||
      !["off", "ask", "always"].includes(value.mode) ||
      !Number.isSafeInteger(value.revision) ||
      !Array.isArray(value.disabled) ||
      !value.disabled.every((id) => typeof id === "string")
    )
      return defaultPolicy();
    return value;
  }
  /**
   * Saves the policy and its audit event in one transaction, so neither can
   * exist without the other. Without `entry` it saves the policy alone: only
   * for a change that takes access away while the audit store is unwritable.
   */
  saveShellPolicy(policy: ShellPolicy, entry?: ShellAudit) {
    this.context.updateStore(this.shellPolicyFile(), defaultPolicy, (current) => {
      if (current.revision !== policy.revision) throw new ShellPolicyConflict();
      Object.assign(current, policy, { revision: current.revision + 1 });
      // Nested, so it commits or rolls back with the policy.
      if (entry) this.auditShell(entry);
    });
  }
  auditShell(entry: ShellAudit) {
    this.context.updateStore(
      this.shellAuditFile(),
      (): { events: ShellAudit[] } => ({ events: [] }),
      (current) => appendShellAudit(current.events, entry),
    );
  }
  private nodeRegistryFile(): string {
    return this.context.file("node-registry.json");
  }

  private nodeAttachmentsFile(): string {
    return this.context.file("node-attachments.json");
  }

  private nodeSummariesFile(): string {
    return this.context.file("node-summaries.json");
  }

  private nodeOutcomesFile(): string {
    return this.context.file("node-outcomes.json");
  }

  private portalLayoutFile(): string {
    return this.context.file("portal-layout.json");
  }

  private fleetUpdatePolicyFile(): string {
    return this.context.file("fleet-update-policy.json");
  }

  private controllerSettingsFile(): string {
    return this.context.file("controller-settings.json");
  }

  /** Leaf: the settings each attached command node handed down (no credentials). */
  async getControllerSettings(): Promise<ControllerSettingsStore> {
    return parseControllerSettingsStore(
      await this.context.loadJson<unknown>(this.controllerSettingsFile(), () => null),
    );
  }

  async mutateControllerSettings<T>(
    mutate: (current: ControllerSettingsStore) => NodeStoreMutation<ControllerSettingsStore, T>,
  ): Promise<T> {
    return this.context.serialize(
      this.controllerSettingsFile(),
      "controller settings",
      async () => {
        const current = parseControllerSettingsStore(
          await this.context.loadJson<unknown>(this.controllerSettingsFile(), () => null),
        );
        const { next, result } = mutate(structuredClone(current));
        if (next)
          await this.context.saveJson(this.controllerSettingsFile(), { ...next, version: 1 });
        return result;
      },
    );
  }

  private repositoryEnvironmentOrderFile(): string {
    return this.context.file("portal-environment-order.json");
  }

  /** The layout and Manual stores share one lease. */
  private async readPortalLayoutParts() {
    const layout = parsePortalLayout(
      await this.context.loadJson<unknown>(this.portalLayoutFile(), () => null),
    );
    const stored = await this.context.loadJson<unknown>(
      this.repositoryEnvironmentOrderFile(),
      () => null,
    );
    if (stored !== null) {
      const { environmentOrder, revision } = parsePortalLayout(stored);
      return { layout, manual: { environmentOrder, revision } };
    }
    // Earlier EL01 builds wrote Manual orders in the legacy file. Publish the
    // separate copy before an older backend can replace that file on downgrade.
    const manual = { environmentOrder: layout.environmentOrder, revision: 0 };
    if (Object.keys(manual.environmentOrder).length > 0) {
      await this.context.saveJson(this.repositoryEnvironmentOrderFile(), { version: 1, ...manual });
    }
    return { layout, manual };
  }

  private combinePortalLayout(
    layout: PortalLayout,
    manual: Pick<PortalLayout, "environmentOrder" | "revision">,
  ): PortalLayout {
    return {
      ...layout,
      environmentOrder: manual.environmentOrder,
      revision: layout.revision + manual.revision,
      manualOrderSupported: true,
    };
  }

  /** The portal sidebar's cross-machine order (see `@orkestrator/protocol/portal-layout`). */
  async getPortalLayout(): Promise<PortalLayout> {
    return this.context.serialize(this.portalLayoutFile(), "portal layout", async () => {
      const { layout, manual } = await this.readPortalLayoutParts();
      return this.combinePortalLayout(layout, manual);
    });
  }

  /** Replaces the given legacy layout fields. */
  async updatePortalLayout(update: PortalLayoutUpdate): Promise<PortalLayout> {
    return this.context.serialize(this.portalLayoutFile(), "portal layout", async () => {
      const { layout, manual } = await this.readPortalLayoutParts();
      const next = { ...layout, ...update, revision: layout.revision + 1 };
      await this.context.saveJson(this.portalLayoutFile(), {
        version: 1,
        revision: next.revision,
        machineOrder: next.machineOrder,
        projectOrder: next.projectOrder,
        projectFolders: next.projectFolders,
        repositoryOrder: next.repositoryOrder,
      });
      return this.combinePortalLayout(next, manual);
    });
  }

  /** Merges the changed repository against the saved order under the layout lease. */
  async updateRepositoryEnvironmentOrder(
    update: RepositoryEnvironmentOrderUpdate,
  ): Promise<PortalLayout> {
    return this.context.serialize(this.portalLayoutFile(), "portal layout", async () => {
      const { layout, manual } = await this.readPortalLayoutParts();
      const environmentOrder = applyRepositoryEnvironmentOrder(manual.environmentOrder, update);
      const next = { environmentOrder, revision: manual.revision + 1 };
      await this.context.saveJson(this.repositoryEnvironmentOrderFile(), { version: 1, ...next });
      return this.combinePortalLayout(layout, next);
    });
  }

  /** The command node's opt-in update policy (`@orkestrator/protocol/fleet-currency`). */
  async loadFleetUpdatePolicy(): Promise<FleetUpdatePolicy> {
    return parseFleetUpdatePolicy(
      await this.context.loadJson<unknown>(this.fleetUpdatePolicyFile(), () => null),
    );
  }

  async saveFleetUpdatePolicy(policy: FleetUpdatePolicy): Promise<void> {
    await this.context.serialize(this.fleetUpdatePolicyFile(), "fleet update policy", () =>
      this.context.saveJson(this.fleetUpdatePolicyFile(), parseFleetUpdatePolicy(policy)),
    );
  }

  /** Last-known portal summaries of other nodes (names and states only). */
  async loadNodeSummariesCache(): Promise<unknown> {
    return this.context.loadJson<unknown>(this.nodeSummariesFile(), () => null);
  }

  async saveNodeSummariesCache(value: unknown): Promise<void> {
    await this.context.serialize(this.nodeSummariesFile(), "node summaries", () =>
      this.context.saveJson(this.nodeSummariesFile(), value, { backup: false }),
    );
  }

  private nodeMailFile(): string {
    return this.context.file("node-mail.json");
  }

  private nodeActionRequestsFile(): string {
    return this.context.file("node-action-requests.json");
  }

  /** Leaf mail state: environment origins, coordinator threads and the outbox. Sensitive (mail bodies). */
  async loadNodeMail(): Promise<unknown> {
    return this.context.loadJson<unknown>(this.nodeMailFile(), () => null);
  }

  async mutateNodeMail<T>(mutate: (current: unknown) => { next: unknown; result: T }): Promise<T> {
    return this.context.serialize(this.nodeMailFile(), "node mail", async () => {
      const current = await this.context.loadJson<unknown>(this.nodeMailFile(), () => null);
      const { next, result } = mutate(current);
      if (next !== null && next !== undefined)
        await this.context.saveSensitiveJson(this.nodeMailFile(), next);
      return result;
    });
  }

  async loadNodeActionRequests(): Promise<unknown> {
    const value = await this.context.loadJson<unknown>(this.nodeActionRequestsFile(), () => null);
    return (value as { requests?: unknown } | null)?.requests ?? null;
  }

  async saveNodeActionRequests(requests: unknown): Promise<void> {
    await this.context.serialize(this.nodeActionRequestsFile(), "node action requests", () =>
      this.context.saveJson(this.nodeActionRequestsFile(), { version: 1, requests }),
    );
  }

  /** Outcome-unknown records of routed writes, kept until the user dismisses them. */
  async loadNodeOutcomes(): Promise<unknown> {
    const value = await this.context.loadJson<unknown>(this.nodeOutcomesFile(), () => null);
    return (value as { records?: unknown } | null)?.records ?? null;
  }

  async saveNodeOutcomes(records: unknown): Promise<void> {
    await this.context.serialize(this.nodeOutcomesFile(), "node outcomes", () =>
      this.context.saveJson(this.nodeOutcomesFile(), { version: 1, records }),
    );
  }

  async getNodeRegistry(): Promise<NodeRegistry> {
    return this.readNodeRegistry();
  }

  /**
   * The registry for a caller that would act on a node's absence. Throws when
   * the stored registry is unreadable, unsupported or incomplete, and answers
   * `null` when none was ever written: the first registration writes it, so a
   * backend that never registered a node has none. Neither is evidence that a
   * node was removed.
   */
  async getNodeRegistryStrict(): Promise<NodeRegistry | null> {
    const stored = this.context.loadStoreStrict<unknown>(this.nodeRegistryFile());
    return stored ? readStoredNodeRegistry(stored.value, true).registry : null;
  }

  /**
   * Serialized read-modify-write of the registry. The revision advances on
   * every write.
   */
  async mutateNodeRegistry<T>(
    mutate: (current: NodeRegistry) => NodeStoreMutation<NodeRegistry, T>,
  ): Promise<T> {
    return this.context.serialize(this.nodeRegistryFile(), "node registry", async () => {
      const current = await this.readNodeRegistry();
      const { next, result } = mutate(structuredClone(current));
      if (next) {
        await this.context.saveSensitiveJson(this.nodeRegistryFile(), {
          ...next,
          version: 1,
          revision: current.revision + 1,
        });
      }
      return result;
    });
  }

  async getNodeAttachments(): Promise<NodeAttachments> {
    return readStoredNodeAttachments(
      await this.context.loadJson<unknown>(this.nodeAttachmentsFile(), () => null),
    );
  }

  async mutateNodeAttachments<T>(
    mutate: (current: NodeAttachments) => NodeStoreMutation<NodeAttachments, T>,
  ): Promise<T> {
    return this.context.serialize(this.nodeAttachmentsFile(), "node attachments", async () => {
      const current = readStoredNodeAttachments(
        await this.context.loadJson<unknown>(this.nodeAttachmentsFile(), () => null),
      );
      const { next, result } = mutate(structuredClone(current));
      if (next) await this.context.saveJson(this.nodeAttachmentsFile(), { ...next, version: 1 });
      return result;
    });
  }

  private async readNodeRegistry(): Promise<NodeRegistry> {
    const { registry, dropped } = readStoredNodeRegistry(
      await this.context.loadJson<unknown>(this.nodeRegistryFile(), () => null),
    );
    if (dropped > 0 && !this.reportedDroppedNodes) {
      this.reportedDroppedNodes = true;
      log.warn("nodes.entries-dropped", { dropped });
    }
    return registry;
  }
}

/**
 * Command-node state: controller settings, portal layout, the node registry and attachments, and the node mail, action and outcome stores: what callers reach as `storage.nodes`.
 *
 * Every name here is an entry point `writer-guards.test.ts` follows
 * store writes back to, like a public method of `StorageService`. Add a
 * method here only when code outside the storage files calls it.
 */
export type NodesStorage = Pick<
  NodesRepository,
  | "getControllerSettings"
  | "mutateControllerSettings"
  | "getPortalLayout"
  | "updatePortalLayout"
  | "updateRepositoryEnvironmentOrder"
  | "loadFleetUpdatePolicy"
  | "saveFleetUpdatePolicy"
  | "loadNodeSummariesCache"
  | "saveNodeSummariesCache"
  | "auditShell"
  | "shellPolicy"
  | "saveShellPolicy"
  | "loadNodeMail"
  | "mutateNodeMail"
  | "loadNodeActionRequests"
  | "saveNodeActionRequests"
  | "loadNodeOutcomes"
  | "saveNodeOutcomes"
  | "getNodeRegistry"
  | "getNodeRegistryStrict"
  | "mutateNodeRegistry"
  | "getNodeAttachments"
  | "mutateNodeAttachments"
>;
