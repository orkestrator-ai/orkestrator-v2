/**
 * Git source-control scopes: `uncommitted-net`, `committed-net`, `staged`,
 * `unstaged`, `commit` and `pull-request`.
 *
 * `committed-net` is the environment's base commit to `HEAD`: what its
 * commits changed, without the working tree. Its base is the one the
 * environment's own measurement (`environment-net`) compares against, so it
 * and `uncommitted-net` split that measurement at `HEAD`.
 *
 * Each answers its own question with Git semantics and is never derived by
 * adding another scope's numbers: staged + unstaged is not uncommitted-net.
 * Endpoints are resolved to immutable object ids before measuring (HEAD, the
 * commit and its first parent, the pull request's merge base), and an unborn
 * HEAD compares against the empty tree. Results are computed on demand,
 * through the shared admission pool, and recomputed when the environment's
 * scan settles while someone has read them recently.
 *
 * Views read a resource once and then follow its events, so a read says nothing
 * about how long a view stays open. Demand therefore lasts
 * `gitScopeDemandTtlMs` from the last read. The first scan after that does not
 * recompute: it marks the resource stale and sends a `reset` event. A view still
 * open reads again, which recomputes it and renews the demand; with no view open
 * nothing answers, so no later scan pays for the scope. Every read recomputes,
 * so a view opened after expiry never shows the old answer as current.
 */

import {
  addLineCounts,
  exactCount,
  notApplicableCount,
  partialCount,
  unknownCount,
  type LineCount,
  type MeasurementScope,
} from "@orkestrator/protocol/change-measurements";
import {
  changeResourceKey,
  environmentChangeResourceKey,
  parseChangeResourceKey,
} from "@orkestrator/protocol/change-resources";
import {
  GIT_REPRESENTATION_ID,
  gitNumstatAlgorithmId,
} from "@orkestrator/protocol/node/change-tracking/count-policy";
import { mapWithConcurrency } from "../commands/files.js";
import { gitDockerScanPool, type GitFileChange, parseGitDiffSummary } from "../git/index.js";
import { UNTRACKED_SCAN_CONCURRENCY } from "../commands/index.js";
import { CaptureError, captureErrorReason, type CaptureErrorReason } from "./capture-error.js";
import { countUntrackedFileLines } from "../local-git-scan-caches.js";
import { runCommandBuffer } from "../shell.js";
import { encodePath, SAFE_GIT_CONFIG } from "./capture.js";
import type { MeasurementFileRecord } from "./change-ledger.js";
import { installedGitVersion } from "./environment-projector.js";
import {
  MAX_SCOPE_ATTRIBUTE_PATH_BYTES,
  type GitScanContext,
  readGitDiffInputs,
} from "./git-scope-inputs.js";
import { type GitReadStamps, probeStamps } from "./git-scope-stamps.js";
import type { ChangeMeasurementService } from "./measurement-service.js";
import type { ChangeProjectionService } from "./projection-service.js";
import type { WorktreeRegistry, WorktreeTarget } from "./worktree-owner.js";

export const GIT_SCOPES = [
  "uncommitted-net",
  "committed-net",
  "staged",
  "unstaged",
  "commit",
  "pull-request",
] as const;
export type GitScope = (typeof GIT_SCOPES)[number];

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const OID = /^[0-9a-f]{40,64}$/;

export function gitScopeResourceKey(
  scope: GitScope,
  environmentId: string,
  commit?: string,
): string {
  return scope === "commit"
    ? changeResourceKey({
        scope,
        ownerKind: "environment",
        ownerId: `${environmentId}@${commit}`,
        selector: "pinned",
      })
    : changeResourceKey({
        scope,
        ownerKind: "environment",
        ownerId: environmentId,
        selector: "live",
      });
}

export function isGitScope(scope: MeasurementScope): scope is GitScope {
  return (GIT_SCOPES as readonly string[]).includes(scope);
}

/** Runs `git <args>` in the environment's checkout; `stdin` feeds a batch command. */
export type GitRunner = (
  args: string[],
  stdin?: string,
  options?: { timeoutMs?: number; maxOutputBytes?: number; signal?: AbortSignal },
) => Promise<string>;

/** A ref name a batch line can carry: no whitespace, control character or `^{`. */
const BATCH_REF = /^[^\s\x00-\x1f\x7f^~:?*[\\]+$/;

/**
 * What one environment scan's scope refreshes share (efficiency plan 3003,
 * S-7): the revisions (`HEAD` and the pull request's base, in one `git
 * cat-file` run), the diff inputs (configuration, filter drivers and the
 * input fingerprint, in one read) and the pull request's base branch. Each
 * is read once per scan, by whichever scope asks first. A scan whose stamps
 * match the previous scan's reuses those reads without running Git
 * ({@link ScanReads}).
 */
export class GitScanShare {
  private readonly memo = new Map<string, Promise<unknown>>();
  /** Before any of the scan's reads: a file changed after this is not trusted. */
  readonly startedAt = Date.now();

  constructor(
    /** A pull-request scope is among the scan's demanded scopes: resolve its base with HEAD. */
    readonly pullRequest: boolean,
    /**
     * The scan resolved its base and reported no attribute changes. The
     * fingerprint separately checks the worktree and index attributes.
     */
    readonly scan: GitScanContext | null = null,
    readonly treeScopes = pullRequest,
    readonly attributePaths = new Set<string>(),
  ) {}

  once<T>(key: string, read: () => Promise<T>): Promise<T> {
    let pending = this.memo.get(key) as Promise<T> | undefined;
    if (!pending) {
      pending = read();
      this.memo.set(key, pending);
    }
    return pending;
  }
}

/** A tree comparison a later scan may reuse: its inputs, and when Git last ran it. */
interface TreeComparison {
  key: string | null;
  /** Attribute paths applicable to the previous result's diff endpoints. */
  attributePaths: Set<string> | null;
  baselineVersion: string;
  at: number;
}

/**
 * One environment's last full scan reads (efficiency plan 3003, S-7): the
 * revisions and diff inputs, with stamps of every file they came from
 * (`git-scope-stamps.ts`). A later scan with the same checkout, Git version,
 * refs and attribute paths whose stamps all match reuses them and runs no Git.
 */
interface ScanReads {
  key: string;
  attributePaths: ReadonlySet<string>;
  revisions: Map<string, string | null>;
  inputs: { config: string; fingerprint: string };
  stamps: GitReadStamps;
  at: number;
}

/**
 * Environments whose last scan reads are kept. Each entry holds at most
 * `MAX_STAMP_BYTES` of paths, so this bounds the memo to a few tens of MiB
 * in the worst case; a typical entry is a few dozen paths.
 */
const SCAN_READS_LIMIT = 64;

/** Bounds of the per-resource memos below; a forgotten entry only costs a recompute. */
const TREE_MEMO_LIMIT = 512;

/**
 * A reused tree comparison still runs Git at least this often, which bounds
 * how long an input the fingerprint cannot see (a gitignored `.gitattributes`,
 * a system attributes file outside the usual prefixes) can go unnoticed.
 */
export const TREE_COMPARISON_MAX_REUSE_MS = 10 * 60_000;

/**
 * `committed-net`'s baseline version: `committed:<head>@<base>`. The part
 * after `@` is the before side, as for every scope; the head is the after side.
 */
export function committedBaselineVersion(head: string, base: string): string {
  return `committed:${head}@${base}`;
}

/** The after-side commit of a `committed-net` baseline version, or null. */
export function committedHead(baselineVersion: string | null | undefined): string | null {
  const match = /^committed:([0-9a-f]{40,64})@[0-9a-f]{40,64}$/.exec(baselineVersion ?? "");
  return match?.[1] ?? null;
}

/**
 * Filter drivers (clean/smudge/process) configured in any scope, from
 * `git config -z` output (`--list` or `--get-regexp`). Reading configuration
 * runs nothing; `neutralize` blanks every driver so a Git scope never executes
 * a repository-configured program.
 */
export function filterDriversFrom(output: string): { names: Set<string>; neutralize: string[] } {
  const names = new Set<string>();
  for (const record of output.split("\0")) {
    const match = /^filter\.(.+)\.(clean|smudge|process)$/.exec(record.split("\n", 1)[0] ?? "");
    if (match?.[1]) names.add(match[1]);
  }
  const neutralize = [...names].flatMap((name) =>
    ["clean=", "smudge=", "process=", "required=false"].flatMap((setting) => [
      "-c",
      `filter.${name}.${setting}`,
    ]),
  );
  return { names, neutralize };
}

/** Paths whose `filter` attribute names a configured external driver. */
export async function filteredPaths(
  git: GitRunner,
  drivers: ReadonlySet<string>,
  paths: readonly string[],
): Promise<Set<string>> {
  const filtered = new Set<string>();
  if (drivers.size === 0) return filtered;
  for (let offset = 0; offset < paths.length; offset += 200) {
    const fields = (
      await git(["check-attr", "-z", "filter", "--", ...paths.slice(offset, offset + 200)])
    ).split("\0");
    for (let index = 0; index + 2 < fields.length; index += 3) {
      if (drivers.has(fields[index + 2]!)) filtered.add(fields[index]!);
    }
  }
  return filtered;
}

/** A failed scan's `unavailableReason`: the two reasons a view explains, else `scan-failed`. */
export function scopeUnavailableReason(reason: CaptureErrorReason | undefined): string {
  return reason === "commit-not-found" || reason === "baseline-unavailable"
    ? reason
    : "scan-failed";
}

/** Every worktree attribute file applicable to the changed paths and rename endpoints. */
function scopeAttributePaths(changes: readonly GitFileChange[]): Set<string> | null {
  const attributes = new Set<string>();
  let bytes = 0;
  for (const change of changes) {
    for (const path of [change.path, change.originalPath]) {
      if (!path) continue;
      if (path.includes("\uFFFD") || path.startsWith("/") || path.split("/").includes(".."))
        return null;
      for (
        let slash = path.lastIndexOf("/");
        slash >= 0;
        slash = path.lastIndexOf("/", slash - 1)
      ) {
        const file = `${path.slice(0, slash)}/.gitattributes`;
        // If another endpoint already added this directory, it added its parents as well.
        if (attributes.has(file)) break;
        bytes += Buffer.byteLength(file) * 2 + 8;
        if (bytes > MAX_SCOPE_ATTRIBUTE_PATH_BYTES) return null;
        attributes.add(file);
      }
    }
  }
  return attributes;
}

function statusOf(code: string): string {
  switch (code[0]) {
    case "A":
    case "?":
      return "added";
    case "D":
      return "deleted";
    case "M":
      return "modified";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "T":
      return "type-changed";
    default:
      return "unknown";
  }
}

export class GitScopeService {
  /**
   * Live resources somebody read, by environment, with when they last did;
   * refreshed when their environment's scan settles until the demand expires.
   */
  private readonly demanded = new Map<string, Map<string, number>>();
  private readonly running = new Map<string, Promise<void>>();
  /** Asked for while running, so the answer may predate the request: run once more. */
  private readonly rerun = new Set<string>();
  /** Tree-mode scopes' last comparisons, by resource key (skip an unmoved scan). */
  private readonly treeComparisons = new Map<string, TreeComparison>();
  /** `merge-base` answers by tips and diff-input fingerprint. */
  private readonly mergeBases = new Map<string, { mergeBase: string; at: number }>();
  /** Each environment's last stamped scan reads, by environment. */
  private readonly scanReads = new Map<string, ScanReads>();
  private stopped = false;
  /** Tree-mode refreshes a scan answered without running Git. */
  skippedTreeScans = 0;
  /** Scans whose revisions and diff inputs came from unchanged stamps. */
  reusedScanReads = 0;

  constructor(
    private readonly deps: {
      measurements: ChangeMeasurementService;
      projections: ChangeProjectionService;
      registry: WorktreeRegistry;
      environmentTarget: (environmentId: string) => Promise<WorktreeTarget | null>;
      prBaseBranch?: (environmentId: string) => Promise<string | null>;
      announce: (resourceKey: string) => void;
      /** Tell whoever shows the resource to read it again. */
      resetView: (resourceKey: string) => void;
      demandTtlMs: () => number;
    },
  ) {}

  /** A read of a Git scope resource: compute it now and renew its demand. Never throws. */
  ensure(resourceKey: string): Promise<void> {
    const parts = parseChangeResourceKey(resourceKey);
    if (!parts || !isGitScope(parts.scope) || parts.ownerKind !== "environment")
      return Promise.resolve();
    const [environmentId, commit] = parts.ownerId.split("@");
    if (!environmentId) return Promise.resolve();
    // A pinned resource never changes, so a scan has nothing to refresh.
    if (parts.selector === "live") {
      let keys = this.demanded.get(environmentId);
      if (!keys) {
        keys = new Map();
        this.demanded.set(environmentId, keys);
      }
      keys.set(resourceKey, Date.now());
    }
    return this.recompute(resourceKey, parts.scope, environmentId, commit);
  }

  private recompute(
    resourceKey: string,
    scope: GitScope,
    environmentId: string,
    commit: string | undefined,
    share?: GitScanShare,
  ): Promise<void> {
    const pending = this.running.get(resourceKey);
    if (pending) {
      this.rerun.add(resourceKey);
      return pending;
    }
    const run = this.compute(scope, environmentId, commit, share)
      .catch((error) => {
        this.treeComparisons.delete(resourceKey);
        this.deps.projections.setFreshness(resourceKey, {
          observationState: "degraded",
          freshness: {
            lastAttemptAt: new Date().toISOString(),
            lastSuccessfulCheckAt: null,
            lastContentChangeObservedAt: null,
            observedAt: null,
            requiredObservationEpoch: null,
            checkedObservationEpoch: null,
          },
          stale: true,
          unavailableReason: scopeUnavailableReason(captureErrorReason(error)),
        });
        this.deps.projections.bump(resourceKey);
        this.deps.announce(resourceKey);
      })
      .finally(() => {
        this.running.delete(resourceKey);
        if (!this.rerun.delete(resourceKey) || this.stopped) return;
        // Whoever joined this run waits for the one that covers their request.
        if (this.demanded.get(environmentId)?.has(resourceKey)) {
          return this.recompute(resourceKey, scope, environmentId, commit);
        }
      });
    this.running.set(resourceKey, run);
    return run;
  }

  /**
   * The environment's state moved: recompute every live Git scope read within
   * its demand window, and retire the rest (see the file comment). `scan` is
   * the settled scan's context, when it allows a tree comparison to be reused.
   */
  invalidate(environmentId: string, scan: GitScanContext | null = null): void {
    const keys = this.demanded.get(environmentId);
    if (!keys) return;
    const ttlMs = this.deps.demandTtlMs();
    const now = Date.now();
    const live = [...keys].filter(([, lastReadAt]) => now - lastReadAt < ttlMs);
    const attributePaths = new Set<string>();
    let attributePathBytes = 0;
    for (const [key] of live) {
      for (const path of this.treeComparisons.get(key)?.attributePaths ?? []) {
        if (attributePaths.has(path)) continue;
        attributePathBytes += Buffer.byteLength(path) * 2 + 8;
        if (attributePathBytes > MAX_SCOPE_ATTRIBUTE_PATH_BYTES) break;
        attributePaths.add(path);
      }
      if (attributePathBytes > MAX_SCOPE_ATTRIBUTE_PATH_BYTES) break;
    }
    const share = new GitScanShare(
      live.some(([key]) => parseChangeResourceKey(key)?.scope === "pull-request"),
      scan,
      live.some(([key]) => parseChangeResourceKey(key)?.scope === "committed-net"),
      attributePaths,
    );
    for (const [key, lastReadAt] of Array.from(keys)) {
      if (now - lastReadAt < ttlMs) {
        const parts = parseChangeResourceKey(key);
        if (parts && isGitScope(parts.scope)) {
          void this.recompute(key, parts.scope, environmentId, undefined, share);
        }
        continue;
      }
      keys.delete(key);
      const freshness = this.deps.projections.getFreshness(key);
      if (freshness) this.deps.projections.setFreshness(key, { ...freshness, stale: true });
      this.deps.resetView(key);
    }
    if (keys.size === 0) this.demanded.delete(environmentId);
  }

  forget(environmentId: string): void {
    this.demanded.delete(environmentId);
    this.scanReads.delete(environmentId);
    for (const scope of GIT_SCOPES)
      if (scope !== "commit")
        this.treeComparisons.delete(gitScopeResourceKey(scope, environmentId));
  }

  /** No further recompute starts on its own after this. */
  stop(): void {
    this.stopped = true;
  }

  /** Settles when no recompute is running. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running.values());
  }

  private async runner(target: WorktreeTarget): Promise<GitRunner> {
    return async (args, stdin, options) => {
      const result =
        target.kind === "local"
          ? await runCommandBuffer(
              "git",
              [...SAFE_GIT_CONFIG, "-C", target.worktreePath, ...args],
              {
                timeoutMs: 60_000,
                ...options,
                env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
                ...(stdin === undefined ? {} : { stdin }),
              },
            )
          : await runCommandBuffer(
              "docker",
              [
                "exec",
                ...(stdin === undefined ? [] : ["-i"]),
                "-e",
                "GIT_OPTIONAL_LOCKS=0",
                target.containerId,
                "git",
                ...SAFE_GIT_CONFIG,
                "-C",
                target.root ?? "/workspace",
                ...args,
              ],
              { timeoutMs: 60_000, ...options, ...(stdin === undefined ? {} : { stdin }) },
            );
      return result.stdout.toString("utf8");
    };
  }

  /** The immutable commit the environment's own measurement compares against, if any. */
  private environmentBase(environmentId: string): string | null {
    const version = this.deps.projections.selectedMeasurement(
      environmentChangeResourceKey(environmentId),
    )?.baselineVersion;
    const oid = version?.slice(version.lastIndexOf("@") + 1);
    return oid && version?.includes("@") && OID.test(oid) ? oid : null;
  }

  private async resolve(git: GitRunner, ref: string): Promise<string | null> {
    const value = (
      await git(["rev-parse", "--verify", "-q", `${ref}^{commit}`]).catch(() => "")
    ).trim();
    return OID.test(value) ? value : null;
  }

  /**
   * Several revisions in one `git cat-file --batch-check` run, each peeled
   * to a commit as `rev-parse --verify <ref>^{commit}` would; null for one
   * that does not resolve. Falls back to one `rev-parse` each if the batch fails.
   */
  private async resolveMany(
    git: GitRunner,
    refs: readonly string[],
  ): Promise<Map<string, string | null>> {
    const answers = new Map<string, string | null>();
    const batched = refs.filter((ref) => BATCH_REF.test(ref));
    const output = await git(
      ["cat-file", "--batch-check=%(objectname)"],
      batched.map((ref) => `${ref}^{commit}\n`).join(""),
    ).catch(() => null);
    const lines = output?.split("\n") ?? [];
    for (const [index, ref] of batched.entries()) {
      if (output === null) break;
      const line = lines[index]?.trim() ?? "";
      answers.set(ref, OID.test(line) ? line : null);
    }
    for (const ref of refs) if (!answers.has(ref)) answers.set(ref, await this.resolve(git, ref));
    return answers;
  }

  private remember<T>(memo: Map<string, T>, key: string, value: T, limit = TREE_MEMO_LIMIT): void {
    memo.delete(key);
    memo.set(key, value);
    while (memo.size > limit) memo.delete(memo.keys().next().value!);
  }

  private async compute(
    scope: GitScope,
    environmentId: string,
    commit: string | undefined,
    share?: GitScanShare,
  ): Promise<void> {
    const target = await this.deps.environmentTarget(environmentId);
    if (!target) throw new CaptureError("runtime-unavailable");
    const identity = await this.deps.registry.resolve(target);
    const git = await this.runner(target);
    const resourceKey = gitScopeResourceKey(scope, environmentId, commit);
    const startedAt = new Date().toISOString();
    // A scan's scopes share their reads; a read of one scope reads for itself.
    const once = <T>(key: string, read: () => Promise<T>) =>
      share ? share.once(key, read) : read();
    const baseBranch = () =>
      once("pr-base-branch", async () => (await this.deps.prBaseBranch?.(environmentId)) ?? null);
    const refs = () =>
      once("refs", async () => {
        const branch = share?.pullRequest ? await baseBranch() : null;
        return ["HEAD", ...(branch ? [`origin/${branch}`, branch] : [])];
      });
    const extra = async () => [
      await installedGitVersion(),
      identity?.worktreeId ?? "",
      identity?.incarnation ?? "",
    ];
    const fingerprinted =
      scope === "pull-request" ||
      share?.pullRequest === true ||
      (!!share?.scan && share.treeScopes);
    // A scan with tree-mode scopes may reuse the previous scan's reads; a
    // read of one scope always asks Git (see the file comment).
    const stamped = share?.scan && (share.treeScopes || share.pullRequest) ? share : null;
    const readsKey = async () =>
      JSON.stringify([
        target.kind === "local" ? target.worktreePath : [target.containerId, target.root ?? ""],
        ...(await extra()),
        ...(await refs()),
      ]);
    // The previous scan's reads, when every file they came from is unchanged.
    const warm = () =>
      once("warm", async (): Promise<ScanReads | null> => {
        if (!stamped) return null;
        const reads = this.scanReads.get(environmentId);
        if (
          !reads ||
          reads.key !== (await readsKey()) ||
          Date.now() - reads.at >= TREE_COMPARISON_MAX_REUSE_MS ||
          ![...stamped.attributePaths].every((path) => reads.attributePaths.has(path))
        )
          return null;
        const current = await probeStamps(target, reads.stamps.paths);
        if (!current || current.some((value, index) => value !== reads.stamps.values[index]))
          return null;
        this.reusedScanReads += 1;
        return reads;
      });
    const revisions = share
      ? () =>
          once(
            "revisions",
            async () => (await warm())?.revisions ?? this.resolveMany(git, await refs()),
          )
      : null;
    const resolveRef = async (ref: string) => {
      const known = await revisions?.();
      return known?.has(ref) ? known.get(ref)! : this.resolve(git, ref);
    };
    // Configuration, filter drivers and the fingerprint of everything else a
    // tree comparison depends on: one read, shared by the scan's scopes.
    const diffInputs = async () =>
      once("inputs", async () => {
        const reused = await warm();
        if (reused) return { ...reused.inputs };
        // Resolved first, so the stamps taken after the inputs cover them.
        const known = stamped ? await revisions!() : null;
        const inputs = await readGitDiffInputs(
          target,
          git,
          await extra(),
          fingerprinted,
          [...(share?.attributePaths ?? [])].sort(),
          stamped ? { refs: await refs(), startedAt: stamped.startedAt } : undefined,
        );
        if (inputs.unsafeInput) throw new CaptureError("capture-file-unsupported");
        if (inputs.config === null) throw new CaptureError("capture-file-unavailable");
        if (stamped && known && inputs.fingerprint && inputs.stamps) {
          this.remember(
            this.scanReads,
            environmentId,
            {
              key: await readsKey(),
              attributePaths: new Set(stamped.attributePaths),
              revisions: known,
              inputs: { config: inputs.config, fingerprint: inputs.fingerprint },
              stamps: inputs.stamps,
              at: stamped.startedAt,
            },
            SCAN_READS_LIMIT,
          );
        } else if (stamped) {
          this.scanReads.delete(environmentId);
        }
        return { config: inputs.config, fingerprint: inputs.fingerprint };
      });
    // Only a scan reuses: a read always asks Git (see the file comment).
    const reuse = share?.scan ?? null;
    await gitDockerScanPool.run(
      { kind: "diff-scan", priority: "interactive", target: `git-scope:${environmentId}` },
      async () => {
        const head = await resolveRef("HEAD");
        let before: string;
        let after: string | null; // null: the working tree or index
        let mode: "cached" | "worktree" | "trees";
        let baselineVersion: string;
        const reasons: string[] = [];
        switch (scope) {
          case "staged":
            before = head ?? EMPTY_TREE;
            after = null;
            mode = "cached";
            baselineVersion = `HEAD@${before}`;
            if (!head) reasons.push("unborn-head");
            break;
          case "unstaged":
            before = "index";
            after = null;
            mode = "worktree";
            baselineVersion = "index";
            break;
          case "uncommitted-net":
            before = head ?? EMPTY_TREE;
            after = null;
            mode = "worktree";
            baselineVersion = `HEAD@${before}`;
            if (!head) reasons.push("unborn-head");
            break;
          case "committed-net": {
            const base = this.environmentBase(environmentId);
            if (!base) throw new CaptureError("baseline-unavailable");
            if (!head) throw new CaptureError("head-unavailable");
            before = base;
            after = head;
            mode = "trees";
            baselineVersion = committedBaselineVersion(head, base);
            break;
          }
          case "commit": {
            const sha = commit ? await this.resolve(git, commit) : null;
            if (!sha) throw new CaptureError("commit-not-found");
            before = (await this.resolve(git, `${sha}^1`)) ?? EMPTY_TREE;
            after = sha;
            mode = "trees";
            baselineVersion = `commit:${sha}^1@${before}`;
            break;
          }
          case "pull-request": {
            const branch = await baseBranch();
            const base = branch
              ? ((await resolveRef(`origin/${branch}`)) ?? (await resolveRef(branch)))
              : null;
            if (!base || !head) throw new CaptureError("pull-request-base-unavailable");
            // Both tips are fixed oids; the fingerprint covers the history
            // Git can see (shallow boundary, grafts, replace refs).
            const fingerprint = (await diffInputs()).fingerprint;
            const tips = fingerprint ? `${base}:${head}|${fingerprint}` : null;
            const known = tips && reuse ? this.mergeBases.get(tips) : undefined;
            const reusable = known && Date.now() - known.at < TREE_COMPARISON_MAX_REUSE_MS;
            const mergeBase = reusable
              ? known.mergeBase
              : await once(`merge-base:${base}:${head}`, async () =>
                  (await git(["merge-base", base, head]).catch(() => "")).trim(),
                );
            if (!OID.test(mergeBase)) throw new CaptureError("pull-request-base-unavailable");
            if (tips && !reusable) {
              this.remember(this.mergeBases, tips, { mergeBase, at: Date.now() });
            }
            before = mergeBase;
            after = head;
            mode = "trees";
            baselineVersion = `pr:${branch}@${mergeBase}`;
            // The forge's own base/head may differ; this is the local policy.
            reasons.push("local-pull-request-policy");
            break;
          }
        }
        const inputs = await diffInputs();
        // A tree-mode scope compares two fixed commits. When a scan finds the
        // same pair, the same diff inputs and the same scan base, the
        // published answer still holds and the scope diff can be skipped.
        const comparisonKey =
          mode === "trees" && reuse && inputs.fingerprint
            ? `${before}..${after}|${inputs.fingerprint}|${reuse.baseOid}`
            : null;
        const last = this.treeComparisons.get(resourceKey);
        if (
          comparisonKey !== null &&
          last?.key === comparisonKey &&
          last.baselineVersion === baselineVersion &&
          Date.now() - last.at < TREE_COMPARISON_MAX_REUSE_MS &&
          this.deps.projections.selectedMeasurement(resourceKey)?.baselineVersion ===
            baselineVersion
        ) {
          this.skippedTreeScans += 1;
          return;
        }
        const range =
          mode === "cached"
            ? ["--cached", before]
            : mode === "worktree"
              ? before === "index"
                ? []
                : [before]
              : [before, after!];
        // A clean/smudge/process filter is an external program: it never runs,
        // and worktree bytes it would transform are reported, not miscounted.
        const filters = filterDriversFrom(inputs.config);
        const changes: GitFileChange[] = parseGitDiffSummary(
          await git(
            [
              ...filters.neutralize,
              "diff",
              "--no-ext-diff",
              "--no-textconv",
              "--raw",
              "--numstat",
              "-z",
              "-M",
            ].concat(range),
          ),
        ).changes;
        if (scope === "unstaged" || scope === "uncommitted-net") {
          const untracked = (await git(["ls-files", "-z", "--others", "--exclude-standard"]))
            .split("\0")
            .filter(Boolean);
          const listed = new Set(changes.map((change) => change.path));
          const scanned = untracked.slice(0, 2_000);
          if (scanned.some((path) => listed.has(path))) reasons.push("ambiguous-index-membership");
          const unlisted = scanned.filter((path) => !listed.has(path));
          const counts = await mapWithConcurrency(
            unlisted,
            UNTRACKED_SCAN_CONCURRENCY,
            async (path) =>
              target.kind === "local"
                ? await countUntrackedFileLines(target.worktreePath, path).catch(() => null)
                : null,
          );
          unlisted.forEach((path, index) => {
            const counted = counts[index];
            changes.push({
              path,
              filename: path,
              directory: "",
              additions: counted?.kind === "text" ? counted.lines : 0,
              deletions: 0,
              status: "?",
              ...(counted?.kind === "binary" ? { binary: true as const } : {}),
              ...(!counted || (counted.kind !== "text" && counted.kind !== "binary")
                ? { countOmitted: true as const }
                : {}),
            });
          });
          if (untracked.length > 2_000) reasons.push("untracked-scan-capped");
        }
        const filtered =
          mode === "worktree"
            ? await filteredPaths(
                git,
                filters.names,
                changes.map((change) => change.path),
              )
            : new Set<string>();
        if (filtered.size > 0) reasons.push("git-filter-unsupported");
        await this.publish({
          scope,
          environmentId,
          resourceKey,
          identity,
          changes,
          filtered,
          baselineVersion,
          reasons,
          finality: mode === "trees" ? "final" : "provisional",
        });
        if (mode === "trees") {
          const attributePaths = scopeAttributePaths(changes);
          // The inventory omits some worktree directories (for example
          // embedded repositories). Reuse requires probing every ancestor
          // that can apply an attribute to the paths measured in this scope.
          const covered =
            attributePaths &&
            share &&
            [...attributePaths].every((path) => share.attributePaths.has(path));
          this.remember(this.treeComparisons, resourceKey, {
            key: covered ? comparisonKey : null,
            attributePaths,
            baselineVersion,
            at: Date.now(),
          });
        }
      },
    );
    this.deps.projections.setFreshness(resourceKey, {
      observationState: "fresh",
      checkStartedAt: startedAt,
      freshness: {
        lastAttemptAt: startedAt,
        lastSuccessfulCheckAt: new Date().toISOString(),
        lastContentChangeObservedAt: null,
        observedAt: new Date().toISOString(),
        requiredObservationEpoch: null,
        checkedObservationEpoch: null,
      },
    });
    this.deps.projections.bump(resourceKey);
    this.deps.announce(resourceKey);
  }

  private async publish(input: {
    scope: GitScope;
    environmentId: string;
    resourceKey: string;
    identity: { worktreeId: string; incarnation: string } | null;
    changes: GitFileChange[];
    /** Paths whose Git representation needs an external filter. */
    filtered: ReadonlySet<string>;
    baselineVersion: string;
    reasons: string[];
    finality: "final" | "provisional";
  }): Promise<void> {
    let additions: LineCount = exactCount(0);
    let deletions: LineCount = exactCount(0);
    const files: MeasurementFileRecord[] = input.changes.map((change) => {
      const filtered = input.filtered.has(change.path);
      const counts = filtered
        ? { additions: unknownCount(), deletions: unknownCount() }
        : change.binary
          ? { additions: notApplicableCount(), deletions: notApplicableCount() }
          : change.countOmitted
            ? { additions: unknownCount(), deletions: unknownCount() }
            : { additions: exactCount(change.additions), deletions: exactCount(change.deletions) };
      additions = addLineCounts(additions, counts.additions);
      deletions = addLineCounts(deletions, counts.deletions);
      const status = statusOf(change.status);
      const pathId = encodePath(new TextEncoder().encode(change.path));
      return {
        pathId,
        oldPath: change.originalPath
          ? encodePath(new TextEncoder().encode(change.originalPath))
          : status === "added"
            ? null
            : pathId,
        newPath: status === "deleted" ? null : pathId,
        oldBlob: null,
        newBlob: null,
        oldMode: null,
        newMode: null,
        status,
        fileKind: filtered
          ? "unknown"
          : change.binary
            ? "binary"
            : change.countOmitted
              ? "unknown"
              : "text",
        additions: counts.additions.value,
        additionsQuality: counts.additions.quality,
        deletions: counts.deletions.value,
        deletionsQuality: counts.deletions.quality,
        bodyState: "not-retained",
        reason: filtered ? "git-filter-unsupported" : change.countOmitted ? "count-omitted" : null,
      };
    });
    if (input.changes.some((change) => change.countOmitted)) input.reasons.push("count-omitted");
    const capped = input.reasons.includes("untracked-scan-capped");
    const partial =
      capped || input.reasons.includes("ambiguous-index-membership") || input.filtered.size > 0;
    if (capped) {
      if (additions.value !== null) additions = partialCount(additions.value);
      if (deletions.value !== null) deletions = partialCount(deletions.value);
    }
    const measurements = this.deps.measurements;
    const draft = {
      ...measurements.base({
        scope: input.scope,
        owner: { environmentId: input.environmentId },
        worktreeId: input.identity?.worktreeId ?? `unresolved:${input.environmentId}`,
        worktreeIncarnation: input.identity?.incarnation ?? "unknown",
      }),
      baselineVersion: input.baselineVersion,
      origin: "git-observation" as const,
      algorithmPolicyId: gitNumstatAlgorithmId(await installedGitVersion()),
      representationPolicyId: GIT_REPRESENTATION_ID,
      effectClaim: "workspace-observed" as const,
      finality: input.finality,
      boundary: {
        before: "not-applicable" as const,
        after:
          input.finality === "final"
            ? ("not-applicable" as const)
            : ("running-observation" as const),
      },
      attribution: {
        basis: "workspace-observation" as const,
        writerIsolation: "shared" as const,
        overlap: "unknown" as const,
      },
      completeness: {
        files: partial ? ("partial" as const) : ("complete" as const),
        reasons: [...new Set(input.reasons)].sort(),
        omittedFileCount: partial ? null : 0,
      },
      totals: { additions, deletions, changedFiles: input.changes.length },
    };
    const owner = { kind: `git-${input.scope}`, id: input.resourceKey };
    const cappedRows = measurements.capFileRows(draft, files);
    const { measurement } = measurements.seal(cappedRows.draft, owner, null, undefined, files);
    measurements.publish({
      measurement,
      owner,
      files: cappedRows.rows,
      identity: null,
      resourceKey: input.resourceKey,
    });
  }
}
