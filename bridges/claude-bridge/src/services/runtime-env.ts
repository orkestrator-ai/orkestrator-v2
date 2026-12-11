import { execFile } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  nativeAgentWithholdsGitHubCredential,
  withheldGitHubCredentialEnvironment,
  type NativeAgentExecutionPolicy,
} from "@orkestrator/protocol/native-agent";

export const GITHUB_CREDENTIAL_FILE_ENV = "ORKESTRATOR_GITHUB_CREDENTIAL_FILE";
/** Read by the official GitHub plugin's MCP `Authorization` header. */
export const GITHUB_MCP_TOKEN_ENV = "GITHUB_PERSONAL_ACCESS_TOKEN";

type ReadTextFile = (path: string, encoding: "utf8") => Promise<string>;
type ReadGitHubCliToken = (env: NodeJS.ProcessEnv) => Promise<string | undefined>;

const execFileAsync = promisify(execFile);
const GH_TOKEN_TIMEOUT_MS = 2_000;
const GH_TOKEN_CACHE_MS = 5 * 60_000;
const GH_TOKEN_FAILURE_CACHE_MS = 15_000;
type CachedGhToken = { expiresAt: number; value: Promise<string | undefined> };
const ghTokenCache = new WeakMap<ReadGitHubCliToken, Map<string, CachedGhToken>>();

export async function readGitHubCliToken(
  env: NodeJS.ProcessEnv,
  timeoutMs: number = GH_TOKEN_TIMEOUT_MS,
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("gh", ["auth", "token", "--hostname", "github.com"], {
      env,
      timeout: timeoutMs,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

function cachedGitHubCliToken(
  env: NodeJS.ProcessEnv,
  reader: ReadGitHubCliToken,
): Promise<string | undefined> {
  // A local login changes rarely. Keep separate entries for the configuration
  // locations that can select a different gh account in the same process.
  const key = JSON.stringify([env.PATH, env.HOME, env.XDG_CONFIG_HOME, env.GH_CONFIG_DIR]);
  let entries = ghTokenCache.get(reader);
  if (!entries) {
    entries = new Map();
    ghTokenCache.set(reader, entries);
  }
  const now = Date.now();
  const cached = entries.get(key);
  if (cached && cached.expiresAt > now) return cached.value;
  if (!cached && entries.size >= 8) entries.clear();

  const value = Promise.resolve()
    .then(() => reader(env))
    .catch(() => undefined)
    .then((token) => {
      if (entries.get(key)?.value === value) {
        entries.set(key, {
          value: Promise.resolve(token),
          expiresAt: Date.now() + (token ? GH_TOKEN_CACHE_MS : GH_TOKEN_FAILURE_CACHE_MS),
        });
      }
      return token;
    });
  entries.set(key, { value, expiresAt: now + GH_TOKEN_TIMEOUT_MS });
  return value;
}

/**
 * Build the environment for one Claude Agent SDK query.
 *
 * Container bridges receive an owner-only credential-file path while keeping
 * their own process environment credential-free. Reading the file per query
 * makes rotations and clearing authoritative without restarting the bridge or
 * exposing the token to title/model helper processes. Local bridges have no
 * managed file configured and retain their ordinary host environment.
 *
 * On local bridges, an explicit MCP token wins. Otherwise GH_TOKEN takes
 * precedence over GITHUB_TOKEN, matching gh's github.com resolution, with a
 * bounded cached `gh auth token` lookup as the final fallback.
 */
export async function runtimeEnvironmentForAgentQuery(
  env: NodeJS.ProcessEnv = process.env,
  readTextFile: ReadTextFile = readFile,
  readGhToken: ReadGitHubCliToken = readGitHubCliToken,
): Promise<NodeJS.ProcessEnv> {
  const snapshot = { ...env };
  const credentialFile = env[GITHUB_CREDENTIAL_FILE_ENV]?.trim();
  if (!credentialFile) {
    if (!snapshot[GITHUB_MCP_TOKEN_ENV]?.trim()) {
      const token =
        snapshot.GH_TOKEN?.trim() ||
        snapshot.GITHUB_TOKEN?.trim() ||
        (await cachedGitHubCliToken(snapshot, readGhToken));
      if (token) snapshot[GITHUB_MCP_TOKEN_ENV] = token;
    }
    return snapshot;
  }

  let token = "";
  try {
    token = (await readTextFile(credentialFile, "utf8")).trim();
  } catch {
    // A configured file is authoritative. Missing or unreadable state means
    // the child must not retain an inherited credential.
  }

  if (token) {
    snapshot.GITHUB_TOKEN = token;
    snapshot.GH_TOKEN = token;
    snapshot[GITHUB_MCP_TOKEN_ENV] = token;
  } else {
    delete snapshot.GITHUB_TOKEN;
    delete snapshot.GH_TOKEN;
    delete snapshot[GITHUB_MCP_TOKEN_ENV];
  }
  return snapshot;
}

let withheldGhConfigDir: Promise<string> | undefined;

/** An empty `gh` configuration directory for sessions that must not see the stored login. */
function emptyGhConfigDir(): Promise<string> {
  withheldGhConfigDir ??= mkdtemp(path.join(tmpdir(), "orkestrator-gh-withheld-")).catch(
    (error: unknown) => {
      withheldGhConfigDir = undefined;
      throw error;
    },
  );
  return withheldGhConfigDir;
}

/**
 * The environment for one query of a session with `policy`. A session whose
 * policy denies `github.write` (every graph agent node, item 209) gets no
 * GitHub credential at all: no token variables, no managed credential file
 * (it is not read), an empty `gh` configuration directory and reset Git
 * credential helpers (`withheldGitHubCredentialEnvironment`). The MCP token
 * is not resolved for it either, so the GitHub plugin cannot authenticate.
 * Every other session gets {@link runtimeEnvironmentForAgentQuery}.
 */
export async function runtimeEnvironmentForSessionQuery(
  policy: Pick<NativeAgentExecutionPolicy, "capabilityPolicy"> | undefined,
  env: NodeJS.ProcessEnv = process.env,
  options: {
    readTextFile?: ReadTextFile;
    readGhToken?: ReadGitHubCliToken;
    ghConfigDir?: () => Promise<string>;
  } = {},
): Promise<NodeJS.ProcessEnv> {
  if (!nativeAgentWithholdsGitHubCredential(policy)) {
    return runtimeEnvironmentForAgentQuery(
      env,
      options.readTextFile ?? readFile,
      options.readGhToken ?? readGitHubCliToken,
    );
  }
  const ghConfigDir = await (options.ghConfigDir ?? emptyGhConfigDir)();
  return withheldGitHubCredentialEnvironment(env, { ghConfigDir }) as NodeJS.ProcessEnv;
}

/**
 * Asks the CLI to end every startup failure it can name with a result frame.
 *
 * Claude Code writes the zeroed `error_during_execution` result carrying
 * `startup_failure_reason` unconditionally only for
 * `org_config_required_unavailable`, `org_config_refused`,
 * `config_file_invalid` and (from 2.1.341) `org_signin_ended`; every other known reason (the five new in 2.1.335
 * among them: `initialize_fields_not_delivered`, `sideload_flags_disabled`,
 * `resume_target_not_found`, `consumer_terms_review_in_terminal`,
 * `consumer_terms_accept_on_web`) ends with stderr alone unless this is set,
 * so the user saw a bare exit instead of `claudeStartupFailureMessage`'s
 * guidance. In 2.1.335, the last build whose code can be read (2.1.339 and
 * later are compiled ahead of time), it is read only where a startup failure
 * is written (the result writer, a `session_held_by_background` resume, and a
 * bridge session that fails to open); it changes nothing about a session that
 * starts. The 2.1.341 SDK typings describe the same use. A value the user set
 * keeps precedence.
 */
export const STARTUP_FAILURE_RESULTS_ENV = {
  CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1",
} as const;

export function withStartupFailureResults(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...STARTUP_FAILURE_RESULTS_ENV, ...environment };
}

/**
 * The longer 529 backoff for sessions nobody is watching (todo 1010).
 *
 * Claude Code retries an overload itself, up to `CLAUDE_CODE_MAX_RETRIES`
 * times; these two variables stretch only that wait, which the pinned CLI reads
 * for a 529 or an `overloaded_error` body and for nothing else. About 7.5
 * minutes in all rather than under 3, with the attempt count unchanged. A person in
 * a tab can retry by hand and would rather see the failure, so interactive
 * sessions keep the defaults. Never `CLAUDE_CODE_RETRY_WATCHDOG` or a higher
 * retry count: both also wait out usage and rate limits.
 */
export const UNATTENDED_OVERLOAD_RETRY_ENV = {
  CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS: "4000",
  CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS: "64000",
} as const;

/**
 * Adds {@link UNATTENDED_OVERLOAD_RETRY_ENV} for a `pipeline` session: Multi
 * Review, build stages and graph nodes. Takes the session's own policy, not the
 * turn's: a read-only turn replaces the policy it runs under, and a reviewer's
 * turns are exactly those. A value the user set keeps precedence.
 */
export function withUnattendedOverloadRetry(
  sessionPolicy: Pick<NativeAgentExecutionPolicy, "id"> | undefined,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (sessionPolicy?.id !== "pipeline") return environment;
  return { ...UNATTENDED_OVERLOAD_RETRY_ENV, ...environment };
}

/**
 * Turns off the Claude CLI's fine-grained tool streaming, so the API checks a
 * tool call's input before streaming it.
 *
 * With fine-grained tool streaming the API passes a tool's input through
 * unbuffered and unvalidated, so a model that slips once (an unescaped quote
 * or control character) in a large JSON argument produces input the CLI
 * cannot parse. It answers `InputValidationError: … could not be parsed as
 * JSON` without calling the tool, and records the call as
 * `{"__unparsedToolInput": {raw, len}}`, which the model then misreads as a
 * wrapper it added itself. A 15–40 KB consolidated review is exactly that
 * input: on one host in a week, 52 of 185 Haiku consolidation submissions and
 * 32 of 167 Opus review reports failed this way, none under 7 KB. The pinned
 * CLI (2.1.326) enables the streaming for first-party models through a
 * server-side flag; this variable, read as a tri-state boolean, is the only
 * override, and `0` wins over the flag.
 *
 * Interactive chats keep the streaming, which is what shows a long Write or
 * Edit as it is generated.
 */
export const BUFFERED_TOOL_INPUT_ENV = {
  CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: "0",
} as const;

/**
 * Whether a turn's CLI should run with {@link BUFFERED_TOOL_INPUT_ENV}: a
 * `pipeline` session's turn that submits a workflow result (a review report,
 * a consolidated review, a stage result) as one JSON tool call. Takes the
 * session's own policy, as {@link withUnattendedOverloadRetry} does: a
 * reviewer's read-only turn replaces the policy it runs under.
 */
export function buffersToolInput(
  sessionPolicy: Pick<NativeAgentExecutionPolicy, "id"> | undefined,
  workflowResultTurn: unknown,
): boolean {
  return sessionPolicy?.id === "pipeline" && workflowResultTurn !== undefined;
}

/**
 * Adds {@link BUFFERED_TOOL_INPUT_ENV} when `buffered`. It overrides a value
 * the environment already has, because a submission that cannot be parsed
 * fails the step it belongs to.
 */
export function withBufferedToolInput(
  buffered: boolean,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return buffered ? { ...environment, ...BUFFERED_TOOL_INPUT_ENV } : environment;
}

/**
 * Configuration that stops the checkout's own Git config from naming a
 * program for an admitted read: `core.fsmonitor` runs on every `git status`
 * and `git diff`, and a hook path covers the hooks an index refresh can fire
 * (the same two keys `SAFE_GIT_CONFIG` sets for the backend's change
 * capture). Signature checks (`log.showSignature`, `git tag -v`, a `%G?`
 * format) run the configured GPG, SSH or X.509 program, so each is pointed at
 * `false`: the check fails instead of running what the checkout names. Two
 * rendering defaults are pinned to Git's own because the checkout's value
 * would run a program no flag on the command reaches: `diff.submodule=diff`
 * diffs inside each submodule with the submodule's own `diff.external`, and
 * `log.diffMerges=remerge` makes `-m` re-run merges through the configured
 * `merge.<driver>.driver`. Git passes these entries on to its submodule
 * children, so they hold there too.
 */
export const READ_ONLY_GIT_CONFIG = Object.freeze([
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"],
  ["diff.submodule", "short"],
  ["log.diffMerges", "separate"],
  ["log.showSignature", "false"],
  ["gpg.program", "false"],
  ["gpg.openpgp.program", "false"],
  ["gpg.ssh.program", "false"],
  ["gpg.x509.program", "false"],
] as const);

/**
 * Environment a read-only turn's Git reads run with. Optional locks off, so
 * `git status` does not rewrite the index of a checkout the turn may not
 * write, and no lazy fetch, which in a partial clone runs `git fetch` (and
 * the checkout's `core.sshCommand`) for a missing object. A Git older than
 * 2.44 ignores `GIT_NO_LAZY_FETCH`.
 */
export const READ_ONLY_GIT_ENV = Object.freeze({
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
});

/**
 * Adds {@link READ_ONLY_GIT_CONFIG} for a read-only turn (the turn's policy,
 * not the session's) as `GIT_CONFIG_COUNT` entries, which outrank repository
 * and global config and reach every command the CLI runs, plus
 * {@link READ_ONLY_GIT_ENV}. Entries already in the environment (a withheld
 * credential's helper resets) are kept. Driver commands a repository's
 * attributes name (`diff.<driver>.command`, textconv, filters) cannot be
 * listed here: the command sandbox holds those, or, where a reviewer runs Git
 * without it, the flags the read-only hook inserts (`HARDENED_GIT_ARGUMENTS`
 * in `read-only-policy.ts`), which reach every driver but a filter.
 */
export function withReadOnlyGitConfig(
  turnPolicy: Pick<NativeAgentExecutionPolicy, "id"> | undefined,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (turnPolicy?.id !== "coordinator-read-only") return environment;
  const next: NodeJS.ProcessEnv = { ...environment, ...READ_ONLY_GIT_ENV };
  const inherited = Number.parseInt(next.GIT_CONFIG_COUNT ?? "", 10);
  let count = Number.isSafeInteger(inherited) && inherited > 0 ? inherited : 0;
  for (const [key, value] of READ_ONLY_GIT_CONFIG) {
    next[`GIT_CONFIG_KEY_${count}`] = key;
    next[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  next.GIT_CONFIG_COUNT = String(count);
  return next;
}
