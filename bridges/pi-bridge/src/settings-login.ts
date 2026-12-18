import { getAgentDir, ModelRuntime, SettingsManager } from "./pi-sdk.js";

/**
 * Exit codes of `--settings-login`. The backend maps them to the outcome it
 * shows; no SDK text ever crosses the pipe.
 * - `SAVED`: the credential was written or removed. That includes Pi's
 *   `CredentialSynchronizationError`, which means the store changed but this
 *   process's own model snapshot did not refresh; the snapshot dies with the
 *   process, so the durable outcome is what counts.
 * - `CANCELLED`: a cancel (SIGTERM) stopped the attempt before anything was
 *   written.
 * - `NEEDS_MORE`: the provider asks for more than one secret (an AWS profile,
 *   a Cloudflare account ID, ...). Nothing was written.
 */
export const SETTINGS_LOGIN_EXIT = {
  SAVED: 0,
  FAILED: 1,
  CANCELLED: 3,
  NEEDS_MORE: 4,
} as const;

export class SettingsLoginStop extends Error {
  constructor(readonly exitCode: number) {
    super("Settings login stopped.");
  }
}

/**
 * Pi resolves every stored key through `resolveConfigValue`: a leading `!`
 * runs a shell command and `$NAME` / `${NAME}` read the environment. A key
 * typed into Settings is a literal, so escape it the way Pi documents:
 * `$$` is a literal `$` and `$!` a literal `!`.
 */
export function literalConfigValue(value: string): string {
  const escaped = value.replace(/\$/g, () => "$$");
  return escaped.startsWith("!") ? "$" + escaped : escaped;
}

type LoginRuntime = Pick<ModelRuntime, "login" | "logout">;
type LoginOptions = Parameters<ModelRuntime["login"]>[3];

/** Private, single-operation child. Replies contain only browser instructions.
 * Keys and pasted codes come from the pipe, never argv or the environment. */
export async function settingsLogin(
  providerId: string,
  action: string,
  runtime: LoginRuntime,
  read: (signal: AbortSignal) => Promise<string>,
  write: (text: string) => void,
  options: { signal?: AbortSignal; login?: LoginOptions } = {},
): Promise<void> {
  const signal = options.signal ?? new AbortController().signal;
  if (action === "logout") {
    await runtime.logout(providerId, { signal });
    return;
  }
  if (action !== "oauth" && action !== "api-key") throw new Error("Invalid method.");
  const send = (prompt: object) => write("ORK_LOGIN " + JSON.stringify(prompt) + "\n");
  let secretRead = false;
  // The SDK may wrap an error thrown from a prompt, so remember the refusal.
  let stop: number | undefined;
  const refuse = (code: number) => {
    stop = code;
    return new SettingsLoginStop(code);
  };
  const readFor = (prompt: { signal?: AbortSignal }) =>
    read(prompt.signal ? AbortSignal.any([signal, prompt.signal]) : signal);
  try {
    await runtime.login(
      providerId,
      action === "oauth" ? "oauth" : "api_key",
      {
        signal,
        async prompt(prompt) {
          if (action === "api-key") {
            // Settings collects exactly one secret. A provider that asks for a
            // method, an account or a second value is refused before anything
            // is stored (the SDK writes only after its login returns).
            if (prompt.type !== "secret" || secretRead)
              throw refuse(SETTINGS_LOGIN_EXIT.NEEDS_MORE);
            secretRead = true;
            return literalConfigValue(await readFor(prompt));
          }
          if (prompt.type === "select") {
            const method = prompt.options.find((option) =>
              ["device_code", "device-code", "copy_code"].includes(option.id),
            );
            if (method) return method.id;
          }
          if (prompt.type === "text" && providerId === "github-copilot") return "";
          if (prompt.type === "manual_code") return readFor(prompt);
          throw refuse(SETTINGS_LOGIN_EXIT.FAILED);
        },
        notify(event) {
          if (event.type === "device_code")
            send({ url: event.verificationUri, userCode: event.userCode });
          if (event.type === "auth_url") send({ url: event.url, needsCode: true });
        },
      },
      options.login,
    );
  } catch (error) {
    if (
      stop !== undefined &&
      !(error instanceof Error && error.name === "CredentialSynchronizationError")
    )
      throw new SettingsLoginStop(stop);
    throw error;
  }
}

/** One line from `input`, bounded, rejected on abort or a closed pipe. */
export async function readSettingsInput(
  input: AsyncIterable<Buffer | string>,
  signal: AbortSignal,
): Promise<string> {
  let text = "";
  const aborted = new Promise<never>((_, reject) => {
    const stop = () => reject(new SettingsLoginStop(SETTINGS_LOGIN_EXIT.CANCELLED));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  aborted.catch(() => undefined);
  const lines = (async () => {
    for await (const chunk of input) {
      text += chunk.toString();
      if (text.length > 8193) throw new Error("Input too large.");
      const end = text.indexOf("\n");
      if (end >= 0) return text.slice(0, end).trim();
    }
    throw new Error("Missing sign-in input.");
  })();
  return Promise.race([lines, aborted]);
}

function isCommittedSyncError(error: unknown) {
  return error instanceof Error && error.name === "CredentialSynchronizationError";
}

/** The process entry. Returns its exit code; never throws SDK text. */
export async function runSettingsLogin(
  providerId: string,
  action: string,
  deps: {
    createRuntime?: () => Promise<
      LoginRuntime & Partial<Pick<ModelRuntime, "settleCredentialWrites">>
    >;
    deviceId?: () => string;
    input?: AsyncIterable<Buffer | string>;
    output?: (line: string) => void;
    signal?: AbortSignal;
  } = {},
): Promise<number> {
  if (action !== "oauth" && action !== "api-key" && action !== "logout")
    return SETTINGS_LOGIN_EXIT.FAILED;
  const controller = new AbortController();
  const signal = deps.signal ?? controller.signal;
  // A cancel is cooperative: Pi either stops before its store write or
  // finishes it, so the shared auth.json is never cut off mid-rewrite.
  const terminate = () => controller.abort();
  if (!deps.signal) process.once("SIGTERM", terminate);
  let runtime: (LoginRuntime & Partial<Pick<ModelRuntime, "settleCredentialWrites">>) | undefined;
  try {
    runtime = await (
      deps.createRuntime ?? (() => ModelRuntime.create({ allowModelNetwork: false }))
    )();
    await settingsLogin(
      providerId,
      action,
      runtime,
      (readSignal) => readSettingsInput(deps.input ?? process.stdin, readSignal),
      deps.output ?? ((line) => process.stdout.write(line)),
      {
        signal,
        // OpenAI's ChatGPT sign-in identifies the installation by a stable
        // UUID, kept in Pi's own global settings as its terminal client does.
        login: {
          getDeviceId:
            deps.deviceId ??
            (() =>
              SettingsManager.create(process.cwd(), getAgentDir(), {
                projectTrusted: false,
              }).getOrCreateDeviceId()),
        },
      },
    );
    return SETTINGS_LOGIN_EXIT.SAVED;
  } catch (error) {
    if (isCommittedSyncError(error)) return SETTINGS_LOGIN_EXIT.SAVED;
    if (error instanceof SettingsLoginStop) return error.exitCode;
    return signal.aborted ? SETTINGS_LOGIN_EXIT.CANCELLED : SETTINGS_LOGIN_EXIT.FAILED;
  } finally {
    process.off("SIGTERM", terminate);
    await runtime?.settleCredentialWrites?.().catch(() => undefined);
  }
}
