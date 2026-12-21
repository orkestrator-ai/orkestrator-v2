import { renewOpenCodeContainerHandoff } from "../opencode2/index.js";
import { promises as fs } from "node:fs";

import type { CommandContext } from "../commands/index.js";
import type { Environment } from "../models.js";
import {
  type CodexContainerSnapshot,
  codexContainerSnapshot,
  deliverCodexContainerLogin,
  PUSHED_LOGIN_PROVIDERS,
  pushedLoginHostFile,
  type PushedLoginProvider,
  syncContainerLogin,
} from "../agent-accounts/index.js";
import { providerCredentialsAllowed } from "../portable-input-status.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("docker");

/**
 * Hands running containers the machine's renewed Codex, Grok, OpenCode and Pi logins.
 * Codex refreshes through its owning account home before delivery. Its account
 * generation and source contents identify a snapshot across atomic file writes.
 *
 * Those containers hold the logins access-only, so a bridge session that
 * outlives an access token (about six hours for xAI, eight for Anthropic)
 * would sign out mid-session even though the host's own agent has since
 * refreshed it. Container and bridge starts already push the host's file; this
 * also pushes it whenever the file changes, to every running container that
 * may receive that provider's login, through `syncContainerLogin` (the same
 * bridge-operation queue and revocation fences as a bridge start).
 *
 * It polls each file's identity (inode, size, mtime) instead of watching it:
 * the CLIs replace the file by rename, which a watch on the file loses, and a
 * watch on the parent directory sees every unrelated write. Delivery is retried
 * until each target acknowledges the identity. A file that disappears is a
 * change too: a host
 * signed out of Grok has the container's imported copy removed.
 *
 * OpenCode's host logins live in the OpenCode 2.x database, where 2.x
 * refreshes them; each pass first renews the file's older OAuth copies of the
 * same login from a running host 2.x server (`exportOpenCode2Refreshes`), so
 * a refresh reaches containers as a file change like any other.
 *
 * Pi reloads its auth file and OpenCode's OAuth plugins re-read theirs on
 * every request, so a running bridge uses the pushed login without a restart.
 * Whether Grok's agent re-reads `~/.grok/auth.json` during a session is not
 * known; the push keeps the file current, so the bridge's sign-in check
 * (`acpReadiness`, a file read per status poll) and the next Grok process
 * see the renewal without a container restart.
 *
 * Claude is kept current by `ContainerClaudeLoginKeeper`, which cannot poll a
 * file because the macOS login lives in the Keychain. Like the keeper, a
 * backend that does not hold the registry writer lease leaves containers to
 * the one that does.
 */

export const CONTAINER_LOGIN_FILE_POLL_MS = 60_000;

export interface ContainerLoginFileWatcherOptions {
  intervalMs?: number;
  /** A file's identity, or `absent`; any change triggers a push. */
  fingerprint?: (file: string) => Promise<string>;
  syncContainer?: (provider: PushedLoginProvider, containerId: string) => Promise<unknown>;
  /** The active Codex login as containers receive it (tests). */
  codexSnapshot?: () => Promise<CodexContainerSnapshot | undefined>;
  /** Deliver a Codex snapshot to one container; `true` acknowledges it (tests). */
  deliverCodex?: (environment: Environment, snapshot: CodexContainerSnapshot) => Promise<boolean>;
  /** Renew the OpenCode file from the 2.x store before it is fingerprinted. */
  renewOpenCodeLogins?: () => Promise<unknown>;
  timers?: {
    setTimeout(callback: () => void, delayMs: number): unknown;
    clearTimeout(handle: unknown): void;
  };
}

const systemTimers = {
  setTimeout(callback: () => void, delayMs: number): unknown {
    const handle = setTimeout(callback, delayMs);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout(handle: unknown): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

async function fileFingerprint(file: string): Promise<string> {
  try {
    const stat = await fs.stat(file, { bigint: true });
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
  }
}

export class ContainerLoginFileWatcher {
  private readonly intervalMs: number;
  private readonly timers: NonNullable<ContainerLoginFileWatcherOptions["timers"]>;
  /** Acknowledge each target only after successful delivery. */
  private readonly delivered = new Map<string, string>();
  private handle: unknown = null;
  private running: Promise<void> | null = null;
  private stopped = true;
  /** Set by `stop()` only, so a pass run directly (tests) is not cut short. */
  private halted = false;

  constructor(
    private readonly context: CommandContext,
    private readonly options: ContainerLoginFileWatcherOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? CONTAINER_LOGIN_FILE_POLL_MS;
    this.timers = options.timers ?? systemTimers;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.halted = false;
    this.schedule();
  }

  /** No further pass is scheduled; one in flight stops before its next container. */
  stop(): void {
    this.stopped = true;
    this.halted = true;
    if (this.handle !== null) this.timers.clearTimeout(this.handle);
    this.handle = null;
  }

  /** One pass; never throws. Returns the providers needing delivery or reconciliation. */
  async tick(): Promise<PushedLoginProvider[]> {
    try {
      return await this.pass();
    } catch (error) {
      log.warn("login-watcher.pass-failed", { error: formatLogError(error) });
      return [];
    }
  }

  private schedule(): void {
    if (this.stopped) return;
    this.handle = this.timers.setTimeout(() => {
      this.handle = null;
      this.running ??= this.tick().then(() => {
        this.running = null;
        this.schedule();
      });
    }, this.intervalMs);
  }

  private async pass(): Promise<PushedLoginProvider[]> {
    const changed: PushedLoginProvider[] = [];
    // Do not acknowledge files while this backend cannot deliver them.
    if (this.context.registryWriterLease?.isHeld() === false) return changed;
    // Read-only: the shared snapshot decodes nothing while the store is unchanged.
    const storage = this.context.storage;
    const stored =
      typeof storage.readEnvironmentsSnapshot === "function"
        ? await storage.readEnvironmentsSnapshot()
        : await storage.loadEnvironments();
    const environments = stored.filter(
      (environment) => environment.containerId && environment.status === "running",
    );
    if (environments.length === 0) {
      // Nothing consumes the files: no config read, no OpenCode renewal (a
      // request to a running host server), no fingerprints. OpenCode refreshes
      // its handoff on demand before its container server starts.
      this.delivered.clear();
      return changed;
    }
    const { global } = await storage.loadConfig();
    const active = new Set(
      environments.flatMap((environment) =>
        ["codex", ...PUSHED_LOGIN_PROVIDERS].map(
          (provider) => `${provider}:${environment.containerId}`,
        ),
      ),
    );
    for (const key of Array.from(this.delivered.keys())) {
      if (!active.has(key)) this.delivered.delete(key);
    }
    const codexTargets = environments.filter((env) => {
      if (providerCredentialsAllowed(this.context, global.enabledAgentPlatforms, env, "codex"))
        return true;
      this.delivered.delete(`codex:${env.containerId}`);
      return false;
    });
    if (codexTargets.length) {
      const snapshot = await (
        this.options.codexSnapshot ?? (() => codexContainerSnapshot(this.context))
      )().catch(() => undefined);
      const deliver =
        this.options.deliverCodex ??
        ((env: Environment, current: CodexContainerSnapshot) =>
          deliverCodexContainerLogin(this.context, env, current));
      if (snapshot)
        for (const env of codexTargets) {
          if (this.halted) return changed;
          const key = `codex:${env.containerId}`;
          if (this.delivered.get(key) === snapshot.fingerprint) continue;
          // A busy, failed or superseded delivery stays pending for the next pass.
          if (await deliver(env, snapshot).catch(() => false))
            this.delivered.set(key, snapshot.fingerprint);
        }
    }
    const sync =
      this.options.syncContainer ??
      ((provider: PushedLoginProvider, containerId: string) =>
        syncContainerLogin(this.context, provider, containerId));
    await (
      this.options.renewOpenCodeLogins ?? (() => renewOpenCodeContainerHandoff(this.context))
    )().catch((error: unknown) => {
      log.warn("login-watcher.opencode-renewal-failed", {
        error: formatLogError(error, { message: false }),
      });
    });
    for (const provider of PUSHED_LOGIN_PROVIDERS) {
      const file = pushedLoginHostFile(this.context, provider);
      if (!file) continue;
      const fingerprint = await (this.options.fingerprint ?? fileFingerprint)(file);
      if (fingerprint === "unreadable") continue;
      // Only Grok has a host sign-out removal path. Reconcile absence on the
      // first pass too: existing containers may outlive a backend restart.
      if (fingerprint === "absent" && provider !== "grok") continue;
      for (const environment of environments) {
        if (this.halted) return changed;
        const key = `${provider}:${environment.containerId}`;
        if (
          !providerCredentialsAllowed(
            this.context,
            global.enabledAgentPlatforms,
            environment,
            provider,
          )
        ) {
          this.delivered.delete(key);
          continue;
        }
        if (this.delivered.get(key) === fingerprint) continue;
        if (!changed.includes(provider)) changed.push(provider);
        // Storage/transport failures and lock contention leave this target
        // pending. Successful siblings need not receive the same file again.
        const outcome = await sync(provider, environment.containerId!).catch(() => "failed");
        if (outcome !== "failed" && outcome !== "skipped") {
          this.delivered.set(key, fingerprint);
        }
      }
    }
    return changed;
  }
}
