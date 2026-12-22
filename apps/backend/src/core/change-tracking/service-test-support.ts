import { eventSink } from "../backend-emit.js";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChangeEvidenceSpool } from "@orkestrator/protocol/node/change-tracking/evidence-spool";
import type { StorageDatabase } from "../storage/database.js";
import { openChangeLedgerDatabase } from "./ledger-schema.js";
import { ChangeTrackingService, type EvidenceSource } from "./service.js";
import type { ChangeTrackingPolicy } from "./policy-registry.js";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).toString();
}

export interface Harness {
  service: ChangeTrackingService;
  repo: string;
  dataDir: string;
  events: Array<{ event: string; payload: unknown }>;
  cleanup(): void;
  database(): StorageDatabase;
}

/**
 * The committed repository every harness starts from, built once per file and
 * copied, so a harness costs no Git process. Keyed by the temporary directory,
 * which the test preload gives each file and removes with everything in it.
 */
const templates = new Map<string, string>();

function repositoryTemplate(): string {
  const tmp = tmpdir();
  const cached = templates.get(tmp);
  if (cached) return cached;
  const repo = mkdtempSync(join(tmp, "ork-ct-template-"));
  process.once("exit", () => rmSync(repo, { recursive: true, force: true }));
  // No template: its sample hooks never run and are half the files a copy would
  // make, and an inherited one (`GIT_TEMPLATE_DIR`) could link to shared files.
  git(repo, "init", "-q", "-b", "main", "--template=");
  // The one template directory tests write to.
  mkdirSync(join(repo, ".git", "info"));
  writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
  git(repo, "add", ".");
  // Detached maintenance could change the object directory during a copy.
  git(repo, "-c", "maintenance.auto=false", "commit", "-qm", "init");
  templates.set(tmp, repo);
  return repo;
}

export function createHarness(
  options: {
    policy?: Partial<ChangeTrackingPolicy>;
    repo?: boolean;
    manualScheduling?: boolean;
    /** More environments whose worktree is the same checkout as `env-1`. */
    aliases?: readonly string[];
    /** The environment's pull request base branch (the `pull-request` scope). */
    prBaseBranch?: (environmentId: string) => Promise<string | null>;
  } = {},
): Harness {
  const dataDir = mkdtempSync(join(tmpdir(), "ork-ct-data-"));
  const repo = mkdtempSync(join(tmpdir(), "ork-ct-repo-"));
  if (options.repo !== false) {
    cpSync(repositoryTemplate(), repo, { recursive: true });
  }
  let database: StorageDatabase | null = null;
  const events: Array<{ event: string; payload: unknown }> = [];
  const service = new ChangeTrackingService({
    dataDir,
    database: () => (database ??= openChangeLedgerDatabase(dataDir)),
    emit: eventSink((event, payload) => events.push({ event, payload })),
    environmentTarget: async (environmentId) =>
      environmentId === "env-1" || options.aliases?.includes(environmentId)
        ? { kind: "local", worktreePath: repo }
        : null,
    durable: false,
    manualScheduling: options.manualScheduling ?? true,
    policy: options.policy,
    prBaseBranch: options.prBaseBranch,
  });
  service.start();
  return {
    service,
    repo,
    dataDir,
    events,
    database: () => (database ??= openChangeLedgerDatabase(dataDir)),
    cleanup() {
      service.shutdown();
      database?.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    },
  };
}

/** An in-process evidence source over a bridge-style spool. */
export function spoolSource(
  spool: ChangeEvidenceSpool,
  provider = "claude",
  environmentId = "env-1",
): EvidenceSource {
  return {
    sourceKey: `${environmentId}\0${provider}\0test`,
    environmentId,
    provider,
    read: async (cursor, epoch) => spool.read(epoch && epoch !== spool.runtimeEpoch ? 0 : cursor),
    body: async (id) => spool.readBody(id),
    ack: async (request) => {
      spool.acknowledge(request);
    },
  };
}
