/**
 * Cursor SDK bridge credentials and login.
 *
 * Cursor sessions are served exclusively by the bridge that drives
 * `@cursor/sdk` in process.
 */
import type {
  CursorSdkAuthStatus,
  CursorSdkLoginProgress,
} from "@orkestrator/protocol/contract/domains/accounts";
import { agentAccountsChangedEvent } from "@orkestrator/protocol/contract/domains/events";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveCursorCredential } from "./agent-test-cursor-credential.js";
import { type CommandContext, dockerExec } from "./commands/index.js";
import { runCommand } from "./shell.js";

/**
 * Where a login minted through Orkestrator is stored.
 *
 * Deliberately inside Orkestrator's own data directory rather than the SDK
 * default of `~/.cursor/sdk/auth.json`, so a container can be handed exactly
 * this one file.
 */
export function cursorSdkCredentialPath(context: CommandContext): string {
  return path.join(context.storage.getDataDir(), "cursor-sdk", "auth.json");
}

/** Inside a container, where the same credential is delivered. */
export const CONTAINER_CURSOR_SDK_AUTH_FILE = "/tmp/orkestrator-ai/cursor-sdk-auth.json";

/**
 * The Cursor SDK sign-in records are the `accounts` domain's (plan item 7010):
 * the command results are validated against these schemas' types.
 */
export type {
  CursorSdkAuthStatus,
  CursorSdkLoginProgress,
  CursorSdkLoginState,
} from "@orkestrator/protocol/contract/domains/accounts";

/**
 * Report whether the SDK engine can run a turn, without disclosing the key.
 *
 * The order mirrors the bridge's own resolution so the settings pane cannot
 * claim a credential the bridge would not actually use. A stored API key is
 * reported separately from an inherited one because only the former can be
 * cleared from this pane.
 */
export async function cursorSdkAuthStatus(
  context: CommandContext,
  storedApiKey: string | undefined,
): Promise<CursorSdkAuthStatus> {
  const selected = resolveCursorCredential(storedApiKey);
  if (selected.apiKey) {
    return {
      authenticated: true,
      source:
        selected.source === "config"
          ? "api-key-config"
          : selected.source === "host-snapshot"
            ? "host-snapshot"
            : "api-key-env",
      ...(selected.apiKeyExpiresAtMs !== undefined
        ? { expiresAt: new Date(selected.apiKeyExpiresAtMs).toISOString() }
        : {}),
    };
  }

  const credentials = await readStoredCredentials(cursorSdkCredentialPath(context));
  if (!credentials) return { authenticated: false, source: "none" };
  return {
    authenticated: true,
    source: "stored-login",
    ...(credentials.email ? { email: credentials.email } : {}),
    ...(credentials.apiKeyExpiresAtMs
      ? { expiresAt: new Date(credentials.apiKeyExpiresAtMs).toISOString() }
      : {}),
  };
}

interface StoredCredentials {
  apiKey: string;
  email?: string;
  apiKeyExpiresAtMs?: number;
}

/**
 * Read the stored login, treating an expired or malformed file as absent.
 *
 * Never returns the key to a caller that only asked about status; the one
 * caller that needs it is the container credential sync below.
 */
async function readStoredCredentials(filePath: string): Promise<StoredCredentials | undefined> {
  const raw = await readFile(filePath, "utf8").catch(() => undefined);
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A corrupt credential file reads as logged out, so the remedy the UI
    // offers is the login flow rather than an error the user cannot act on.
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  if (typeof record.apiKey !== "string" || !record.apiKey.trim()) return undefined;
  const expiresAtMs =
    typeof record.apiKeyExpiresAtMs === "number" ? record.apiKeyExpiresAtMs : undefined;
  if (expiresAtMs !== undefined && expiresAtMs <= Date.now()) return undefined;
  return {
    apiKey: record.apiKey,
    ...(typeof record.email === "string" ? { email: record.email } : {}),
    ...(expiresAtMs !== undefined ? { apiKeyExpiresAtMs: expiresAtMs } : {}),
  };
}

/**
 * Whether the stored login is there but past its expiry, which every other
 * reader treats as no login at all.
 */
export async function cursorSdkStoredLoginExpired(context: CommandContext): Promise<boolean> {
  const raw = await readFile(cursorSdkCredentialPath(context), "utf8").catch(() => "null");
  try {
    const expiresAtMs = (JSON.parse(raw) as { apiKeyExpiresAtMs?: unknown } | null)
      ?.apiKeyExpiresAtMs;
    return typeof expiresAtMs === "number" && expiresAtMs <= Date.now();
  } catch {
    return false;
  }
}

/** The stored login's key, for delivery into a container. */
export async function cursorSdkStoredApiKey(context: CommandContext): Promise<string | undefined> {
  return (await readStoredCredentials(cursorSdkCredentialPath(context)))?.apiKey;
}

/**
 * Tell every view of this machine's sign-in state (the window's Alerts among
 * them, through the command node's relay for a leaf) to re-read Cursor's.
 */
export function announceCursorCredentialChanged(context: CommandContext): void {
  context.runtime.localServers.markLoginStale("cursor");
  context.emit?.(agentAccountsChangedEvent, { platform: "cursor" });
}

export async function cursorSdkLogout(context: CommandContext): Promise<void> {
  // Local only: the minted key stays valid until its expiry unless revoked
  // from Cursor's dashboard. Say that where the user can see it rather than
  // implying this revokes anything.
  await rm(cursorSdkCredentialPath(context), { force: true });
  announceCursorCredentialChanged(context);
}

export interface CursorSdkLoginHandle {
  loginUrl: string;
  /** Resolves when the browser flow completes. Rejects with a readable reason. */
  completion: Promise<void>;
  cancel(): void;
}

/**
 * How long to wait for the one-shot login child to emit its login URL. The
 * child opens a browser and prints one JSON line, so it should be near
 * instant; a child that has not produced a URL after this is wedged and must
 * not leave the login flow stranded as "pending".
 */
export const LOGIN_START_TIMEOUT_MS = 30_000;

/**
 * Run an interactive login in a short-lived bridge process.
 *
 * The SDK is a five-megabyte bundle with native helpers, and it lives in the
 * bridge package rather than the backend. Spawning the bridge in its one-shot
 * login mode keeps that dependency where it belongs and means a login needs no
 * environment, no container and no running session — the credential it mints
 * is account-wide.
 */
export async function beginCursorSdkLogin(
  context: CommandContext,
  options: {
    bridgeEntrypoint: string;
    runtime: string;
    /** Injected by tests; defaults to the real spawn. */
    spawnImpl?: typeof spawn;
    /** Lets the backend cancel a login before the child has emitted its URL. */
    signal?: AbortSignal;
    /**
     * False when the client opens the link itself: the child then never opens
     * a browser on this machine (`NO_OPEN_BROWSER`, honoured by the Cursor SDK).
     * Cursor's sign-in polls for approval, so it completes from any browser.
     */
    openBrowser?: boolean;
    /** Bounds how long to wait for the child's login URL; tests lower this. */
    startupTimeoutMs?: number;
  },
): Promise<CursorSdkLoginHandle> {
  const credentialPath = cursorSdkCredentialPath(context);
  await mkdir(path.dirname(credentialPath), { recursive: true, mode: 0o700 });
  if (!existsSync(options.bridgeEntrypoint)) {
    throw new Error(
      "The Cursor SDK bridge is not built. Run `mise run build:cursor-bridge` and try again.",
    );
  }

  options.signal?.throwIfAborted();
  const child = (options.spawnImpl ?? spawn)(
    options.runtime,
    [options.bridgeEntrypoint, "--login"],
    {
      env: {
        ...process.env,
        CURSOR_BRIDGE_AUTH_FILE: credentialPath,
        // The login must mint a credential of its own rather than short-circuit
        // on an ambient one: a user who asks to sign in is asking for a key
        // this app owns and can revoke.
        CURSOR_API_KEY: "",
        ...(options.openBrowser === false ? { NO_OPEN_BROWSER: "1" } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let resolveUrl: (url: string) => void = () => undefined;
  let rejectUrl: (error: Error) => void = () => undefined;
  const urlPromise = new Promise<string>((resolve, reject) => {
    resolveUrl = resolve;
    rejectUrl = reject;
  });
  let settleCompletion: (error?: Error) => void = () => undefined;
  const completion = new Promise<void>((resolve, reject) => {
    settleCompletion = (error) => (error ? reject(error) : resolve());
  });
  // A child can fail before it emits the URL, in which case this function
  // rejects without returning the handle that normally observes completion.
  // Mark that sibling promise handled immediately so the backend process does
  // not terminate on its otherwise-unhandled rejection.
  void completion.catch(() => undefined);

  const abortLogin = (): void => {
    child.kill("SIGTERM");
  };
  const removeAbortListener = (): void => {
    options.signal?.removeEventListener("abort", abortLogin);
  };
  // A child that never emits its URL must not strand the login flow as
  // "pending" with no way forward. The timer only guards the pre-URL window;
  // once the URL is out it is cleared and the human-paced browser flow runs
  // under its own (longer) bounds.
  const startupError = new Error(
    "The Cursor sign-in process timed out before producing a login URL",
  );
  const startupTimer = setTimeout(() => {
    abortLogin();
    rejectUrl(startupError);
    settleCompletion(startupError);
  }, options.startupTimeoutMs ?? LOGIN_START_TIMEOUT_MS);
  startupTimer.unref();

  let buffered = "";
  let failure = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffered += chunk;
    // The child speaks one JSON object per line. Bounded because a runaway
    // child must not be able to grow this buffer without limit.
    if (buffered.length > 64 * 1024) buffered = buffered.slice(-64 * 1024);
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
      if (!line) continue;
      try {
        const event = JSON.parse(line) as Record<string, unknown>;
        if (typeof event.loginUrl === "string") {
          clearTimeout(startupTimer);
          resolveUrl(event.loginUrl);
        } else if (event.ok === true) settleCompletion();
        else if (typeof event.error === "string") failure = event.error;
      } catch {
        // Not our protocol. Ignored rather than failed: a stray line from the
        // runtime must not abort a login the user is completing in a browser.
      }
    }
  });
  // Never logged: the child's stderr can carry paths and provider detail.
  child.stderr?.resume();

  child.once("error", (error) => {
    clearTimeout(startupTimer);
    removeAbortListener();
    rejectUrl(error);
    settleCompletion(error);
  });
  child.once("exit", (code) => {
    clearTimeout(startupTimer);
    removeAbortListener();
    const error = new Error(
      failure || `Cursor sign-in did not complete (exit code ${code ?? "null"})`,
    );
    // Both are no-ops once settled, so a clean exit after success stays clean.
    rejectUrl(error);
    settleCompletion(code === 0 ? undefined : error);
  });
  if (options.signal?.aborted) abortLogin();
  else options.signal?.addEventListener("abort", abortLogin, { once: true });

  const loginUrl = await urlPromise;
  return {
    loginUrl,
    completion,
    cancel: abortLogin,
  };
}

/** Starts the backend's single Cursor login, or joins the pending one (`CursorSdkLoginSlot`). */
export async function startCursorSdkLogin(
  context: CommandContext,
  options: {
    bridgeEntrypoint: string | (() => Promise<string>);
    runtime: string;
    spawnImpl?: typeof spawn;
    openBrowser?: boolean;
    onSignedIn?: () => void;
  },
): Promise<{ loginUrl: string }> {
  return context.runtime.localServers.cursorSdkLogin.start(async (signal) => {
    const bridgeEntrypoint =
      typeof options.bridgeEntrypoint === "function"
        ? await options.bridgeEntrypoint()
        : options.bridgeEntrypoint;
    signal.throwIfAborted();
    const handle = await beginCursorSdkLogin(context, { ...options, bridgeEntrypoint, signal });
    void handle.completion.then(
      () => {
        announceCursorCredentialChanged(context);
        options.onSignedIn?.();
      },
      () => undefined,
    );
    return handle;
  });
}

export async function cursorSdkLoginProgress(
  context: CommandContext,
  storedApiKey: string | undefined,
): Promise<CursorSdkLoginProgress> {
  const auth = await cursorSdkAuthStatus(context, storedApiKey);
  return { ...context.runtime.localServers.cursorSdkLogin.progress(), auth };
}

export function cancelCursorSdkLogin(context: CommandContext): void {
  context.runtime.localServers.cursorSdkLogin.cancel();
}

/**
 * Deliver a login-minted credential into a container.
 *
 * Mirrors the API-key sync exactly: the key is piped over stdin so it never
 * appears in Docker argv, a process listing or an error message, and the file
 * it lands in is owner-only. The bridge reads it at startup.
 *
 * Passing `undefined` removes the file. That is the path taken when the SDK
 * engine is not selected, or when the user has signed out — a stale credential
 * left in a container would keep working after it was revoked here.
 */
export async function syncContainerCursorSdkCredentials(
  containerId: string,
  apiKey: string | undefined,
  runners: {
    exec: (containerId: string, command: string) => Promise<string>;
    pipe: (containerId: string, command: string, stdin: string) => Promise<void>;
  } = defaultRunners,
): Promise<void> {
  if (!apiKey) {
    await runners.exec(containerId, `rm -f ${CONTAINER_CURSOR_SDK_AUTH_FILE}`);
    return;
  }
  // The SDK's own on-disk credential shape. Written by the backend rather than
  // copied byte-for-byte from the host file so a host file carrying extra
  // fields cannot smuggle them into a container.
  const contents = JSON.stringify({
    version: 1,
    backendUrl: process.env.CURSOR_BACKEND_URL?.trim() || "https://api2.cursor.sh",
    apiKey,
    createdAtMs: Date.now(),
  });
  await runners.pipe(containerId, containerCredentialWriteScript(), contents);
}

const defaultRunners = {
  exec: (containerId: string, command: string): Promise<string> => dockerExec(containerId, command),
  pipe: async (containerId: string, command: string, stdin: string): Promise<void> => {
    await runCommand("docker", ["exec", "-i", containerId, "sh", "-c", command], {
      stdin,
      timeoutMs: 30_000,
      redactValues: [stdin],
    });
  },
};

/** The in-container script that receives the credential on stdin. */
export function containerCredentialWriteScript(): string {
  return [
    "set -eu",
    `credential_dir=${shellQuote(path.posix.dirname(CONTAINER_CURSOR_SDK_AUTH_FILE))}`,
    'mkdir -p "$credential_dir"',
    'chmod 700 "$credential_dir"',
    'credential_tmp="$(mktemp "$credential_dir/.cursor-sdk-auth.XXXXXX")"',
    "trap 'rm -f \"$credential_tmp\"' EXIT",
    'cat > "$credential_tmp"',
    'chmod 600 "$credential_tmp"',
    `mv "$credential_tmp" ${shellQuote(CONTAINER_CURSOR_SDK_AUTH_FILE)}`,
    "trap - EXIT",
  ].join("\n");
}

/** Persist a credential file directly. Used by recovery and by tests. */
export async function writeCursorSdkCredentials(
  context: CommandContext,
  contents: string,
): Promise<void> {
  const credentialPath = cursorSdkCredentialPath(context);
  await mkdir(path.dirname(credentialPath), { recursive: true, mode: 0o700 });
  await writeFile(credentialPath, contents, { mode: 0o600 });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
