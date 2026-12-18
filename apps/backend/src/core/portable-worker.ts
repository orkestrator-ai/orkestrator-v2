// The supervisor, rather than any installed release, owns these files. An
// upgrade keeps them. A new container lifetime starts with empty private tmpfs.
import { createHash, randomBytes } from "node:crypto";
import { linkSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import type { NodeRoute } from "@orkestrator/protocol/command-nodes";

export const PORTABLE_RUNTIME = "/dev/shm/ork-worker";
/** Git settings a managed worker login adds. The worker writes them to
 * `worker-github/gitconfig` only while it holds a login a command node
 * transferred, and empties the file on removal, so an untrusted worker keeps
 * its own SSH remotes and credential helpers. */
export const WORKER_GITHUB_GIT_CONFIG = [
  '[credential "https://github.com"]',
  "\thelper =",
  "\thelper = !gh auth git-credential",
  '[url "https://github.com/"]',
  "\tinsteadOf = git@github.com:",
  "\tinsteadOf = ssh://git@github.com/",
  "",
].join("\n");

/** Local agents and terminals inherit only paths. Git includes the managed
 * file on every call (a missing or empty one adds nothing), so each new
 * git/gh call reads the current login, including after revocation. Entries
 * the environment already carries in `GIT_CONFIG_COUNT` are kept. */
export function workerGitHubEnvironment(
  dataDir: string,
  inherited: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const parsed = Number(inherited.GIT_CONFIG_COUNT ?? 0);
  const count = Number.isSafeInteger(parsed) && parsed >= 0 && parsed < 1000 ? parsed : 0;
  return {
    GH_CONFIG_DIR: path.join(dataDir, "worker-github"),
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: "include.path",
    [`GIT_CONFIG_VALUE_${count}`]: path.join(dataDir, "worker-github", "gitconfig"),
  };
}

export const WORKER_GITHUB_PATH = "/__orkestrator/portable-github";

/** github.com issues prefixed tokens and legacy hexadecimal PATs. Reject
 * provider keys and arbitrary text before either serialization or storage. */
export function githubCredential(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 1024 &&
    /^(?:(?:gh[pous]_|github_pat_)[a-zA-Z0-9_]+|[0-9a-f]{40})$/.test(value)
  );
}

export const PAIR_PATH = "/__orkestrator/portable-pair";
const PAIR = /^orkpair_[\w-]{43}$/;
const SESSION = /^orkworker_[\w-]{43}$/;

export function portableWorker(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ORKESTRATOR_PORTABLE_WORKER === "1";
}

export function workerSession(token: unknown): token is string {
  return typeof token === "string" && SESSION.test(token);
}

/**
 * Redeem the pending pairing code once. `worker-pair` publishes a new code by
 * renaming its file over `pair` from another process at any moment, so this
 * never deletes by pathname: it first checks the code against the pending
 * file (a wrong or expired code leaves it untouched), then claims that file by
 * an atomic rename and redeems only if the claimed generation is still the one
 * checked. A newer code that replaced it is put back for its own redemption.
 */
export function consumePairCode(
  code: string | null,
  directory = PORTABLE_RUNTIME,
  hooks: { afterCheck?: () => void } = {},
): boolean {
  if (!code || !PAIR.test(code)) return false;
  const digest = createHash("sha256").update(code).digest("hex");
  const file = path.join(directory, "pair");
  const matches = (candidate: string): boolean => {
    const pending = JSON.parse(readFileSync(candidate, "utf8"));
    const now = Date.now();
    return (
      Number.isSafeInteger(pending.expires) &&
      pending.expires > now &&
      pending.expires <= now + 120_000 &&
      pending.digest === digest
    );
  };
  try {
    if (!matches(file)) return false;
    hooks.afterCheck?.();
    // Synchronous from here on: no other redemption in this process can run
    // between the claim and its removal.
    const claim = path.join(directory, `pair.claim-${randomBytes(12).toString("hex")}`);
    renameSync(file, claim);
    try {
      if (matches(claim)) return true;
      // A newer code arrived between the check and the claim. Restore it,
      // unless an even newer one is already pending (link never overwrites).
      try {
        linkSync(claim, file);
      } catch {
        // Superseded: the pending file is newer still.
      }
      return false;
    } finally {
      rmSync(claim, { force: true });
    }
  } catch {
    return false;
  }
}

// The pairing secret must never become a saved route credential, even
// after a failed request. Pin the result to the portable credential format
// here on the trusted side. A hostile leaf cannot opt out of restrictions.
export async function exchangePairCode(
  code: string,
  routes: NodeRoute[],
  fetchImpl = fetch,
): Promise<string> {
  if (!PAIR.test(code)) throw new Error("Issue a fresh pairing code using worker-pair.");
  const url = workerOrigin(routes);
  return redeem(url, code, fetchImpl);
}

export function workerOrigin(routes: NodeRoute[]): URL {
  const route = routes[0];
  if (routes.length !== 1 || route?.kind !== "https" || !route.enabled)
    throw new Error("Pair a portable worker using one enabled Tailscale HTTPS address.");
  const url = new URL(route.origin);
  if (
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".ts.net") ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Pair a portable worker using its Tailscale HTTPS address.");
  return url;
}

async function redeem(url: URL, code: string, fetchImpl: typeof fetch): Promise<string> {
  try {
    const response = await fetchImpl(new URL(PAIR_PATH, url), {
      method: "POST",
      headers: { authorization: "Bearer " + code },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    // No response body or untrusted JSON to buffer, log or include in errors.
    const token = response.headers.get("x-orkestrator-worker");
    if (response.status === 204 && workerSession(token)) return token;
    await response.body?.cancel();
  } catch {
    // Even a transport error may have consumed the code.
  }
  throw new Error(
    "Worker pairing failed. Check the address and issue a fresh code with worker-pair.",
  );
}

export function isPairCode(token: string | null | undefined): boolean {
  return typeof token === "string" && token.startsWith("orkpair_");
}

/**
 * An imported or handed-over machine: a pairing code is redeemed only by an
 * interactive add or edit (where the Tailscale origin rule applies), so it is
 * never stored or forwarded as a route credential, and a worker session
 * travels only with the one Tailscale HTTPS address it was paired on.
 */
export function assertAdoptableEntry(entry: {
  token: string | null;
  routes: readonly NodeRoute[];
}): void {
  if (isPairCode(entry.token))
    throw new Error("A pairing code cannot be imported or handed over. Pair the worker directly.");
  if (workerSession(entry.token)) workerOrigin([...entry.routes]);
}

/** Where a route sends its bearer, independent of its id and enabled flag. */
function routeDestination(route: NodeRoute): string {
  return route.kind === "https"
    ? `https ${route.origin}`
    : `ssh ${route.destination} ${route.sshPort ?? ""} ${route.remoteGatewayPort}`;
}

/**
 * Whether a bearer handed over for `incoming` may be attached to an already
 * saved, credentialless record of the same node: only when every address that
 * record would send it to is one the bearer arrived with. A stale or unrelated
 * saved address never receives a transferred credential.
 */
export function bearerFitsSavedRoutes(
  saved: readonly NodeRoute[],
  incoming: readonly NodeRoute[],
): boolean {
  if (saved.length === 0) return false;
  const allowed = new Set(incoming.map(routeDestination));
  return saved.every((route) => allowed.has(routeDestination(route)));
}

export function assertHandoverTarget(token: string | undefined): void {
  if (workerSession(token)) throw new Error("A portable worker cannot become a command node.");
}

/**
 * A portable worker's data volume or startup state breaks its isolation
 * rules. Startup treats it as fatal: the backend never reaches readiness.
 */
export class PortableWorkerPolicyError extends Error {
  override readonly name = "PortableWorkerPolicyError";
}

/**
 * Fail closed when a worker's volume holds anything that would make it reach
 * out to other machines: registered nodes, a pending handover, or a forgotten
 * machine whose detach is still pending (its tombstone keeps the credential).
 */
export function assertPortableRegistry(registry: {
  nodes: readonly unknown[];
  tombstones?: readonly unknown[];
  pendingHandover?: unknown;
}): void {
  if (registry.nodes.length || registry.tombstones?.length || registry.pendingHandover)
    throw new PortableWorkerPolicyError(
      "Portable workers require a dedicated data volume without a command registry.",
    );
}

/**
 * Commands that would hand a portable worker a long-lived secret or another
 * machine's credential. A new command whose arguments carry a key, token or
 * password must be named here or in the test's reviewed exemptions
 * (`portable-worker.test.ts`, "every secret-bearing command is classified").
 */
export const PORTABLE_REFUSED_COMMANDS: ReadonlySet<string> = new Set([
  "accept_command_handover",
  "set_command_node_enabled",
  "add_node",
  "update_node",
  "set_worker_github_access",
  // GitHub access comes only from a command node that trusts this host.
  "start_github_cli_login",
  "set_cursor_api_key",
  "set_opencode_provider_api_key",
  "set_opencode_zen_api_key",
  "set_anthropic_api_key",
  "set_github_token",
  "connect_linear",
  "create_credential_connection",
  "replace_credential_connection_value",
]);

// Run before serialization on the controller, in its relay, and again on the
// worker for every caller (a direct workspace grant never passes the
// controller). The ordinary approval card already carries the human's
// decision, request revision, expiry and use limit. Never turn that into a
// saved credential or an account transfer.
export function assertPortableDispatch(command: string, args: Record<string, unknown>): void {
  if (PORTABLE_REFUSED_COMMANDS.has(command))
    throw new Error(
      "Portable workers cannot receive administrative credentials or saved connections.",
    );
  if (command !== "approve_credential_request") return;
  const source = args.source as Record<string, unknown> | null;
  if (source?.kind !== "value" || source.saveAs != null || typeof source.value !== "string")
    throw new Error("Approve a temporary development credential without saving it on this worker.");
  // Reject recognisable provider and private-key material, even when
  // pasted in the wrong card. Opaque credentials cannot be classified.
  if (
    /^\s*(?:sk-|xai-|tskey-|orkworker_|orkpair_|lin_api_|-----BEGIN .*PRIVATE KEY|[[{])/i.test(
      source.value,
    )
  )
    throw new Error(
      "Do not transfer provider logins, key files or infrastructure credentials to a worker.",
    );
}

/** {@link assertPortableDispatch} as a refusal message, or null when admitted. */
export function portableDispatchRefusal(
  command: string,
  args: Record<string, unknown>,
): string | null {
  try {
    assertPortableDispatch(command, args);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "Refused on a portable worker.";
  }
}
