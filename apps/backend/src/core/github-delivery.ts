import type { GitHubDeliverySnapshot } from "@orkestrator/protocol/contract/domains/docker";
import { type CommandContext, getDockerStatus } from "./commands/index.js";
import { resolveContainerGitHubToken } from "./git/index.js";
import { operationStatus } from "./public-api/operation-ledger.js";
import type { GitHubDelivery, GitHubTarget } from "./storage/index.js";
import { resolveContainerOwnership } from "./containers/lifecycle-service.js";
import { syncRuntimeGitHubCredential } from "./containers/github-credential.js";

const delays = [2000, 10000];
const pageSize = 25;

function eligible(target: GitHubTarget) {
  return (
    target.state === "applying" || (target.state !== "updated" && target.attempts <= delays.length)
  );
}

export async function githubDeliverySnapshot(
  { storage }: CommandContext,
  offset: number,
): Promise<GitHubDeliverySnapshot> {
  const { instanceId: installationId } = await storage.previewServices.getPreviewBackendIdentity();
  const row = await storage.githubDelivery.read();
  const intent = await storage.githubIntent();
  if (!intent) return { installationId, operation: null };
  const current = row?.operationId === intent.operationId ? row : null;
  const targets = current?.targets ?? [];
  const updated = targets.filter((t) => t.state === "updated").length;
  const busy = !current || targets.some(eligible);
  const complete = current && updated === targets.length;
  const start = Number.isSafeInteger(offset) && offset >= 0 && offset < targets.length ? offset : 0;
  return {
    installationId,
    operation: {
      ...operationStatus({
        operationId: intent.operationId,
        revision: current?.revision ?? 0,
        stage: !current ? "scheduled" : complete ? "complete" : busy ? "delivering" : "waiting",
        state: !current
          ? "admitted"
          : complete
            ? "succeeded"
            : busy
              ? "running"
              : updated
                ? "partial"
                : "failed",
      }),
      actions: busy ? ["refresh"] : complete ? [] : ["retry"],
      total: targets.length,
      updated,
      results: targets
        .slice(start, start + pageSize)
        .map(({ environmentId, state }) => ({ environmentId, state })),
    },
  };
}

// A retry is a compare-and-set on the exact observed outcome. Replaying
// a lost reply cannot reset the attempt budget a second time.
export async function retryGithubDelivery(
  context: CommandContext,
  expected: {
    installationId: string;
    operationId: string;
    revision: number;
  },
) {
  const { storage } = context;
  const { instanceId } = await storage.previewServices.getPreviewBackendIdentity();
  if (instanceId !== expected.installationId) return false;
  return storage.githubDelivery.serialize(async (save) => {
    const row = await storage.githubDelivery.read();
    if (
      !row ||
      row.operationId !== expected.operationId ||
      row.revision !== expected.revision ||
      (await storage.githubIntent())?.operationId !== row.operationId ||
      row.targets.some(eligible) ||
      row.targets.every((t) => t.state === "updated")
    )
      return false;
    for (const target of row.targets) {
      if (target.state !== "updated")
        Object.assign(target, { state: "pending", attempts: 0, retryAt: 0 });
    }
    await save(row);
    storage.wakeGitHubDelivery();
    return true;
  });
}

type Start = { environmentId?: string; containerId: string };

// The storage lease orders startup, legacy requests and background writes
// across processes. The in-container fence covers a surviving docker exec.
export async function reconcileGithubDelivery(
  context: CommandContext,
  mode: "background" | "legacy" | Start = "background",
  stopped = () => false,
  started: ReadonlySet<string> = new Set(),
) {
  const { storage, runtime } = context;
  const result = { updated: [] as string[], failed: [] as [string, string][] };
  const start = typeof mode === "object" ? mode : null;
  await storage.githubDelivery.serialize(async (save) => {
    const intent = await storage.githubIntent();
    if (!intent && mode === "background") return;
    const previous = await storage.githubDelivery.read();
    const existing = intent && previous?.operationId === intent.operationId ? previous : null;
    const environments = await storage.loadEnvironments();
    const prior = new Map(existing?.targets.map((t) => [t.environmentId, t]));
    const targets = environments.flatMap<GitHubTarget>((env) => {
      if (!env.containerId) return [];
      const old = prior.get(env.id);
      return [
        old?.containerId === env.containerId
          ? old
          : {
              environmentId: env.id,
              containerId: env.containerId,
              state: "pending",
              attempts: 0,
              retryAt: 0,
            },
      ];
    });
    const row: GitHubDelivery | null = intent
      ? { ...intent, revision: existing?.revision ?? 0, targets }
      : null;
    if (
      row &&
      (!existing ||
        existing.targets.length !== targets.length ||
        targets.some((t) => prior.get(t.environmentId) !== t))
    )
      await save(row);
    if (
      start?.environmentId &&
      !targets.some(
        (t) => t.environmentId === start.environmentId && t.containerId === start.containerId,
      )
    ) {
      throw new Error("Container assignment changed during startup");
    }
    if (start && !start.environmentId) {
      targets.push({
        environmentId: "",
        containerId: start.containerId,
        state: "pending",
        attempts: 0,
        retryAt: 0,
      });
    }
    for (const target of targets) {
      const { containerId, environmentId } = target;
      if (
        start &&
        (start.containerId !== containerId || (start.environmentId ?? "") !== environmentId)
      )
        continue;
      if (mode === "background" && (!eligible(target) || target.retryAt > Date.now())) {
        if (target.state === "updated" || !started.has(containerId)) continue;
      }
      if (
        stopped() ||
        (mode === "background" &&
          (await storage.githubIntent())?.operationId !== intent?.operationId)
      )
        return;
      const persist = async () => {
        if (row && environmentId) await save(row);
      };
      target.state = "applying";
      await persist();
      try {
        const running = start || (await getDockerStatus(containerId)) === "running";
        if (!running) target.state = "stopped";
        else {
          const env = environmentId ? await storage.getEnvironment(environmentId) : null;
          if (environmentId && env?.containerId !== containerId) throw new Error("Runtime changed");
          if (
            context.strictDockerOwner &&
            (await resolveContainerOwnership(containerId, context)).verdict !== "owned"
          ) {
            throw new Error("Container ownership unavailable");
          }
          const { global } = await storage.loadConfig();
          // A disposable agent-test profile never reads the host login.
          const token =
            context.runtimeFlavor === "agent-test" &&
            global.containerGitHubCredential === "host-cli"
              ? undefined
              : await resolveContainerGitHubToken(global, runtime.gitHubCli);
          const unavailable = global.containerGitHubCredential === "host-cli" && !token;
          if (stopped() || (await storage.githubIntent())?.operationId !== intent?.operationId) {
            if (start) throw new Error("Credential changed during startup");
            return;
          }
          await runtime.prMonitor.viewerPermissions.rotateScope(`container:${containerId}`, () =>
            syncRuntimeGitHubCredential(env, containerId, token, context, undefined, {
              sequence: intent?.sequence ?? 0,
              resume: mode === "background" && !unavailable,
              unavailable,
            }),
          );
          if (unavailable) throw new Error("GitHub account unavailable");
          target.state = "updated";
          result.updated.push(environmentId);
        }
      } catch {
        target.state = "failed";
        result.failed.push([environmentId, "GitHub credential update failed"]);
      }
      if (mode !== "background") target.attempts = 0;
      target.retryAt = Date.now() + (delays[target.attempts] ?? 0);
      target.attempts++;
      await persist();
      if (start && target.state !== "updated") throw new Error("GitHub credential update failed");
    }
  });
  return result;
}

/** The registry writer drains the outbox even with no windows. The slow
 * sweep also observes config commits from a second backend on this store. */
export class GitHubDeliveryWorker {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private closed = false;
  private dirty = false;
  private started = new Set<string>();

  containerStarted(id: string) {
    if (this.closed || id.length > 128) return;
    if (this.started.size < 256) this.started.add(id);
    this.wake();
  }

  constructor(private readonly context: CommandContext) {}

  start() {
    this.context.storage.onGitHubIntent(this.wake);
    this.wake();
  }

  private wake = () => {
    if (this.closed) return;
    this.dirty = true;
    if (!this.running) this.schedule(0);
  };

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.dirty = false;
      this.running = this.tick()
        .catch(() => 5000)
        .then((next) => {
          this.running = undefined;
          if (!this.closed) this.schedule(this.dirty ? 0 : next);
        });
    }, delay);
    this.timer.unref();
  }

  private async tick() {
    const { storage, registryWriterLease } = this.context;
    const stopped = () => this.closed || registryWriterLease?.isHeld() === false;
    if (stopped()) return 5000;
    const started = this.started;
    this.started = new Set();
    const intent = await storage.githubIntent();
    if (!intent) return 15000;
    const current = await storage.githubDelivery.read();
    if (
      started.size > 0 ||
      current?.operationId !== intent.operationId ||
      current.targets.some((t) => eligible(t) && t.retryAt <= Date.now())
    ) {
      await reconcileGithubDelivery(this.context, "background", stopped, started);
    }
    const row = await storage.githubDelivery.read();
    return (
      row?.targets.reduce(
        (delay, t) => (eligible(t) ? Math.min(delay, Math.max(0, t.retryAt - Date.now())) : delay),
        15000,
      ) ?? 15000
    );
  }

  async stop() {
    this.closed = true;
    this.context.storage.onGitHubIntent(undefined);
    clearTimeout(this.timer);
    await this.running;
  }
}
