import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type {
  HostProviderAction,
  HostProviderLoginProgress,
  HostProviderPlatform,
} from "@orkestrator/protocol/agent-accounts";
import { stripAnsi, THIS_LOGIN_HOST, type LoginHost } from "./login.js";

const MAX_INPUT = 8192;
const MAX_OUTPUT = 64 * 1024;

export function hostPlatform(value: string): HostProviderPlatform {
  if (
    value === "antigravity" ||
    value === "grok" ||
    value === "pi" ||
    value === "claude" ||
    value === "codex"
  )
    return value;
  throw new Error("Unsupported sign-in platform.");
}

type Prompt = Pick<HostProviderLoginProgress, "url" | "userCode" | "needsCode">;

/** Only the public verification step may cross the link. Never forward CLI output. */
export function grokDevicePrompt(output: string): Prompt | undefined {
  const text = stripAnsi(output);
  const url = text.match(/https:\/\/(?:[a-z0-9-]+\.)*(?:x\.ai|grok\.com)\/[^\s"'<>]+(?=\s)/i)?.[0];
  const userCode = text.match(
    /(?:confirm|enter)(?: this| the)? (?:one-time |device )?code(?: in your browser)?:\s*([a-z0-9-]{4,24})(?=\s)/i,
  )?.[1];
  if (!url || url.length > 2048 || !userCode) return;
  const parsed = new URL(url);
  // A pre-filled verification URL can include the user code, never the poll token.
  for (const [key, value] of parsed.searchParams) {
    if (!["user_code", "userCode", "code"].includes(key) || value !== userCode) return;
  }
  if (!parsed.hash) return { url, userCode };
}

/** agy 1.5.29 checks its own keyring. Neither its output nor an exec
 * error (which may contain that output) belongs in a status answer. */
export function antigravityLoginStatus(
  executable: string,
): Promise<"signed-in" | "signed-out" | "unknown"> {
  return new Promise((resolve) => {
    execFile(
      executable,
      ["login", "--status"],
      {
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
        timeout: 5000,
        killSignal: "SIGKILL",
        maxBuffer: 16384,
      },
      (error) => resolve(!error ? "signed-in" : error.code === 1 ? "signed-out" : "unknown"),
    );
  });
}

function antigravityPrompt(output: string): Prompt | undefined {
  const url = stripAnsi(output).match(
    /https:\/\/(?:accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth|antigravity\.google\/[^\s?]+)\?[^\s"'<>]+(?=\s)/,
  )?.[0];
  if (!url || url.length > MAX_INPUT) return;
  const parsed = new URL(url);
  if (
    !parsed.hash &&
    !["access_token", "refresh_token", "code", "client_secret"].some((key) =>
      parsed.searchParams.has(key),
    )
  )
    return { url, needsCode: true };
}

/** Anthropic's own authorize endpoint marks its copy-code flow with the
 * literal flag `code=true`. That one exact value is public; any other `code`
 * is an authorization code and stays on the machine. */
function isAnthropicCodeFlag(url: URL) {
  return (
    url.origin === "https://claude.ai" &&
    url.pathname === "/oauth/authorize" &&
    url.searchParams.getAll("code").length === 1 &&
    url.searchParams.get("code") === "true"
  );
}

export function piPrompt(output: string): Prompt | undefined {
  const line = output.match(/^ORK_LOGIN (.+)\n/m)?.[1];
  if (!line) return;
  const { url, userCode, needsCode } = JSON.parse(line);
  if (typeof url !== "string" || url.length > MAX_INPUT || !url.startsWith("https://")) return;
  const parsed = new URL(url);
  if (
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    ["access_token", "refresh_token", "device_code", "client_secret", "id_token"].some((key) =>
      parsed.searchParams.has(key),
    ) ||
    (parsed.searchParams.has("code") && !isAnthropicCodeFlag(parsed))
  )
    return;
  if (needsCode === true) return { url, needsCode: true };
  if (typeof userCode === "string" && /^[\w-]{4,32}$/.test(userCode)) return { url, userCode };
}

/** Exit codes of the Pi bridge's `--settings-login` (its SETTINGS_LOGIN_EXIT). */
const PI_EXIT = { NEEDS_MORE: 4 } as const;

/** Google's branding rules ask for this at Google AI Ultra sign-in. Fixed
 * text: provider output never reaches Settings. Mirrors Pi 1.9.1's notice. */
export const GOOGLE_AI_ULTRA_NOTICE = {
  notice:
    "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.",
  noticeUrl: "https://ai.google.dev/gemini-api/terms#unpaid-services",
} as const;

interface Login {
  progress: HostProviderLoginProgress;
  platform: HostProviderPlatform;
  child?: ChildProcess;
  cancelled?: boolean;
  expired?: boolean;
  finished?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  killTimer?: ReturnType<typeof setTimeout>;
}

export interface HostLoginCommand {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export interface HostProviderLoginTimings {
  /** Until the provider shows its browser step. */
  promptMs: number;
  /** Until the user finishes in the browser. */
  approvalMs: number;
  /** A stopped child gets this long to finish a write before SIGKILL. */
  stopGraceMs: number;
}

const DEFAULT_TIMINGS: HostProviderLoginTimings = {
  promptMs: 60_000,
  approvalMs: 16 * 60_000,
  stopGraceMs: 10_000,
};

/** One backend-owned operation per platform. A tab only observes its snapshot. */
export class HostProviderLogins {
  private readonly entries = new Map<HostProviderPlatform, Login>();
  private stopped = false;
  private readonly timings: HostProviderLoginTimings;
  /** Read by the status and the start of a sign-in, so both decide alike. */
  loginHost: LoginHost = THIS_LOGIN_HOST;

  constructor(timings: Partial<HostProviderLoginTimings> = {}) {
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
  }

  progress(platform: HostProviderPlatform): HostProviderLoginProgress {
    return { ...(this.entries.get(platform)?.progress ?? { state: "idle" }) };
  }

  start(
    platform: HostProviderPlatform,
    action: HostProviderAction,
    prepare: () => Promise<HostLoginCommand>,
    changed: (ok: boolean) => void | Promise<void>,
    apiKey?: unknown,
    notice?: Pick<HostProviderLoginProgress, "notice" | "noticeUrl">,
  ): HostProviderLoginProgress {
    if (this.stopped) throw new Error("Backend is shutting down.");
    if (this.entries.get(platform)?.progress.state === "pending")
      throw new Error("Finish or cancel the current sign-in first.");
    if (action === "api-key" && !validInput(apiKey)) throw new Error("Enter a valid API key.");
    const entry: Login = {
      platform,
      progress: {
        state: "pending",
        operationId: randomUUID(),
        action,
      },
    };
    this.entries.set(platform, entry);
    // The exit code is the only outcome a child reports. A cancelled or
    // expired attempt that still exits 0 finished its write, so it is
    // reported as saved rather than hidden.
    const finish = async (code: number | null) => {
      if (entry.progress.state !== "pending" || entry.finished) return;
      entry.finished = true;
      clearTimeout(entry.timer);
      clearTimeout(entry.killTimer);
      entry.child = undefined;
      const { operationId } = entry.progress;
      const ok = code === 0;
      if (ok || !entry.cancelled) {
        // Wait for the completion work (generation bump, cache resets) so a
        // client that sees "succeeded" never races a stale delivery.
        if (!this.stopped) await Promise.resolve(changed(ok)).catch(() => undefined);
      }
      if (entry.progress.state !== "pending") return;
      entry.progress =
        entry.cancelled && !ok
          ? { state: "idle" }
          : {
              operationId,
              action,
              state: ok ? "succeeded" : "failed",
              ...(!ok ? { error: failure(action, code, entry.expired) } : {}),
            };
    };
    const expire = () => {
      if (entry.progress.state !== "pending") return;
      entry.expired = true;
      if (entry.child) this.stop(entry);
      else void finish(null);
    };
    entry.timer = setTimeout(expire, this.timings.promptMs);
    entry.timer.unref?.();
    void prepare()
      .then(({ executable, args, env, cwd }) => {
        if (entry.progress.state !== "pending" || this.stopped) return;
        const child = spawn(executable, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
        entry.child = child;
        child.once("error", () => void finish(null));
        child.once("close", (code) => void finish(code));
        child.stdin.on("error", () => undefined);
        if (action === "api-key") child.stdin.end(String(apiKey).trim() + "\n");
        let output = "";
        const read = (chunk: Buffer) => {
          if (action !== "oauth" || entry.progress.url || entry.progress.state !== "pending")
            return;
          output += chunk.toString();
          if (output.length > MAX_OUTPUT) return expire();
          try {
            const prompt =
              platform === "grok"
                ? grokDevicePrompt(output)
                : platform === "antigravity"
                  ? antigravityPrompt(output)
                  : piPrompt(output);
            if (!prompt) return;
            output = "";
            entry.progress = { ...entry.progress, ...prompt, ...notice };
            clearTimeout(entry.timer);
            entry.timer = setTimeout(expire, this.timings.approvalMs);
            entry.timer.unref?.();
          } catch {
            expire();
          }
        };
        child.stdout.on("data", read);
        child.stderr.on("data", platform !== "pi" ? read : () => undefined);
      })
      .catch(() => void finish(null));
    return this.progress(platform);
  }

  submit(platform: HostProviderPlatform, id: string, code: unknown) {
    const entry = this.entries.get(platform);
    if (
      !entry?.child?.stdin?.writable ||
      entry.progress.operationId !== id ||
      !entry.progress.needsCode ||
      entry.cancelled ||
      entry.progress.codeSubmitted ||
      !validInput(code)
    )
      throw new Error("This sign-in is not waiting for that code.");
    entry.child.stdin.end(code.trim() + "\n");
    entry.progress.codeSubmitted = true;
    return this.progress(platform);
  }

  /**
   * Asks the child to stop and keeps the slot pending until it exits, so the
   * answer is what actually happened: idle when nothing was saved, succeeded
   * when the write had already been made.
   */
  cancel(platform: HostProviderPlatform, id: string) {
    const entry = this.entries.get(platform);
    if (
      entry &&
      !entry.cancelled &&
      entry.progress.operationId === id &&
      entry.progress.state === "pending" &&
      entry.progress.action === "oauth"
    ) {
      entry.cancelled = true;
      if (entry.child) {
        entry.progress = { ...entry.progress, cancelling: true };
        this.stop(entry);
      } else {
        clearTimeout(entry.timer);
        entry.progress = { state: "idle" };
      }
    }
    return this.progress(platform);
  }

  /** SIGTERM first: the Pi child aborts cooperatively and never stops
   * part-way through its store write. A child that ignores it is killed. */
  private stop(entry: Login) {
    const child = entry.child;
    if (!child || entry.killTimer) return;
    child.kill("SIGTERM");
    entry.killTimer = setTimeout(() => child.kill("SIGKILL"), this.timings.stopGraceMs);
    entry.killTimer.unref?.();
  }

  shutdown() {
    this.stopped = true;
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer);
      clearTimeout(entry.killTimer);
      // Pi finishes or abandons its write on SIGTERM; the CLIs are killed.
      entry.child?.kill(entry.platform === "pi" ? "SIGTERM" : "SIGKILL");
    }
    this.entries.clear();
  }
}

function failure(action: HostProviderAction, code: number | null, expired?: boolean) {
  if (action === "logout") return "Could not sign out. Check the machine and try again.";
  if (code === PI_EXIT.NEEDS_MORE)
    return "This provider needs more than an API key. Sign in to it from a Pi terminal tab with /login.";
  if (expired) return "Sign-in expired. Start it again.";
  return "Sign-in failed or expired. Check the provider and try again.";
}

function validInput(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_INPUT &&
    Boolean(value.trim()) &&
    !/[\r\n\0]/.test(value)
  );
}
