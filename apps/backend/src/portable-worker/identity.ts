/**
 * What a portable worker keeps between containers so that it does not have to
 * sign in to Tailscale or pair again: the gateway token its command nodes
 * hold, a note of whether that token was handed out, and tailscaled's state.
 *
 *   ~/.ork-worker/                 0700, on the worker's home volume
 *     gateway-auth.json            0600, { token }
 *     paired                       0600, SHA-256 of the token a node redeemed
 *     tailscale/                   0700, tailscaled --statedir
 *       tailscaled.state           0600, tailscaled --state
 *
 * Anything here is used only when it is private to the worker user and intact.
 * Everything else is discarded: a credential that others could read, or that
 * was planted through a link, must not come back into use. Nothing in this
 * file prints or returns a secret except to the runtime token file.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { workerSession } from "../core/portable-worker.js";

/** On the home volume, beside the backend's data directory (`~/worker`). */
export const PORTABLE_STATE = path.join(homedir(), ".ork-worker");
/** In the runtime directory when this boot could not save to the volume. */
export const UNSAVED_MARKER = "identity-unsaved";

const MAX_TOKEN_BYTES = 1024;
const MAX_STATE_BYTES = 4 * 1024 * 1024;

/** Fixed lines: `ork-worker` shows them verbatim in its filtered log tail. */
export const IDENTITY_MESSAGES = {
  signInMissing: "No saved Tailscale sign-in. Run ork-worker to sign in.",
  signInUnusable: "The saved Tailscale sign-in could not be used. Run ork-worker to sign in again.",
  pairingMissing: "No saved pairing. Run ork-worker to pair.",
  pairingUnusable: "The saved pairing token could not be used. Run ork-worker to pair again.",
  unsaved:
    "Cannot save the sign-in and pairing on the worker volume. The next start needs them again.",
} as const;

export interface IdentityPaths {
  /** Persistent directory on the volume. */
  state: string;
  /** This boot's private tmpfs. */
  runtime: string;
}

const tokenFile = (paths: Pick<IdentityPaths, "state">) =>
  path.join(paths.state, "gateway-auth.json");
const pairedFile = (state: string) => path.join(state, "paired");
export const tailscaleDirectory = (state: string) => path.join(state, "tailscale");
export const tailscaleStateFile = (state: string) =>
  path.join(tailscaleDirectory(state), "tailscaled.state");

type EntryState = "private" | "missing" | "unsafe";

/** Never follows a link, and refuses what another user owns or can reach. */
function inspect(file: string, kind: "file" | "directory", maxBytes = Infinity): EntryState {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe";
  }
  const shape = kind === "file" ? stat.isFile() && stat.nlink === 1 : stat.isDirectory();
  const owned = stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
  return shape && owned && stat.size <= maxBytes ? "private" : "unsafe";
}

/** Removes an entry itself, never what a link points at. */
function discard(entry: string): boolean {
  try {
    rmSync(entry, { recursive: true, force: true });
  } catch {
    // Another user's directory. The caller treats the path as unusable.
  }
  return inspect(entry, "file") === "missing";
}

/** A private directory at `directory`, replacing an unsafe one. Null: impossible. */
function privateDirectory(directory: string): { replaced: boolean } | null {
  const before = inspect(directory, "directory");
  if (before === "private") return { replaced: false };
  if (before === "unsafe" && !discard(directory)) return null;
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch {
    return null;
  }
  return inspect(directory, "directory") === "private" ? { replaced: before === "unsafe" } : null;
}

/** Complete or absent, also across a power loss. */
function savePrivate(file: string, contents: string): void {
  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const descriptor = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(descriptor, contents);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, file);
    const directory = openSync(path.dirname(file), "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function readToken(file: string): string | null {
  try {
    const token = (JSON.parse(readFileSync(file, "utf8")) as { token?: unknown } | null)?.token;
    return workerSession(token) ? token : null;
  } catch {
    return null;
  }
}

const digestOf = (token: string) => createHash("sha256").update(token).digest("hex");

/** Records that a command node redeemed `token`. The gateway calls this. */
export function recordPairing(token: string, state = PORTABLE_STATE): void {
  // Without a private directory the token is not saved either.
  if (inspect(state, "directory") !== "private") return;
  savePrivate(pairedFile(state), `${digestOf(token)}\n`);
}

/** Whether a command node redeemed this very token. */
function isPaired(token: string, state: string): boolean {
  const file = pairedFile(state);
  if (inspect(file, "file", MAX_TOKEN_BYTES) !== "private") return false;
  try {
    return readFileSync(file, "utf8").trim() === digestOf(token);
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseRecord(text: string | undefined): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The decoded entries of tailscaled's state file, null when it is damaged. A
 * null entry is a cleared key, which tailscaled reads like an absent one.
 */
function decodeState(file: Record<string, unknown>): Map<string, string> | null {
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries(file)) {
    if (value === null) continue;
    if (typeof value !== "string") return null;
    const decoded = Buffer.from(value, "base64");
    if (decoded.toString("base64") !== value) return null;
    values.set(key, decoded.toString("utf8"));
  }
  return values;
}

/**
 * Reads what tailscaled's plain state file holds. A damaged one is not left to
 * tailscaled, which exits on some of it and never leaves `NoState` on the
 * rest. Only demonstrable damage counts: a field this does not know is fine.
 */
export function savedSignIn(contents: string): "login" | "none" | "damaged" {
  // tailscaled itself starts afresh from an empty file.
  if (contents.trim() === "") return "none";
  const file = parseRecord(contents);
  if (!file) return "damaged";
  const values = decodeState(file);
  if (!values) return "damaged";
  const machineKey = values.get("_machinekey");
  if (machineKey && !/^privkey:[0-9a-f]{64}$/.test(machineKey)) return "damaged";
  const profiles = values.get("_profiles");
  if (profiles && !parseRecord(profiles)) return "damaged";
  const current = values.get("_current-profile");
  if (!current || file[current] === null) return "none";
  const profile = parseRecord(values.get(current));
  if (!profile) return "damaged";
  const key = isRecord(profile.Config) ? profile.Config.PrivateNodeKey : undefined;
  return typeof key === "string" && /^privkey:(?!0{64}$)[0-9a-f]{64}$/.test(key) && machineKey
    ? "login"
    : "none";
}

function inspectSignIn(state: string): "login" | "none" | "unusable" {
  const directory = tailscaleDirectory(state);
  const file = tailscaleStateFile(state);
  try {
    // A planted link would send certificates or keys somewhere else.
    if (readdirSync(directory, { withFileTypes: true }).some((entry) => entry.isSymbolicLink())) {
      return "unusable";
    }
    const entry = inspect(file, "file", MAX_STATE_BYTES);
    if (entry !== "private") return entry === "missing" ? "none" : "unusable";
    const saved = savedSignIn(readFileSync(file, "utf8"));
    return saved === "damaged" ? "unusable" : saved;
  } catch {
    return "unusable";
  }
}

/**
 * Sets Tailscale SSH in the saved sign-in while no worker runs, because
 * tailscaled follows its saved preferences from its first moment. True once no
 * boot can bring up another choice: a sign-in that `prepareIdentity` would
 * discard, or none at all, has no choice to change.
 */
export function saveSshChoice(enabled: boolean, state = PORTABLE_STATE): boolean {
  const file = tailscaleStateFile(state);
  for (const directory of [state, tailscaleDirectory(state)])
    if (inspect(directory, "directory") !== "private") return true;
  if (inspectSignIn(state) === "unusable" || inspect(file, "file") === "missing") return true;
  try {
    const entries = parseRecord(readFileSync(file, "utf8"));
    const values = entries && decodeState(entries);
    const current = values?.get("_current-profile");
    const profile = current && values?.get(current);
    if (!entries || !current || !profile) return true;
    if (parseRecord(profile)?.RunSSH === enabled) return true;
    // Edit the text: its IDs are 64-bit numbers, which JSON.parse would round.
    // Inside a JSON string these quotes would be escaped, so only a key matches.
    const key = /(?<!\\)"RunSSH"\s*:\s*(?:true|false)/g;
    let edited = profile.replace(key, `"RunSSH":${enabled}`);
    if (edited === profile) edited = profile.replace("{", `{"RunSSH":${enabled},`);
    if (parseRecord(edited)?.RunSSH !== enabled) return false;
    savePrivate(
      file,
      JSON.stringify({ ...entries, [current]: Buffer.from(edited).toString("base64") }),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs on every boot before tailscaled and the backend: hands this boot the
 * saved token (or a new one, saved for the next), leaves tailscaled a private
 * directory with an intact state file or none, and returns what to tell the
 * user. A volume that cannot hold the secrets safely still gets a worker,
 * with an identity that lasts for this boot only.
 */
export function prepareIdentity(paths: IdentityPaths): {
  signIn: "login" | "none";
  messages: string[];
} {
  const messages: string[] = [];
  const directory = privateDirectory(paths.state);
  let saved = directory !== null;

  let token: string | null = null;
  let tokenUnusable = directory?.replaced ?? false;
  if (directory) {
    const file = tokenFile(paths);
    const entry = inspect(file, "file", MAX_TOKEN_BYTES);
    if (entry === "private") token = readToken(file);
    if (entry !== "missing" && !token) {
      tokenUnusable = true;
      saved = discard(file);
    }
  }
  const paired = token !== null && isPaired(token, paths.state);
  if (!token) {
    token = `orkworker_${randomBytes(32).toString("base64url")}`;
    if (saved) {
      try {
        // A note about an earlier token would mean nothing for this one.
        discard(pairedFile(paths.state));
        savePrivate(tokenFile(paths), JSON.stringify({ token }));
      } catch {
        saved = false;
      }
    }
  }
  // Exclusive: a second supervisor in this runtime directory must fail.
  writeFileSync(path.join(paths.runtime, "gateway-auth.json"), JSON.stringify({ token }), {
    flag: "wx",
    mode: 0o600,
  });

  let signIn: "login" | "none" | "unusable" = "none";
  if (saved) {
    const tailscale = tailscaleDirectory(paths.state);
    const kept = privateDirectory(tailscale);
    if (kept) signIn = kept.replaced ? "unusable" : inspectSignIn(paths.state);
    if (!kept || (signIn === "unusable" && (!discard(tailscale) || !privateDirectory(tailscale)))) {
      saved = false;
    }
  }
  if (directory?.replaced) signIn = "unusable";

  if (!saved) {
    writeFileSync(path.join(paths.runtime, UNSAVED_MARKER), "", { mode: 0o600 });
    messages.push(IDENTITY_MESSAGES.unsaved);
  }
  if (signIn !== "login") {
    messages.push(
      signIn === "unusable" ? IDENTITY_MESSAGES.signInUnusable : IDENTITY_MESSAGES.signInMissing,
    );
  }
  if (!paired) {
    messages.push(
      tokenUnusable ? IDENTITY_MESSAGES.pairingUnusable : IDENTITY_MESSAGES.pairingMissing,
    );
  }
  return { signIn: signIn === "login" ? "login" : "none", messages };
}

/** Drops a sign-in that tailscaled itself could not load. */
export function discardSignIn(state = PORTABLE_STATE): boolean {
  const directory = tailscaleDirectory(state);
  return discard(directory) && privateDirectory(directory) !== null;
}

/** `ork-worker reset`: no container is running. True once nothing is left. */
export function forgetIdentity(state = PORTABLE_STATE): boolean {
  return discard(state);
}

export type SignInStatus = "saved" | "needed" | "offline";

/** Whether this boot's token is saved and a command node holds it. */
export function pairingSaved(paths: IdentityPaths): boolean {
  const token = readToken(path.join(paths.runtime, "gateway-auth.json"));
  return token !== null && readToken(tokenFile(paths)) === token && isPaired(token, paths.state);
}

/** What `tailscale status --json` says about the sign-in; null while undecided. */
export function signInStatus(status: unknown): SignInStatus | null {
  if (!isRecord(status)) return null;
  switch (status.BackendState) {
    case "Running":
      return "saved";
    case "NeedsLogin":
      return "needed";
    default:
      // Without a network a valid sign-in stays in NoState or Starting.
      return null;
  }
}
