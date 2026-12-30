import {
  copyFile,
  chmod,
  mkdir,
  mkdtemp,
  lstat,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  copyIntoContainer,
  isDockerCopyBusyError,
  isDockerCopyRefusedError,
} from "../containers/index.js";
import { runCommand } from "../shell.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { createProcessOwnerLock } from "@orkestrator/protocol/node/process-owner-lock";
import { agentTestGithubRangesDirectory } from "../agent-test-fixtures.js";
import { classifyCommandFailure } from "@orkestrator/protocol/node/command-failure-reason";

const log = createLogger("docker");

/**
 * GitHub's published web/api/git IPv4 ranges, fetched by the backend at most
 * once an hour and handed to restricted-mode containers as a read-only seed.
 *
 * Without it every restricted boot (and restart) calls
 * `https://api.github.com/meta` itself; that endpoint allows 60 unauthenticated
 * requests an hour per address, and the fail-closed firewall then refuses to
 * boot. The seed only ever names GitHub's own published ranges, validated as
 * CIDRs, so a stale copy can at worst block a new GitHub address — never widen
 * access beyond GitHub.
 */

/**
 * The seed lives alone in its own directory under the data directory, and
 * restricted runtimes and egress gateways bind that directory read-only at
 * {@link GITHUB_RANGES_SEED_DIRECTORY} (to-do 7549 task 2). A directory bind
 * shows the container whatever file the directory holds at each boot, so a
 * seed the backend replaces by rename reaches every later restart, and no
 * `docker cp` into a container that is not running is needed.
 */
export const GITHUB_RANGES_SEED_DIRNAME = "github-ranges-seed";
/** The seed's file name, the same on the host and in the container. */
export const GITHUB_RANGES_SEED_FILENAME = "github-ranges";
/** Where backends before the directory bind kept the seed; moved on first use. */
export const LEGACY_GITHUB_RANGES_FILE = "github-ranges.txt";
const REFRESH_AFTER_MS = 60 * 60_000;
/**
 * A seed younger than this is handed out at once while a refresh runs in the
 * background (efficiency report D-8): the firewall accepts a seed up to a day
 * old (`init-firewall.sh`, `ork_ranges_fresh_within ... 86400`), so a start
 * need not wait on GitHub for one that is merely over an hour old. The hour
 * short of a day leaves the container time to boot before the seed it was
 * given crosses the firewall's own limit.
 */
export const GITHUB_RANGES_SERVE_WHILE_REFRESHING_MS = 23 * 60 * 60_000;
const USABLE_FOR_MS = 7 * 24 * 60 * 60_000;
/** After a failed fetch, starts and creates serve the old seed this long without asking again. */
export const GITHUB_RANGES_RETRY_AFTER_FAILURE_MS = 5 * 60_000;
const MAX_RANGES = 4_096;
const CIDR = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;

export function githubRangesSeedDirectory(dataDir: string): string {
  return path.join(dataDir, GITHUB_RANGES_SEED_DIRNAME);
}

export function githubRangesSeedFile(dataDir: string): string {
  return path.join(githubRangesSeedDirectory(dataDir), GITHUB_RANGES_SEED_FILENAME);
}

export function validIpv4Cidr(value: string): boolean {
  const match = CIDR.exec(value);
  if (!match) return false;
  const octets = match.slice(1, 5).map(Number);
  return octets.every((octet) => octet <= 255) && Number(match[5]) <= 32;
}

/** Extracts the IPv4 web/api/git ranges from a `/meta` answer, or null. */
export function parseGithubMeta(text: string): string[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const metadata = value as Record<string, unknown>;
  const ranges: string[] = [];
  for (const key of ["web", "api", "git"]) {
    const list = metadata[key];
    if (!Array.isArray(list)) return null;
    for (const entry of list) {
      if (typeof entry === "string" && validIpv4Cidr(entry)) ranges.push(entry);
    }
  }
  const unique = [...new Set(ranges)].slice(0, MAX_RANGES);
  return unique.length > 0 ? unique : null;
}

/** A seed file's contents: a dated header line, then one range per line. */
export function formatGithubRangesSeed(ranges: readonly string[], fetchedAt: number): string {
  return `# github-ranges ${new Date(fetchedAt).toISOString()}\n${ranges.join("\n")}\n`;
}

type Fetcher = (
  url: string,
  init: { signal: AbortSignal; headers?: Record<string, string> },
) => Promise<Response>;

/**
 * Opt-in token for the backend's own `/meta` fetch, for the Container live
 * qualification workflow only: its unseeded C23 step proves the backend
 * fetches and writes the seed itself, and a hosted runner's shared address
 * has usually spent the anonymous allowance (#2544). The workflow
 * sets it to the job token on that one step. Nothing else sets it, so
 * production fetches anonymously (to-do 7549 task 2).
 */
export const GITHUB_RANGES_FETCH_TOKEN_ENV = "ORKESTRATOR_QUALIFICATION_GITHUB_META_TOKEN";

interface SeedOptions {
  now?: () => number;
  fetcher?: Fetcher;
  /** Overrides {@link GITHUB_RANGES_FETCH_TOKEN_ENV}; tests pass it. */
  token?: string;
  /** How long the fetch may take; 15 s unless a test shortens it. */
  timeoutMs?: number;
  /**
   * Where test profiles share one copy; {@link agentTestGithubRangesDirectory}
   * unless a test passes it. Undefined in every ordinary installation.
   */
  sharedDirectory?: string;
  /** How long to wait for another profile's fetch; a test shortens it. */
  sharedLockWaitMs?: number;
}

/** Why a fetch produced no seed: a class, never the answer's body. */
type FetchOutcome =
  | "http-4xx"
  | "http-5xx"
  | "http-other"
  | "rate-limited"
  | "timeout"
  | "network-error"
  | "malformed"
  | "write-failed";

class FetchFailure extends Error {
  constructor(
    readonly outcome: FetchOutcome,
    readonly status?: number,
    /** When GitHub said a spent allowance resets, if it did. */
    readonly resetsAt?: number,
  ) {
    super(outcome);
  }
}

/** The fetch's result: the seed to use, and why GitHub was asked in vain. */
interface RefreshResult {
  seed: string | null;
  /** Set only when this call asked GitHub and got no new seed. */
  failure?: FetchFailure;
}

function httpOutcome(response: Response): FetchOutcome {
  // GitHub answers a spent allowance with 403 or 429 and no remaining requests.
  if (
    (response.status === 403 || response.status === 429) &&
    response.headers.get("x-ratelimit-remaining") === "0"
  ) {
    return "rate-limited";
  }
  if (response.status >= 400 && response.status < 500) return "http-4xx";
  if (response.status >= 500 && response.status < 600) return "http-5xx";
  return "http-other";
}

/** `x-ratelimit-reset` as a time, when it lies in the next day (as `init-firewall.sh` reads it). */
function rateLimitReset(response: Response, now: number): number | undefined {
  const text = response.headers.get("x-ratelimit-reset") ?? "";
  if (!/^[1-9][0-9]{8,10}$/.test(text)) return undefined;
  const at = Number(text) * 1000;
  return at > now && at <= now + 24 * 60 * 60_000 ? at : undefined;
}

/**
 * Creates the seed directory (world-readable: the container's root reads it,
 * which a rootless daemon maps to the backend's user and a rootful one to
 * host root) and moves a seed an older backend kept at the data directory's
 * top level into it. Returns the directory, or null when it cannot be made,
 * in which case containers are created without the bind and fetch the ranges
 * themselves.
 */
export async function ensureGithubRangesSeedDirectory(dataDir: string): Promise<string | null> {
  const directory = githubRangesSeedDirectory(dataDir);
  try {
    await mkdir(directory, { recursive: true, mode: 0o755 });
    await chmod(directory, 0o755);
  } catch {
    return null;
  }
  const file = githubRangesSeedFile(dataDir);
  const present = await stat(file).then(
    () => true,
    () => false,
  );
  if (!present) {
    // The dated header carries the legacy seed’s original fetch time.
    await rename(path.join(dataDir, LEGACY_GITHUB_RANGES_FILE), file).catch(() => undefined);
  }
  return directory;
}

// One fetch per seed file at a time, and none for a while after one failed:
// several creates and starts at once share one request to GitHub's
// anonymous, per-address allowance instead of each spending one.
const inFlight = new Map<string, Promise<string | null>>();
const lastFailedFetch = new Map<string, number>();

/**
 * The validator and ranges of the last `/meta` answer written to each seed
 * file, so the hourly refresh can ask `If-None-Match` and keep the ranges on
 * a `304` (network-bytes 1009): GitHub's ranges rarely change, and a `304`
 * does not spend the anonymous allowance. In memory only, one entry per data
 * directory (bounded below); a restart's first refresh is unconditional.
 */
const validators = new Map<string, { etag: string; contents: string; ranges: readonly string[] }>();
const MAX_VALIDATORS = 16;
const MAX_ETAG_LENGTH = 512;

function rememberValidator(
  file: string,
  etag: string | null,
  contents: string,
  ranges: readonly string[],
): void {
  validators.delete(file);
  if (!etag || etag.length > MAX_ETAG_LENGTH) return;
  validators.set(file, { etag, contents, ranges });
  for (const oldest of validators.keys()) {
    if (validators.size <= MAX_VALIDATORS) break;
    validators.delete(oldest);
  }
}

/**
 * Returns the seed file's path when a usable seed exists, or null. A seed
 * under an hour old is served as it is; one under
 * {@link GITHUB_RANGES_SERVE_WHILE_REFRESHING_MS} is served at once while a
 * refresh runs in the background; an older or missing one waits for the
 * refresh. Never throws: without a seed the container falls back to fetching
 * the ranges itself.
 */
export async function githubRangesSeed(
  dataDir: string,
  options: SeedOptions = {},
): Promise<string | null> {
  const file = githubRangesSeedFile(dataDir);
  const pending = inFlight.get(file);
  if (pending) {
    // A refresh is already running; a seed young enough to serve does not
    // wait for it.
    const age = await seedAge(file, options.now ?? Date.now);
    return age < GITHUB_RANGES_SERVE_WHILE_REFRESHING_MS ? file : pending;
  }
  const now = options.now ?? Date.now;
  if (!(await ensureGithubRangesSeedDirectory(dataDir))) return null;
  const age = await seedAge(file, now);
  if (age < REFRESH_AFTER_MS) return file;
  const work = refreshOnce(dataDir, file, options);
  if (age < GITHUB_RANGES_SERVE_WHILE_REFRESHING_MS) {
    // Never rejects (failures are logged and answered with the fallback);
    // the handler only keeps an unforeseen one from being unhandled.
    work.catch(() => undefined);
    return file;
  }
  return work;
}

/**
 * The refresh in flight for `dataDir`'s seed, if any. A start that was served
 * a seed at once leaves its refresh running; tests await it here.
 */
export function pendingGithubRangesSeedRefresh(
  dataDir: string,
): Promise<string | null> | undefined {
  return inFlight.get(githubRangesSeedFile(dataDir));
}

async function readBoundedSeed(file: string): Promise<string> {
  const info = await lstat(file).catch(() => undefined);
  if (!info?.isFile() || info.size > MAX_RANGES * 19 + 64) return "";
  return readFile(file, "utf8").catch(() => "");
}

async function seedAge(file: string, now: () => number): Promise<number> {
  const seed = parseSeed(await readBoundedSeed(file));
  const age = now() - Date.parse(seed?.fetchedAt ?? "");
  return seed?.ranges.length && age >= 0 ? age : Number.POSITIVE_INFINITY;
}

function refreshOnce(dataDir: string, file: string, options: SeedOptions): Promise<string | null> {
  const pending = inFlight.get(file);
  if (pending) return pending;
  const work = refreshStaleGithubRangesSeed(dataDir, file, options).finally(() => {
    inFlight.delete(file);
  });
  inFlight.set(file, work);
  return work;
}

/**
 * Refreshes the seed unless another request already did. A caller reads the
 * seed's age before it gets here, so a refresh that finished in between leaves
 * it with a stale answer; acting on that spent a second fetch.
 */
async function refreshStaleGithubRangesSeed(
  dataDir: string,
  file: string,
  options: SeedOptions,
): Promise<string | null> {
  const age = await seedAge(file, options.now ?? Date.now);
  if (age < REFRESH_AFTER_MS) return file;
  const shared = options.sharedDirectory ?? agentTestGithubRangesDirectory(dataDir);
  return shared
    ? refreshThroughSharedCopy(shared, dataDir, file, age, options)
    : (await refreshGithubRangesSeed(dataDir, file, age, options)).seed;
}

// ---------------------------------------------------------------------------
// The copy test profiles share
// ---------------------------------------------------------------------------

/**
 * Says until when nobody should ask GitHub for the ranges, and why. Test
 * profiles share one beside their copy, and a profile's backend puts the same
 * file in its seed directory, where `init-firewall.sh` reads it
 * (`ORK_GITHUB_HOLD`): a gateway asks GitHub itself unless it is told not to.
 * An installation never writes one.
 */
export const GITHUB_RANGES_HOLD_FILENAME = "github-ranges-hold";
/** Longer than one fetch may take, so a waiter finds what the holder fetched. */
const SHARED_LOCK_WAIT_MS = 20_000;

interface SharedCopy {
  contents: string;
  age: number;
}

interface FetchHold {
  until: number;
  /** One of the causes `init-firewall.sh` names; the firewall logs it as its own. */
  cause: string;
}

const HOLD = /^# github-ranges-hold (\S+)\n([A-Za-z0-9 ,.:-]{1,120})\n$/;

function formatHold(hold: FetchHold): string {
  return `# github-ranges-hold ${new Date(hold.until).toISOString()}\n${hold.cause}\n`;
}

/**
 * How long a failed fetch keeps every test profile from asking again: until a
 * spent allowance resets, an hour at most, and five minutes for anything else,
 * which may pass at once. Null when GitHub answered and only this profile's
 * own disk refused the seed: another profile's fetch would succeed.
 */
function holdAfter(failure: FetchFailure, now: number): FetchHold | null {
  const { outcome, status, resetsAt } = failure;
  if (outcome === "write-failed") return null;
  if (outcome === "rate-limited") {
    const resets = resetsAt
      ? `, resets ${new Date(resetsAt).toISOString().replace(/\.\d+Z$/, "Z")}`
      : "";
    return {
      until: Math.min(now + REFRESH_AFTER_MS, resetsAt ?? Number.POSITIVE_INFINITY),
      cause: `hourly limit used up${resets}`,
    };
  }
  return {
    until: now + GITHUB_RANGES_RETRY_AFTER_FAILURE_MS,
    cause:
      status !== undefined
        ? `GitHub answered HTTP ${status}`
        : outcome === "malformed"
          ? "the answer was not a list of address ranges"
          : "GitHub did not answer",
  };
}

/** GitHub refused this machine's address, so a container's own call would be refused too. */
function refusedByGithub(hold: FetchHold): boolean {
  return /^(?:hourly limit used up|GitHub answered HTTP 4)/.test(hold.cause);
}

/**
 * The shared copy, or null unless it is exactly what a backend writes: a
 * regular file within the size bound, dated in the past week, and nothing but
 * ranges. A damaged one is refused whole rather than read in part.
 */
async function readSharedCopy(directory: string, now: () => number): Promise<SharedCopy | null> {
  const contents = await readBoundedSeed(path.join(directory, GITHUB_RANGES_SEED_FILENAME));
  const seed = parseSeed(contents);
  const fetchedAt = Date.parse(seed?.fetchedAt ?? "");
  const age = now() - fetchedAt;
  if (!seed?.ranges.length || !(age >= 0 && age < USABLE_FOR_MS)) return null;
  return contents === formatGithubRangesSeed(seed.ranges, fetchedAt) ? { contents, age } : null;
}

/** Writes beside the target and renames, so no reader sees a partial file. */
async function writeSharedFile(directory: string, name: string, contents: string): Promise<void> {
  const temporary = path.join(directory, `.${name}.${process.pid}.tmp`);
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, path.join(directory, name));
}

/** The hold the profiles share, or null when there is none, it has passed or it is damaged. */
async function readSharedHold(directory: string, now: () => number): Promise<FetchHold | null> {
  const match = HOLD.exec(await readBoundedSeed(path.join(directory, GITHUB_RANGES_HOLD_FILENAME)));
  if (!match) return null;
  const until = Date.parse(match[1]!);
  const left = until - now();
  return left > 0 && left <= REFRESH_AFTER_MS ? { until, cause: match[2]! } : null;
}

/** Puts the hold where this profile's containers read it, or removes an earlier one. */
async function tellContainers(dataDir: string, hold: FetchHold | null): Promise<void> {
  const file = path.join(githubRangesSeedDirectory(dataDir), GITHUB_RANGES_HOLD_FILENAME);
  // Best effort: a container that is told nothing asks GitHub itself.
  await (hold ? writeSeedFile(dataDir, file, formatHold(hold)) : rm(file, { force: true })).catch(
    () => undefined,
  );
}

/**
 * Takes the lock. `busy` means another live profile kept it for the whole
 * wait, so it may still be asking GitHub; `unavailable` that the directory
 * cannot hold a lock at all.
 */
async function lockSharedCopy(
  directory: string,
  waitMs: number,
): Promise<(() => void) | "busy" | "unavailable"> {
  const deadline = Date.now() + waitMs;
  try {
    const acquire = createProcessOwnerLock(directory, GITHUB_RANGES_SEED_FILENAME);
    while (true) {
      const release = acquire();
      if (release) return release;
      if (Date.now() >= deadline) return "busy";
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch {
    return "unavailable";
  }
}

/**
 * Refreshes a test profile's seed through the copy this machine's profiles
 * share, so that a spent hourly limit is met once rather than by every fresh
 * profile a suite starts. A copy under an hour old is used without asking.
 * Otherwise one profile asks while the others wait, and its answer becomes the
 * copy. When it gets none, a hold ({@link holdAfter}) keeps every profile from
 * asking for a while, whether or not there is an older copy to use meanwhile;
 * an older copy keeps its original date, so the firewall still judges its age.
 *
 * The profile's containers are told of the hold too, since a firewall given no
 * seed, or one over a day old, asks GitHub first. Without any usable copy they
 * are told only when GitHub refused: they would be refused as well, whereas a
 * fetch that merely got no answer may work from there, and is still tried.
 */
async function refreshThroughSharedCopy(
  directory: string,
  dataDir: string,
  file: string,
  age: number,
  options: SeedOptions,
): Promise<string | null> {
  const now = options.now ?? Date.now;
  const lock = await lockSharedCopy(directory, options.sharedLockWaitMs ?? SHARED_LOCK_WAIT_MS);
  try {
    const shared = await readSharedCopy(directory, now);
    /** The newer of the shared copy and this profile's own seed, without asking GitHub. */
    const serve = async (hold: FetchHold | null): Promise<string | null> => {
      let seed = age < USABLE_FOR_MS ? file : null;
      if (shared && shared.age < age) {
        await writeSeedFile(dataDir, file, shared.contents);
        log.info("github-ranges.shared-copy-used", { ageMs: shared.age });
        seed = file;
      }
      await tellContainers(dataDir, hold && (seed || refusedByGithub(hold)) ? hold : null);
      return seed;
    };
    if (shared && shared.age < REFRESH_AFTER_MS) return await serve(null);
    const held = await readSharedHold(directory, now);
    if (held) return await serve(held);
    if (lock === "busy") {
      // The holder's own fetch is still out; a second one is what the lock prevents.
      return await serve({
        until: now() + GITHUB_RANGES_RETRY_AFTER_FAILURE_MS,
        cause: "another test profile is still asking",
      });
    }
    const { seed, failure } = await refreshGithubRangesSeed(dataDir, file, age, options);
    if ((await seedAge(file, now)) < REFRESH_AFTER_MS) {
      const contents = await readBoundedSeed(file);
      await writeSharedFile(directory, GITHUB_RANGES_SEED_FILENAME, contents).catch(
        () => undefined,
      );
      await tellContainers(dataDir, null);
      return seed;
    }
    const hold = failure ? holdAfter(failure, now()) : null;
    if (hold) {
      await writeSharedFile(directory, GITHUB_RANGES_HOLD_FILENAME, formatHold(hold)).catch(
        () => undefined,
      );
    }
    return await serve(hold);
  } catch {
    // The profile's own data directory refused the write.
    return age < USABLE_FOR_MS ? file : null;
  } finally {
    if (typeof lock === "function") lock();
  }
}

/**
 * Replaces a file in the seed directory. Written beside the bound directory, not in it, so a
 * container never sees a partial file; the rename into it is atomic on one
 * filesystem. `unless` is asked once the new file is ready to move in.
 */
async function writeSeedFile(
  dataDir: string,
  file: string,
  contents: string,
  unless?: () => Promise<boolean>,
): Promise<boolean> {
  const temporary = path.join(dataDir, `.${GITHUB_RANGES_SEED_FILENAME}.${process.pid}.tmp`);
  await writeFile(temporary, contents, { mode: 0o644 });
  await chmod(temporary, 0o644);
  if (await unless?.()) {
    await rm(temporary, { force: true });
    return false;
  }
  await rename(temporary, file);
  return true;
}

async function refreshGithubRangesSeed(
  dataDir: string,
  file: string,
  age: number,
  options: SeedOptions,
): Promise<RefreshResult> {
  const now = options.now ?? Date.now;
  // Keep serving the previous seed while it is still reasonably fresh.
  const fallback = age < USABLE_FOR_MS ? file : null;
  const failedAt = lastFailedFetch.get(file);
  if (failedAt !== undefined) {
    const since = now() - failedAt;
    if (since >= 0 && since < GITHUB_RANGES_RETRY_AFTER_FAILURE_MS) {
      return { seed: fallback };
    }
  }
  const token = (options.token ?? process.env[GITHUB_RANGES_FETCH_TOKEN_ENV] ?? "").trim();
  // Conditional only while the seed on disk is the one the validator names.
  const remembered = Number.isFinite(age) ? validators.get(file) : undefined;
  const validator =
    remembered && (await readBoundedSeed(file)) === remembered.contents ? remembered : undefined;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
    let ranges: readonly string[] | null;
    let etag: string | null = null;
    let unchanged = false;
    try {
      const headers: Record<string, string> = {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(validator ? { "if-none-match": validator.etag } : {}),
      };
      const response = await (options.fetcher ?? fetch)("https://api.github.com/meta", {
        signal: controller.signal,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      }).catch(() => {
        throw new FetchFailure(controller.signal.aborted ? "timeout" : "network-error");
      });
      if (response.status === 304 && validator) {
        // Unchanged: the ranges already written are current as of now.
        await response.body?.cancel().catch(() => undefined);
        unchanged = true;
        ranges = validator.ranges;
        etag = validator.etag;
      } else {
        if (!response.ok) {
          throw new FetchFailure(
            httpOutcome(response),
            response.status,
            rateLimitReset(response, now()),
          );
        }
        etag = response.headers.get("etag");
        const text = await response.text().catch(() => {
          throw new FetchFailure(controller.signal.aborted ? "timeout" : "network-error");
        });
        ranges = parseGithubMeta(text.slice(0, 1024 * 1024));
      }
    } finally {
      clearTimeout(timer);
    }
    if (!ranges) throw new FetchFailure("malformed");
    const contents = formatGithubRangesSeed(ranges, now());
    try {
      const written = await writeSeedFile(
        dataDir,
        file,
        contents,
        async () => unchanged && (await readBoundedSeed(file)) !== validator?.contents,
      );
      if (!written) {
        validators.delete(file);
        return { seed: (await seedAge(file, now)) < USABLE_FOR_MS ? file : null };
      }
    } catch {
      throw new FetchFailure("write-failed");
    }
    rememberValidator(file, etag, contents, ranges);
    lastFailedFetch.delete(file);
    return { seed: file };
  } catch (error) {
    lastFailedFetch.set(file, now());
    // One line per fetch that produced no seed, so a CI log says why. The
    // class and status only: the body can be anything and the token is secret.
    const failure = error instanceof FetchFailure ? error : new FetchFailure("network-error");
    log.warn("github-ranges.fetch-failed", {
      outcome: failure.outcome,
      ...(failure.status !== undefined ? { status: failure.status } : {}),
      authenticated: token.length > 0,
      servingPrevious: fallback !== null,
    });
    return { seed: fallback, failure };
  }
}

/**
 * Docker arguments binding the seed directory read-only where the firewall
 * reads it. `--mount` fails on a missing source rather than creating one.
 */
export function githubRangesSeedMountArguments(directory: string): string[] {
  return ["--mount", `type=bind,src=${directory},dst=${GITHUB_RANGES_SEED_DIRECTORY},readonly`];
}

/**
 * Prepares a new restricted runtime's or gateway's seed: refreshes it (at
 * most hourly) and returns the directory to bind, or null when the directory
 * cannot be made. The directory is bound even when no seed could be fetched,
 * so a later start that refreshes it reaches the container.
 */
export async function prepareGithubRangesSeedBind(
  dataDir: string,
  options: SeedOptions = {},
): Promise<string | null> {
  await githubRangesSeed(dataDir, options);
  return ensureGithubRangesSeedDirectory(dataDir);
}

/** The directory the firewall reads the seed from (`docker/firewall-domains.sh`). */
export const GITHUB_RANGES_SEED_DIRECTORY = "/etc/orkestrator-seed";

/**
 * Copies the seed into a container that does not bind the seed directory:
 * one created before the bind (to-do 7549 task 2), until it is rebuilt.
 * Best effort: a container without a seed fetches the ranges itself. The
 * copy goes through the daemon's archive path, which a rootless daemon may
 * refuse (a read-only bind on a `nosuid`/`nodev` filesystem, or a busy
 * snapshot of a container that is not running); new containers avoid it.
 */
export async function copyGithubRangesSeed(
  containerId: string,
  seedFile: string,
  run: typeof runCommand = runCommand,
  sleep?: (ms: number) => Promise<void>,
): Promise<boolean> {
  const staging = await mkdtemp(path.join(os.tmpdir(), "orkestrator-github-seed-"));
  try {
    await chmod(staging, 0o755);
    const staged = path.join(staging, "github-ranges");
    await copyFile(seedFile, staged);
    await chmod(staged, 0o644);
    await copyIntoContainer(
      containerId,
      ["cp", `${staging}${path.sep}.`, `${containerId}:${GITHUB_RANGES_SEED_DIRECTORY}`],
      { timeoutMs: 30_000 },
      "the GitHub ranges seed",
      { run, sleep },
    );
    return true;
  } catch (error) {
    // A refused copy (a read-only bind on a nosuid/nodev filesystem under
    // rootless Docker) or one the daemon kept refusing as busy is named, not
    // left unclassified: every boot of such a container then fetches GitHub's
    // ranges itself.
    const refusal = isDockerCopyRefusedError(error)
      ? "read-only-bind-remount"
      : isDockerCopyBusyError(error)
        ? "snapshot-busy"
        : null;
    log.warn("github-ranges.seed-not-copied", {
      containerId: containerId.slice(0, 12),
      ...classifyCommandFailure(error, { tools: ["docker"] }),
      ...(refusal ? { refusal } : {}),
      error: formatLogError(error),
    });
    return false;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Reads a seed back (for tests and diagnostics): its time and ranges. */
export async function readGithubRangesSeed(
  file: string,
): Promise<{ fetchedAt: string; ranges: string[] } | null> {
  return parseSeed(await readBoundedSeed(file));
}

function parseSeed(text: string): { fetchedAt: string; ranges: string[] } | null {
  const [header = "", ...lines] = text.trim().split("\n");
  const match = /^# github-ranges (\S+)$/.exec(header);
  if (!match) return null;
  return { fetchedAt: match[1]!, ranges: lines.filter(validIpv4Cidr) };
}
