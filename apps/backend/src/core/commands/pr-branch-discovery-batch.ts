/**
 * One GraphQL query for the branch discovery of finished environments that
 * share a `gh` host and credential (network-bytes 2029, X-4).
 *
 * An environment whose pull request merged or closed keeps a slow branch
 * discovery, so a replacement pull request on the same branch, or the old one
 * reopened, is still found. Each used to cost its own `gh pr list --head`
 * process, TLS handshake and REST round trip, for as long as the environment
 * existed. Local environments all run the host's `gh` with the credential
 * selected in Settings, so the monitor gives their terminal discovery one
 * phase per host (`terminalDiscoveryScheduleGroup`) and this reader answers
 * them all from one aliased query: the first discovery that finds no recent
 * reading asks GitHub about the branches due in its reading window, and the others due in the
 * same tick are answered from that reading.
 *
 * Like `pr-monitor-batch.ts`, the reader is an optimisation only. A member
 * GitHub left out, an unparseable or failed batch, or anything it cannot name
 * returns null and the caller runs its own `gh pr list`. Rate-limit and
 * timeout failures are rethrown so the monitor's cooldown and backoff still
 * apply. An explicit refresh never comes here: the caller passes `fresh` reads
 * to `gh` directly.
 *
 * Bounds: groups, members per group and branches per query are capped; a
 * member that stops asking ages out. Readings are in memory only and never
 * logged.
 */
import { classifyPrDetectionFailure } from "../git/index.js";
import type { PrBatchGroup, PrBatchRunner } from "./pr-monitor-batch.js";

/** Branches per query, as for the open pull request batch. */
export const PR_BRANCH_BATCH_MAX_BRANCHES = 25;
/** Pull requests listed per branch: `gh pr list --limit 30`. */
export const PR_BRANCH_BATCH_LIST_LIMIT = 30;
/**
 * A discovery accepts a group reading this old. Terminal discovery runs every
 * five minutes or less often, and the members one tick makes due are admitted
 * two at a time, so the last of them may start a little after the first.
 */
export const PR_BRANCH_BATCH_READING_MAX_AGE_MS = 60_000;
/**
 * A member that has not asked for this long leaves its group's queries. Longer
 * than the longest terminal discovery interval, so a backed-off member stays.
 */
export const PR_BRANCH_BATCH_MEMBER_TTL_MS = 2 * 60 * 60_000;
/** After a failed batch the group takes the per-environment path for this long. */
export const PR_BRANCH_BATCH_FAILURE_BACKOFF_MS = 15 * 60_000;
/** A branch GitHub left out of a batch is read on its own for this long. */
export const PR_BRANCH_BATCH_EXCLUDED_MS = 60 * 60_000;
const MAX_GROUPS = 16;
const MAX_MEMBERS_PER_GROUP = 64;

/** The fields `gh pr list --json` gives branch discovery, project homes' included. */
const PULL_REQUEST_FIELDS = [
  "url",
  "title",
  "state",
  "headRefOid",
  "headRefName",
  "baseRefName",
  "isCrossRepository",
  "isDraft",
  "mergeable",
  "mergeStateStatus",
  "updatedAt",
] as const;

/** A branch of a repository whose pull requests are listed. */
export interface PrBranchMember {
  owner: string;
  repo: string;
  branch: string;
  /** Live deadline from the monitor, in the same monotonic clock as the reader. */
  dueAt?: () => number;
}

interface Flight {
  keys: Set<string>;
  promise: Promise<Map<string, unknown[]>>;
}

interface GroupState {
  /** member key → monotonic time it last asked; insertion order is recency. */
  members: Map<string, { member: PrBranchMember; askedAt: number }>;
  /** member key → monotonic time until which it is read on its own. */
  excluded: Map<string, number>;
  /** member key → latest listing and the start of the query that read it. */
  readings: Map<string, { pullRequests: unknown[]; startedAt: number }>;
  suspendedUntil: number;
  flights: Set<Flight>;
}

export interface PrBranchDiscoveryBatchReaderOptions {
  run: PrBatchRunner;
  now?: () => number;
}

function memberKey(member: PrBranchMember): string {
  return `${member.owner.toLowerCase()}/${member.repo.toLowerCase()}\0${member.branch}`;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * `gh api graphql` arguments for one aliased query listing each member's pull
 * requests by head branch, every state, newest first: what `gh pr list --head
 * <branch> --state all --limit 30` asks. Names travel as variables, never in
 * the text.
 */
export function prBranchBatchQueryArgs(host: string, members: readonly PrBranchMember[]): string[] {
  const variables = members
    .map((_, index) => `$o${index}: String!, $r${index}: String!, $h${index}: String!`)
    .join(", ");
  const aliases = members
    .map(
      (_, index) =>
        `b${index}: repository(owner: $o${index}, name: $r${index}) { pullRequests(headRefName: $h${index}, first: ${PR_BRANCH_BATCH_LIST_LIMIT}, states: [OPEN, CLOSED, MERGED], orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${PULL_REQUEST_FIELDS.join(" ")} } } }`,
    )
    .join(" ");
  const query = `query(${variables}) { ${aliases} }`.replace(/\s+/g, " ");
  const args = ["api", "graphql", "--hostname", host, "-f", `query=${query}`];
  members.forEach((member, index) => {
    args.push(
      "-f",
      `o${index}=${member.owner}`,
      "-f",
      `r${index}=${member.repo}`,
      "-f",
      `h${index}=${member.branch}`,
    );
  });
  return args;
}

/**
 * Listings by member key for the aliases GitHub answered, each in
 * `gh pr list --json` shape. An alias GitHub nulled or erred is left out, so
 * its caller lists that branch on its own. Throws when the output is not a
 * GraphQL response with data (an authentication or server failure).
 */
export function parsePrBranchBatchResponse(
  stdout: string,
  members: readonly PrBranchMember[],
): Map<string, unknown[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new Error("Failed to parse batched branch discovery output");
  }
  const response = record(parsed);
  const data = record(response?.data);
  if (!response || !data) throw new Error("GitHub returned no batched branch discovery data");
  const erred = new Set<string>();
  if (Array.isArray(response.errors)) {
    for (const error of response.errors) {
      const path = record(error)?.path;
      if (!Array.isArray(path) || typeof path[0] !== "string") {
        throw new Error("GitHub returned an unscoped batched branch discovery error");
      }
      erred.add(path[0]);
    }
  }
  const listings = new Map<string, unknown[]>();
  members.forEach((member, index) => {
    const alias = `b${index}`;
    if (erred.has(alias)) return;
    const nodes = record(record(data[alias])?.pullRequests)?.nodes;
    if (!Array.isArray(nodes)) return;
    const pullRequests: unknown[] = [];
    for (const node of nodes) {
      const pullRequest = record(node);
      if (!pullRequest) continue;
      const shaped: Record<string, unknown> = {};
      for (const field of PULL_REQUEST_FIELDS) {
        if (field in pullRequest) shaped[field] = pullRequest[field];
      }
      pullRequests.push(shaped);
    }
    listings.set(memberKey(member), pullRequests);
  });
  return listings;
}

/** Shares one GitHub query among the terminal branch discoveries of a host and credential. */
export class PrBranchDiscoveryBatchReader {
  private readonly run: PrBatchRunner;
  private readonly now: () => number;
  private readonly groups = new Map<string, GroupState>();
  /** Bumped by invalidation; a batch started under an older epoch stores nothing. */
  private epoch = 0;

  constructor(options: PrBranchDiscoveryBatchReaderOptions) {
    this.run = options.run;
    this.now = options.now ?? (() => performance.now());
  }

  /**
   * The branch's pull requests in `gh pr list --json` shape, or null when the
   * caller should list them on its own.
   */
  async read(group: PrBatchGroup, member: PrBranchMember): Promise<unknown[] | null> {
    if (group.containerId !== undefined) return null;
    if (!member.owner || !member.repo || !member.branch) return null;
    const now = this.now();
    const state = this.groupState(group.key);
    const key = memberKey(member);
    if ((state.excluded.get(key) ?? 0) > now) return null;
    state.excluded.delete(key);
    state.members.delete(key);
    state.members.set(key, { member, askedAt: now });
    this.boundMembers(state, now);
    const cached = state.readings.get(key);
    if (cached && now - cached.startedAt <= PR_BRANCH_BATCH_READING_MAX_AGE_MS) {
      return cached.pullRequests;
    }
    const inFlight = new Set<string>();
    for (const flight of state.flights) {
      if (flight.keys.has(key)) return (await flight.promise).get(key) ?? null;
      for (const branch of flight.keys) inFlight.add(branch);
    }
    if (state.suspendedUntil > now) return null;
    const members = [member];
    for (const [candidate, { member: other }] of Array.from(state.members).reverse()) {
      if (members.length >= PR_BRANCH_BATCH_MAX_BRANCHES) break;
      // A branch belongs to at most one live query. This also keeps an older
      // result from overwriting a newer reading or renewing a stale exclusion.
      if (
        candidate === key ||
        inFlight.has(candidate) ||
        (state.excluded.get(candidate) ?? 0) > now
      ) {
        continue;
      }
      const reading = state.readings.get(candidate);
      if (reading && now - reading.startedAt <= PR_BRANCH_BATCH_READING_MAX_AGE_MS) continue;
      if (other.dueAt && other.dueAt() > now + PR_BRANCH_BATCH_READING_MAX_AGE_MS) continue;
      members.push(other);
    }
    return (await this.start(group, state, members)).get(key) ?? null;
  }

  /** Credential rotation: drops every group named `scope` or `scope:…`, including running batches' results. */
  invalidate(scope: string): void {
    this.epoch += 1;
    for (const groupKey of Array.from(this.groups.keys())) {
      if (groupKey === scope || groupKey.startsWith(`${scope}:`)) this.groups.delete(groupKey);
    }
  }

  clear(): void {
    this.epoch += 1;
    this.groups.clear();
  }

  /** Members a group's next query would carry (tests and diagnostics). */
  memberCount(groupKey: string): number {
    return this.groups.get(groupKey)?.members.size ?? 0;
  }

  private start(
    group: PrBatchGroup,
    state: GroupState,
    members: PrBranchMember[],
  ): Promise<Map<string, unknown[]>> {
    const startedAt = this.now();
    const epoch = this.epoch;
    const keys = members.map(memberKey);
    const promise = (async () => {
      let stdout: string;
      try {
        stdout = await this.run(group, prBranchBatchQueryArgs(group.host, members));
      } catch (error) {
        const failure = classifyPrDetectionFailure(error);
        if (failure.kind === "timeout") {
          state.suspendedUntil = this.now() + PR_BRANCH_BATCH_FAILURE_BACKOFF_MS;
        }
        // A refused or timed-out query is the monitor's to back off from.
        if (failure.kind !== "failed") throw error;
        // `gh api` exits non-zero when any alias errs, but still prints the rest.
        const partial = record(error)?.stdout;
        stdout = typeof partial === "string" ? partial : "";
      }
      let listings: Map<string, unknown[]>;
      try {
        listings = parsePrBranchBatchResponse(stdout, members);
      } catch {
        state.suspendedUntil = this.now() + PR_BRANCH_BATCH_FAILURE_BACKOFF_MS;
        return new Map<string, unknown[]>();
      }
      if (epoch !== this.epoch || this.groups.get(group.key) !== state) {
        return new Map<string, unknown[]>();
      }
      const now = this.now();
      for (const key of keys) {
        if (!state.members.has(key)) continue;
        const pullRequests = listings.get(key);
        if (!pullRequests) {
          state.excluded.set(key, now + PR_BRANCH_BATCH_EXCLUDED_MS);
          state.readings.delete(key);
          continue;
        }
        state.readings.set(key, { pullRequests, startedAt });
      }
      return listings;
    })();
    const flight: Flight = { keys: new Set(keys), promise };
    state.flights.add(flight);
    const settle = () => state.flights.delete(flight);
    promise.then(settle, settle);
    return promise;
  }

  private groupState(groupKey: string): GroupState {
    let state = this.groups.get(groupKey);
    if (state) {
      this.groups.delete(groupKey);
      this.groups.set(groupKey, state);
      return state;
    }
    while (this.groups.size >= MAX_GROUPS) {
      const oldest = this.groups.keys().next().value;
      if (oldest === undefined) break;
      this.groups.delete(oldest);
    }
    state = {
      members: new Map(),
      excluded: new Map(),
      readings: new Map(),
      suspendedUntil: 0,
      flights: new Set(),
    };
    this.groups.set(groupKey, state);
    return state;
  }

  private boundMembers(state: GroupState, now: number): void {
    for (const [key, { askedAt }] of Array.from(state.members)) {
      if (
        now - askedAt > PR_BRANCH_BATCH_MEMBER_TTL_MS ||
        state.members.size > MAX_MEMBERS_PER_GROUP
      ) {
        state.members.delete(key);
        state.readings.delete(key);
        state.excluded.delete(key);
      }
    }
    for (const [key, until] of Array.from(state.excluded)) {
      if (until <= now) state.excluded.delete(key);
    }
  }
}
