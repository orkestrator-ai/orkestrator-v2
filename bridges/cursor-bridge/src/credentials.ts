/**
 * Resolving the credential the SDK runs under, and minting one interactively.
 *
 * Left to itself the SDK (1.5.7) takes an explicit key or credential
 * provider, then `GROK_BUILD_API_KEY`, then `CURSOR_API_KEY`, then
 * `CURSOR_API_KEY_FILE`, then `CURSOR_SERVICE_ACCOUNT_KEY`, then its stored
 * login, then a pod identity token when a pod identity socket exists. This
 * bridge resolves the key
 * itself — `CURSOR_API_KEY`, then the login in Orkestrator's own store — and
 * always passes it explicitly, so an environment cannot silently fall back to
 * an ambient key the user did not choose (`GROK_BUILD_API_KEY` included), and
 * so the settings UI can say which one is in play.
 *
 * Nothing here logs, returns or persists a key outside the SDK's own store.
 * `authStatus` deliberately reports only presence and expiry.
 */
import { Cursor, FileCredentialStore, type SdkCredentialStore } from "@cursor/sdk";
import type { NativeAgentAuthStatus } from "@orkestrator/protocol/native-agent";
import { boundedWait } from "@orkestrator/protocol/node/bounded-wait";
import { ACCOUNT_LOOKUP_TIMEOUT_MS, credentialFile, LOGIN_TIMEOUT_MS } from "./config.js";

export type CredentialSource = "api-key-env" | "stored-login" | "none";

export const CURSOR_AUTHENTICATION_REQUIRED_MESSAGE =
  "Cursor is not signed in. Sign in from Settings › Cursor, or set a Cursor API key.";

export interface CredentialResolution {
  apiKey?: string;
  source: CredentialSource;
}

export type BridgeAuthStatus = NativeAgentAuthStatus;
const AUTH_CACHE_TTL_MS = 15_000;
let authCache: { credential: string; expiresAt: number; value: BridgeAuthStatus } | undefined;
type CursorAccount = Awaited<ReturnType<typeof Cursor.me>>;
/**
 * The account lookup still in flight, shared by every read for the same key.
 * `Cursor.me` takes no signal, so a read that stops waiting cannot cancel it;
 * sharing limits retries to one request per cache window. Abandoned requests
 * may overlap because the SDK cannot cancel them.
 */
let accountLookup:
  | {
      credential: string;
      expiresAt: number;
      timedOut: boolean;
      result: Promise<CursorAccount | undefined>;
    }
  | undefined;
let accountLookupTimeoutMs = ACCOUNT_LOOKUP_TIMEOUT_MS;

/**
 * The credential store this bridge reads and writes.
 *
 * Pointed at Orkestrator's own data directory when the launcher supplies a
 * path, so an environment authenticated through the app is isolated from
 * unrelated Cursor state and a container can be handed exactly one credential
 * file. Falls back to the SDK default otherwise.
 */
class LazyFileCredentialStore implements SdkCredentialStore {
  private store: FileCredentialStore | undefined;

  private delegate(): FileCredentialStore {
    return (this.store ??= credentialFile
      ? new FileCredentialStore(credentialFile)
      : new FileCredentialStore());
  }

  load(): ReturnType<SdkCredentialStore["load"]> {
    return this.delegate().load();
  }

  save(credentials: Parameters<SdkCredentialStore["save"]>[0]): Promise<void> {
    return this.delegate().save(credentials);
  }

  clear(): Promise<void> {
    return this.delegate().clear();
  }
}

// Construction is lazy so a test can install its in-memory runtime before the
// SDK ever resolves (or creates the parent of) its default ~/.cursor path.
export let credentialStore: SdkCredentialStore = new LazyFileCredentialStore();
let cursorAuth = Cursor.auth;
let cursorMe: typeof Cursor.me | undefined = Cursor.me;

export function useCursorCredentialRuntimeForTests(runtime: {
  store: SdkCredentialStore;
  auth: typeof Cursor.auth;
  me?: typeof Cursor.me;
  meTimeoutMs?: number;
}): () => void {
  const previous = {
    store: credentialStore,
    auth: cursorAuth,
    me: cursorMe,
    meTimeoutMs: accountLookupTimeoutMs,
  };
  credentialStore = runtime.store;
  cursorAuth = runtime.auth;
  cursorMe = runtime.me;
  accountLookupTimeoutMs = runtime.meTimeoutMs ?? ACCOUNT_LOOKUP_TIMEOUT_MS;
  authCache = undefined;
  accountLookup = undefined;
  return () => {
    credentialStore = previous.store;
    cursorAuth = previous.auth;
    cursorMe = previous.me;
    accountLookupTimeoutMs = previous.meTimeoutMs;
    authCache = undefined;
    accountLookup = undefined;
  };
}

export async function resolveCredential(): Promise<CredentialResolution> {
  const fromEnvironment = process.env.CURSOR_API_KEY?.trim();
  if (fromEnvironment) return { apiKey: fromEnvironment, source: "api-key-env" };
  const stored = await credentialStore.load().catch(() => undefined);
  if (stored?.apiKey && !isExpired(stored.apiKeyExpiresAtMs)) {
    return { apiKey: stored.apiKey, source: "stored-login" };
  }
  return { source: "none" };
}

/**
 * Report whether this bridge can run a turn, without disclosing the key.
 *
 * An expired stored login reads as unauthenticated rather than as an error:
 * the remedy is the same login flow either way, and the settings UI should
 * offer it rather than a failure the user cannot act on.
 */
export async function authStatus(): Promise<BridgeAuthStatus> {
  const fromEnvironment = process.env.CURSOR_API_KEY?.trim();
  const stored = fromEnvironment ? undefined : await credentialStore.load().catch(() => undefined);
  const statusFn = (
    cursorAuth as typeof cursorAuth & {
      status?: typeof cursorAuth.status;
    }
  ).status;
  const sdkStatus = fromEnvironment
    ? ({ status: "logged-in" as const } as const)
    : statusFn
      ? await statusFn({ store: credentialStore }).catch(() => ({ status: "logged-out" as const }))
      : stored?.apiKey
        ? ({
            status: "logged-in" as const,
            email: stored.email,
            apiKeyExpiresAtMs: stored.apiKeyExpiresAtMs,
          } as const)
        : ({ status: "logged-out" as const } as const);
  if (sdkStatus.status !== "logged-in") {
    return { state: "signed-out", signIn: { kind: "browser-url" }, signOut: false };
  }
  const expiresAtMs =
    "apiKeyExpiresAtMs" in sdkStatus ? sdkStatus.apiKeyExpiresAtMs : stored?.apiKeyExpiresAtMs;
  if (isExpired(expiresAtMs)) {
    return { state: "expired", signIn: { kind: "browser-url" }, signOut: true };
  }
  const credential = fromEnvironment ?? stored?.apiKey;
  if (credential && authCache?.credential === credential && authCache.expiresAt > Date.now()) {
    return authCache.value;
  }
  // The label is the only thing the lookup buys, so a slow API must not hold
  // the answer: readiness reads this, and a signed-in key stays signed in.
  const lookup = credential
    ? await lookUpAccount(credential)
    : { settled: true as const, account: undefined };
  const me = lookup.account;
  const label =
    [me?.userFirstName, me?.userLastName].filter(Boolean).join(" ") ||
    me?.apiKeyName ||
    ("email" in sdkStatus ? sdkStatus.email : undefined) ||
    stored?.email ||
    "Cursor account";
  const value: BridgeAuthStatus = {
    state: "signed-in",
    account: {
      label,
      ...(expiresAtMs ? { expiresAt: new Date(expiresAtMs).toISOString() } : {}),
    },
    signIn: fromEnvironment
      ? { kind: "none", hint: "Remove CURSOR_API_KEY to sign out." }
      : { kind: "browser-url" },
    signOut: !fromEnvironment,
  };
  // A timeout fallback is not cached. The shared lookup retries after its
  // bounded window, or sooner if the original request settles.
  if (credential && lookup.settled) {
    authCache = { credential, expiresAt: Date.now() + AUTH_CACHE_TTL_MS, value };
  }
  return value;
}

/**
 * The account behind `credential`, or nothing if the lookup failed or did not
 * answer within `accountLookupTimeoutMs`. `settled` is false only for the
 * latter, which is retried after the shared entry expires.
 */
async function lookUpAccount(
  credential: string,
): Promise<{ settled: boolean; account: CursorAccount | undefined }> {
  const meFn = cursorMe;
  if (!meFn) return { settled: true, account: undefined };
  let entry = accountLookup;
  if (!entry || entry.credential !== credential || entry.expiresAt <= Date.now()) {
    const started = {
      credential,
      expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
      timedOut: false,
      result: meFn({ apiKey: credential }).catch(() => undefined),
    };
    void started.result.finally(() => {
      if (accountLookup === started) accountLookup = undefined;
    });
    entry = accountLookup = started;
  }
  // Avoid paying the full timeout on every poll while the same call is hung.
  // Once the retry window expires, a later read can replace it even if it never settles.
  if (entry.timedOut) return { settled: false, account: undefined };
  const active = entry;
  const outcome = await boundedWait(entry.result, accountLookupTimeoutMs);
  if (outcome.settled) return { settled: true, account: outcome.value };
  active.timedOut = true;
  return { settled: false, account: undefined };
}

export interface LoginHandle {
  /** Resolves once the user completes the browser flow, or rejects. */
  completion: Promise<BridgeAuthStatus>;
  /** The URL the user must open. Available before `completion` settles. */
  loginUrl: Promise<string>;
  cancel(): void;
}

/**
 * Start an interactive login and hand back the URL to open.
 *
 * `openBrowser` is the caller's decision because it depends entirely on where
 * this process is running. The one-shot `--login` child is spawned by the
 * backend on the user's own machine, so opening a browser there is exactly
 * right. A bridge serving a session may instead be inside a container, where
 * the same launch would either fail or open a browser nobody is looking at —
 * those callers leave it off and let Orkestrator surface the URL instead.
 *
 * The URL is published either way, so a host that opened a browser still has
 * something to show when the launch silently did nothing.
 */
export function beginLogin(options: { openBrowser?: boolean } = {}): LoginHandle {
  const controller = new AbortController();
  let publishUrl: (url: string) => void = () => undefined;
  let failUrl: (error: Error) => void = () => undefined;
  const loginUrl = new Promise<string>((resolve, reject) => {
    publishUrl = resolve;
    failUrl = reject;
  });

  const timeout = setTimeout(() => controller.abort(), LOGIN_TIMEOUT_MS);
  timeout.unref();

  const completion = cursorAuth
    .login({
      openBrowser: options.openBrowser ?? false,
      onLoginUrl: (url) => publishUrl(url),
      signal: controller.signal,
      store: credentialStore,
      apiKeyName: "Orkestrator",
    })
    .then(async () => authStatus())
    .catch((error: unknown) => {
      // A failure before the URL was published would otherwise leave a caller
      // awaiting `loginUrl` forever.
      failUrl(error instanceof Error ? error : new Error(String(error)));
      throw error;
    })
    .finally(() => clearTimeout(timeout));

  // The URL promise is settled by whichever of the two paths above runs first;
  // an unobserved rejection on it must not take the process down.
  void loginUrl.catch(() => undefined);

  return {
    completion,
    loginUrl,
    cancel: () => controller.abort(),
  };
}

export async function logout(): Promise<void> {
  authCache = undefined;
  accountLookup = undefined;
  await cursorAuth.logout({ store: credentialStore });
}

function isExpired(expiresAtMs: number | undefined): boolean {
  return typeof expiresAtMs === "number" && expiresAtMs <= Date.now();
}
