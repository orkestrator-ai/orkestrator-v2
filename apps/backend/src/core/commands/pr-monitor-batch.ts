/**
 * One GraphQL query for the open pull requests that share a `gh` host and
 * credential (#1661, BG-6).
 *
 * Each monitored PR used to cost a `gh pr view` every 20 s, plus a separate
 * rollup read every minute. Local environments all run the host's `gh` with
 * the credential selected in Settings, so their PRs on one host can be read
 * together: the first lookup that finds no recent reading asks GitHub about
 * every PR of its group in one aliased query, and the other members' polls in
 * the next few seconds are answered from that reading without a process.
 *
 * A container sources its own runtime credential, and the backend cannot
 * prove two of them equal, so no container credential crosses an environment
 * boundary. A container's PR first asks the host's group (the host's own
 * credential reads it when it can), and otherwise a group of its own whose
 * query runs inside that container (`PrBatchGroup.containerId`): one
 * `docker exec` for the PR and its rollup instead of two (efficiency plan
 * 3003, L-7).
 *
 * The reader is an optimisation only. Anything it cannot answer (a member
 * GitHub left out, an unparseable or failed batch, a PR on another host)
 * returns null and the caller takes the per-PR path, so a batch never decides
 * a reading the old path would have read differently. Rate-limit and timeout
 * failures are rethrown so the monitor's cooldown and backoff still apply.
 *
 * Check contexts (up to a page of 100 per PR) are selected only for members
 * that want a rollup: the requester when its caller asked for one, and other
 * members whose rollup falls due before the reading expires (network-bytes
 * 1005). The monitor consumes a rollup at most
 * once a minute against 20 s pull request polls, so most rounds carry none.
 *
 * Bounds: groups, members per group and PRs per query are capped; a member
 * that stops asking ages out. Readings are in memory only and never logged.
 */

import { parseGitHubPullRequestUrl } from "./review.js";
import {
  classifyPrDetectionFailure,
  DEFAULT_PR_MONITOR_POLICY,
  rateLimitCooldown,
} from "../git/index.js";

/** PRs per query: one page of aliases keeps a batch well inside one rate-limit point. */
export const PR_BATCH_MAX_PULL_REQUESTS = 25;
/** A background poll accepts a group reading this old; half the 20 s cadence. */
export const PR_BATCH_READING_MAX_AGE_MS = 10_000;
/** A member that has not asked for this long leaves its group's queries. */
export const PR_BATCH_MEMBER_TTL_MS = 15 * 60_000;
/** After a failed batch the group takes the per-PR path for this long. */
export const PR_BATCH_FAILURE_BACKOFF_MS = 5 * 60_000;
/** A PR GitHub left out of a batch is read on its own for this long. */
export const PR_BATCH_EXCLUDED_MS = 10 * 60_000;
/** Same budget as one per-PR lookup (`PR_DETECTION_TIMEOUT_MS`). */
export const PR_BATCH_TIMEOUT_MS = 30_000;
const MAX_GROUPS = 16;
/**
 * Container groups (one per container) are bounded on their own, so many
 * containers never evict the host's groups.
 */
const MAX_CONTAINER_GROUPS = 64;
const MAX_MEMBERS_PER_GROUP = 64;
/** One page of rollup contexts, as `git/pr-required-checks.ts` reads; more leaves the rollup to `gh pr view`. */
const CONTEXT_PAGE = 100;
/**
 * Another member's contexts ride along once its last rollup reading is this
 * old: the monitor's rollup interval (`PR_CHECK_SUMMARY_REFRESH_INTERVAL_MS`,
 * 60 s) less the age a shared reading may have, so the reading that answers
 * its next rollup-due poll already carries them.
 */
export const PR_BATCH_ROLLUP_DUE_MS = 60_000 - PR_BATCH_READING_MAX_AGE_MS;

/**
 * Which `gh` host and credential a batch runs with. `key` is opaque and must
 * name a credential boundary the backend can prove, never a token or its hash.
 */
export interface PrBatchGroup {
  key: string;
  host: string;
  /** The query runs in this container, with its own runtime credential; absent on the host. */
  containerId?: string;
}

export interface PrBatchReading {
  /** The PR in `gh pr view --json` shape, for the existing parsers. */
  pullRequest: Record<string, unknown>;
  /**
   * Rollup contexts of `headRefOid`; null when incomplete (more than a page,
   * head moved) or when the query did not select them (`rollupRead` false).
   */
  rollup: unknown[] | null;
  /** Whether the query that produced this reading selected the PR's check contexts. */
  rollupRead: boolean;
  /** Monotonic start of the query that produced it. */
  startedAt: number;
}

export type PrBatchRunner = (group: PrBatchGroup, args: string[]) => Promise<string>;

export interface PrMonitorBatchReaderOptions {
  run: PrBatchRunner;
  now?: () => number;
  /**
   * PRs whose reading changed in a batch some other PR asked for. The monitor
   * uses it to re-read a quiet entry at once instead of at its slow cadence.
   */
  onChanged?: (prUrls: string[]) => void;
}

interface PrBatchMember {
  url: string;
  owner: string;
  repo: string;
  number: string;
}

interface Flight {
  urls: Set<string>;
  /** Members whose check contexts this flight selected. */
  rollupUrls: Set<string>;
  promise: Promise<Map<string, PrBatchReading>>;
}

interface GroupState {
  /** url → monotonic time it last asked; insertion order is recency. */
  members: Map<string, number>;
  /** url → monotonic time until which it is read on its own. */
  excluded: Map<string, number>;
  /** url → monotonic time it last asked for a rollup; only these ride along with contexts. */
  rollupAskedAt: Map<string, number>;
  /** url → start of the newest query that read its contexts. */
  rollupReadAt: Map<string, number>;
  suspendedUntil: number;
  rateLimitedUntil: number;
  rateLimitStrikes: number;
  flights: Set<Flight>;
  /** Whether the group's query runs in a container. */
  container: boolean;
}

const PULL_REQUEST_FIELDS = [
  "url",
  "title",
  "state",
  "headRefOid",
  "baseRefOid",
  "headRefName",
  "baseRefName",
  "isCrossRepository",
  "isDraft",
  "mergeable",
  "mergeStateStatus",
  "updatedAt",
] as const;

/** The pull request without its checks: what every member's poll needs. */
const PULL_REQUEST_FRAGMENT = `fragment pr on PullRequest {
  ${PULL_REQUEST_FIELDS.join(" ")}
  autoMergeRequest { enabledAt }
}`;

/** The pull request with its head's rollup contexts, for members due a rollup. */
const PULL_REQUEST_WITH_CHECKS_FRAGMENT = `fragment prc on PullRequest {
  ...pr
  commits(last: 1) { nodes { commit { oid statusCheckRollup {
    contexts(first: ${CONTEXT_PAGE}) {
      pageInfo { hasNextPage }
      nodes {
        __typename
        ... on CheckRun { name checkSuite { workflowRun { workflow { name } } } status conclusion }
        ... on StatusContext { context state }
      }
    }
  } } } }
}`;

/** The repository and number of a github.com PR URL, or null for one a batch cannot name. */
export function prBatchMember(url: string): PrBatchMember | null {
  try {
    const { owner, repo, number } = parseGitHubPullRequestUrl(url);
    return { url, owner, repo, number };
  } catch {
    return null;
  }
}

/**
 * `gh api graphql` arguments for one aliased query; names travel as variables,
 * never in the text. Members in `rollupUrls` (all of them when it is omitted)
 * select their head's check contexts; the rest select the pull request only.
 */
export function prBatchQueryArgs(
  host: string,
  members: readonly PrBatchMember[],
  rollupUrls?: ReadonlySet<string>,
): string[] {
  const withChecks = (member: PrBatchMember) => !rollupUrls || rollupUrls.has(member.url);
  const variables = members
    .map((_, index) => `$o${index}: String!, $r${index}: String!, $n${index}: Int!`)
    .join(", ");
  const aliases = members
    .map(
      (member, index) =>
        `p${index}: repository(owner: $o${index}, name: $r${index}) { pullRequest(number: $n${index}) { ...${withChecks(member) ? "prc" : "pr"} } }`,
    )
    .join(" ");
  // GraphQL refuses a fragment the operation does not use, so `prc` is
  // defined only when some member selects it (`pr` is always used through it).
  const fragments = members.some(withChecks)
    ? `${PULL_REQUEST_FRAGMENT} ${PULL_REQUEST_WITH_CHECKS_FRAGMENT}`
    : PULL_REQUEST_FRAGMENT;
  const query = `query(${variables}) { ${aliases} } ${fragments}`.replace(/\s+/g, " ");
  const args = ["api", "graphql", "--hostname", host, "-f", `query=${query}`];
  members.forEach((member, index) => {
    args.push(
      "-f",
      `o${index}=${member.owner}`,
      "-f",
      `r${index}=${member.repo}`,
      "-F",
      `n${index}=${member.number}`,
    );
  });
  return args;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Readings by URL for the aliases GitHub answered. An alias whose PR is
 * missing, or whose URL differs from the one asked for (a renamed
 * repository), is left out so its caller reads it on its own. Throws when
 * the output is not a GraphQL response with data (an authentication or
 * server failure), which suspends the whole group. `rollupUrls` names the
 * members whose contexts the query selected (all of them when omitted).
 */
export function parsePrBatchResponse(
  stdout: string,
  urls: readonly string[],
  startedAt: number,
  rollupUrls?: ReadonlySet<string>,
): Map<string, PrBatchReading> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new Error("Failed to parse batched PR output");
  }
  const response = record(parsed);
  if (!response) throw new Error("Failed to parse batched PR output");
  const data = record(response.data);
  if (!data) throw new Error("GitHub returned no batched PR data");
  // GraphQL may null a field or one of its ancestors. Keep independently
  // answered aliases, and distinguish a failed commits subtree from no checks.
  const aliasErrors = new Map<string, "rollup" | "pull-request">();
  if (Array.isArray(response.errors)) {
    for (const error of response.errors) {
      const path = record(error)?.path;
      if (!Array.isArray(path) || typeof path[0] !== "string") {
        throw new Error("GitHub returned an unscoped batched PR error");
      }
      if (aliasErrors.get(path[0]) === "pull-request") continue;
      aliasErrors.set(
        path[0],
        path[1] === "pullRequest" && path[2] === "commits" ? "rollup" : "pull-request",
      );
    }
  }
  const readings = new Map<string, PrBatchReading>();
  urls.forEach((url, index) => {
    const alias = `p${index}`;
    const error = aliasErrors.get(alias);
    if (error === "pull-request") return;
    const pullRequest = record(record(data[alias])?.pullRequest);
    if (!pullRequest || pullRequest.url !== url) return;
    const shaped: Record<string, unknown> = {};
    for (const field of PULL_REQUEST_FIELDS) {
      if (field in pullRequest) shaped[field] = pullRequest[field];
    }
    if ("autoMergeRequest" in pullRequest) shaped.autoMergeRequest = pullRequest.autoMergeRequest;
    const rollupRead = !rollupUrls || rollupUrls.has(url);
    readings.set(url, {
      pullRequest: shaped,
      rollup: !rollupRead || error === "rollup" ? null : batchRollup(pullRequest),
      rollupRead,
      startedAt,
    });
  });
  return readings;
}

/** The head commit's rollup contexts, `[]` for a head with none, null when not one whole page. */
function batchRollup(pullRequest: Record<string, unknown>): unknown[] | null {
  const nodes = record(pullRequest.commits)?.nodes;
  const commit = Array.isArray(nodes) ? record(record(nodes[0])?.commit) : null;
  if (!commit || typeof commit.oid !== "string" || commit.oid !== pullRequest.headRefOid) {
    return null;
  }
  if (commit.statusCheckRollup === null) return [];
  const contexts = record(record(commit.statusCheckRollup)?.contexts);
  if (!contexts || !Array.isArray(contexts.nodes)) return null;
  if (record(contexts.pageInfo)?.hasNextPage !== false) return null;
  return contexts.nodes;
}

function pullRequestFingerprint(reading: PrBatchReading): string {
  return JSON.stringify(reading.pullRequest);
}

function rollupFingerprint(reading: PrBatchReading): string {
  return JSON.stringify(reading.rollup);
}

/** Shares one GitHub query among the open PRs of a host and credential. */
export class PrMonitorBatchReader {
  private readonly run: PrBatchRunner;
  private readonly now: () => number;
  private readonly onChanged: ((prUrls: string[]) => void) | undefined;
  private readonly groups = new Map<string, GroupState>();
  /** `group\0url` → latest reading. */
  private readonly readings = new Map<string, PrBatchReading>();
  /** `group\0url` → fingerprint of the latest pull request reading, to notice a change. */
  private readonly fingerprints = new Map<string, string>();
  /** `group\0url` → fingerprint of the latest rollup read; lean readings leave it as it was. */
  private readonly rollupFingerprints = new Map<string, string>();
  /** `group\0url` → newest query/fallback sequence; older flights cannot publish or return. */
  private readonly notBefore = new Map<string, number>();
  /** Bumped by invalidation; a batch started under an older epoch stores nothing. */
  private epoch = 0;
  private sequence = 0;

  constructor(options: PrMonitorBatchReaderOptions) {
    this.run = options.run;
    this.now = options.now ?? (() => performance.now());
    this.onChanged = options.onChanged;
  }

  /**
   * The PR's reading from its group, or null when the caller should read it
   * on its own. `fresh` skips cached and in-flight readings: a user or a
   * pending intent is waiting on GitHub's current answer. A container's
   * opportunistic host lookup respects the host cooldown even when fresh.
   * `rollup` asks for the head's check contexts too; a cached or in-flight
   * reading that did not select them never answers it.
   */
  async read(
    group: PrBatchGroup,
    url: string,
    options: { fresh?: boolean; respectRateLimit?: boolean; rollup?: boolean } = {},
  ): Promise<PrBatchReading | null> {
    const member = prBatchMember(url);
    if (!member) return null;
    const now = this.now();
    const state = this.groupState(group);
    if ((options.respectRateLimit ?? !options.fresh) && state.rateLimitedUntil > now) {
      throw Object.assign(new Error("GitHub batch rate limit cooldown"), {
        retryAfterMs: state.rateLimitedUntil - now,
      });
    }
    if ((state.excluded.get(url) ?? 0) > now) return null;
    state.excluded.delete(url);
    state.members.delete(url);
    state.members.set(url, now);
    const rollup = options.rollup === true;
    if (rollup) state.rollupAskedAt.set(url, now);
    this.boundMembers(group.key, state, now);
    const key = readingKey(group.key, url);
    if (!options.fresh) {
      const cached = this.readings.get(key);
      if (
        cached &&
        now - cached.startedAt <= PR_BATCH_READING_MAX_AGE_MS &&
        (!rollup || cached.rollupRead)
      ) {
        return cached;
      }
      for (const flight of Array.from(state.flights).reverse()) {
        if (flight.urls.has(url) && (!rollup || flight.rollupUrls.has(url))) {
          return (await flight.promise).get(url) ?? null;
        }
      }
    }
    if (state.suspendedUntil > now) return null;
    const members = [member];
    const rollupUrls = new Set<string>(rollup ? [url] : []);
    for (const candidate of Array.from(state.members.keys()).reverse()) {
      if (members.length >= PR_BATCH_MAX_PULL_REQUESTS) break;
      if (candidate === url || (state.excluded.get(candidate) ?? 0) > now) continue;
      const other = prBatchMember(candidate);
      if (!other) continue;
      members.push(other);
      // A fresh read forces contexts for its requester only; other members
      // ride along with theirs just when they are due, as in any round.
      if (this.rollupDue(state, candidate, now)) rollupUrls.add(candidate);
    }
    return (await this.start(group, state, members, url, rollupUrls)).get(url) ?? null;
  }

  /** Whether another member's next rollup-due poll would find no reading with contexts. */
  private rollupDue(state: GroupState, url: string, now: number): boolean {
    if (!state.rollupAskedAt.has(url)) return false;
    const readAt = state.rollupReadAt.get(url);
    return readAt === undefined || now - readAt >= PR_BATCH_ROLLUP_DUE_MS;
  }

  /** A direct read can exhaust the same credential budget as a batch. */
  async readUnbatched<T>(group: PrBatchGroup, read: () => Promise<T>): Promise<T> {
    const state = this.groupState(group);
    try {
      const result = await read();
      if (this.now() >= state.rateLimitedUntil) state.rateLimitStrikes = 0;
      return result;
    } catch (error) {
      const failure = classifyPrDetectionFailure(error);
      if (failure.kind === "rate-limited") this.holdRateLimit(state, failure.retryAfterMs);
      throw error;
    }
  }

  private holdRateLimit(state: GroupState, retryAfterMs: number | null): void {
    state.rateLimitedUntil = Math.max(
      state.rateLimitedUntil,
      this.now() +
        rateLimitCooldown(retryAfterMs, ++state.rateLimitStrikes, DEFAULT_PR_MONITOR_POLICY),
    );
  }

  /**
   * The caller read this PR on its own: drop the group's reading and refuse
   * one from any batch that started earlier, so an older answer is never
   * served after a newer one.
   */
  forget(group: PrBatchGroup, url: string): void {
    if (!this.groups.get(group.key)?.members.has(url)) return;
    const key = readingKey(group.key, url);
    this.readings.delete(key);
    this.notBefore.set(key, ++this.sequence);
  }

  /** Credential rotation: drops every group named `scope` or `scope:…`, including running batches' results. */
  invalidate(scope: string): void {
    this.epoch += 1;
    for (const groupKey of Array.from(this.groups.keys())) {
      if (groupKey === scope || groupKey.startsWith(`${scope}:`)) this.dropGroup(groupKey);
    }
  }

  clear(): void {
    this.epoch += 1;
    this.groups.clear();
    this.readings.clear();
    this.fingerprints.clear();
    this.rollupFingerprints.clear();
    this.notBefore.clear();
  }

  /** Members a group's next query would carry (tests and diagnostics). */
  memberCount(groupKey: string): number {
    return this.groups.get(groupKey)?.members.size ?? 0;
  }

  private start(
    group: PrBatchGroup,
    state: GroupState,
    members: PrBatchMember[],
    requester: string,
    rollupUrls: ReadonlySet<string>,
  ): Promise<Map<string, PrBatchReading>> {
    const startedAt = this.now();
    const epoch = this.epoch;
    const sequence = ++this.sequence;
    const urls = members.map((member) => member.url);
    for (const url of urls) this.notBefore.set(readingKey(group.key, url), sequence);
    const promise = (async () => {
      let stdout: string;
      try {
        stdout = await this.run(group, prBatchQueryArgs(group.host, members, rollupUrls));
      } catch (error) {
        const failure = classifyPrDetectionFailure(error);
        if (failure.kind === "rate-limited") this.holdRateLimit(state, failure.retryAfterMs);
        if (failure.kind === "timeout")
          state.suspendedUntil = this.now() + PR_BATCH_FAILURE_BACKOFF_MS;
        // Retrying a refused or timed-out query per PR would spend more of the
        // budget it just ran out of; the monitor's cooldown handles it.
        if (failure.kind !== "failed") throw error;
        // `gh api` exits non-zero when any alias errs, but still prints the
        // aliases GitHub answered.
        const partial = record(error)?.stdout;
        stdout = typeof partial === "string" ? partial : "";
      }
      let readings: Map<string, PrBatchReading>;
      try {
        readings = parsePrBatchResponse(stdout, urls, startedAt, rollupUrls);
      } catch {
        state.suspendedUntil = this.now() + PR_BATCH_FAILURE_BACKOFF_MS;
        return new Map<string, PrBatchReading>();
      }
      if (epoch !== this.epoch || this.groups.get(group.key) !== state)
        return new Map<string, PrBatchReading>();
      if (this.now() >= state.rateLimitedUntil) state.rateLimitStrikes = 0;
      const changed: string[] = [];
      const now = this.now();
      for (const url of urls) {
        const key = readingKey(group.key, url);
        if (this.notBefore.get(key) !== sequence) {
          readings.delete(url);
          continue;
        }
        const reading = readings.get(url);
        if (!reading) {
          state.excluded.set(url, now + PR_BATCH_EXCLUDED_MS);
          continue;
        }

        this.readings.set(key, reading);
        // A lean reading says nothing about checks, so only a reading that
        // selected them can announce a check change.
        const fingerprint = pullRequestFingerprint(reading);
        const previous = this.fingerprints.get(key);
        this.fingerprints.set(key, fingerprint);
        let differs = previous !== undefined && previous !== fingerprint;
        if (reading.rollup !== null) {
          state.rollupReadAt.set(url, startedAt);
          const rollupPrint = rollupFingerprint(reading);
          const previousRollup = this.rollupFingerprints.get(key);
          this.rollupFingerprints.set(key, rollupPrint);
          differs ||= previousRollup !== undefined && previousRollup !== rollupPrint;
        }
        if (url !== requester && differs) {
          changed.push(url);
        }
        // A merged or closed PR is no longer polled by URL; stop carrying it.
        if (reading.pullRequest.state !== "OPEN" && url !== requester) {
          this.dropMember(group.key, state, url);
        }
      }
      if (changed.length > 0 && this.onChanged) {
        try {
          this.onChanged(changed);
        } catch {
          // A listener must never fail the reading it was told about.
        }
      }
      return readings;
    })();
    const flight: Flight = { urls: new Set(urls), rollupUrls: new Set(rollupUrls), promise };
    state.flights.add(flight);
    const settle = () => state.flights.delete(flight);
    promise.then(settle, settle);
    return promise;
  }

  private groupState(group: PrBatchGroup): GroupState {
    const groupKey = group.key;
    let state = this.groups.get(groupKey);
    if (state) {
      this.groups.delete(groupKey);
      this.groups.set(groupKey, state);
      return state;
    }
    // Each kind evicts only its own least recently used group.
    const container = group.containerId !== undefined;
    const sameKind = () =>
      Array.from(this.groups).filter(([, other]) => other.container === container);
    for (
      let kind = sameKind();
      kind.length >= (container ? MAX_CONTAINER_GROUPS : MAX_GROUPS);
      kind = sameKind()
    ) {
      this.dropGroup(kind[0]![0]);
    }
    state = {
      members: new Map(),
      excluded: new Map(),
      rollupAskedAt: new Map(),
      rollupReadAt: new Map(),
      suspendedUntil: 0,
      rateLimitedUntil: 0,
      rateLimitStrikes: 0,
      flights: new Set(),
      container,
    };
    this.groups.set(groupKey, state);
    return state;
  }

  /** Groups held, by kind (tests and diagnostics). */
  groupCount(kind: "host" | "container"): number {
    let count = 0;
    for (const state of this.groups.values()) {
      if (state.container === (kind === "container")) count++;
    }
    return count;
  }

  private boundMembers(groupKey: string, state: GroupState, now: number): void {
    for (const [url, askedAt] of Array.from(state.members)) {
      if (now - askedAt > PR_BATCH_MEMBER_TTL_MS || state.members.size > MAX_MEMBERS_PER_GROUP) {
        this.dropMember(groupKey, state, url);
      }
    }
    for (const [url, until] of Array.from(state.excluded)) {
      if (until <= now) state.excluded.delete(url);
    }
    // A member that stopped asking for rollups stops carrying contexts.
    for (const [url, askedAt] of Array.from(state.rollupAskedAt)) {
      if (now - askedAt > PR_BATCH_MEMBER_TTL_MS) state.rollupAskedAt.delete(url);
    }
  }

  private dropMember(groupKey: string, state: GroupState, url: string): void {
    state.members.delete(url);
    state.rollupAskedAt.delete(url);
    state.rollupReadAt.delete(url);
    const key = readingKey(groupKey, url);
    this.readings.delete(key);
    this.fingerprints.delete(key);
    this.rollupFingerprints.delete(key);
    this.notBefore.delete(key);
  }

  private dropGroup(groupKey: string): void {
    const state = this.groups.get(groupKey);
    if (!state) return;
    for (const url of Array.from(state.members.keys())) this.dropMember(groupKey, state, url);
    this.groups.delete(groupKey);
  }
}

function readingKey(groupKey: string, url: string): string {
  return `${groupKey}\0${url}`;
}
