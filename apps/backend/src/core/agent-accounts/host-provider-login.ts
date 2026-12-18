import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type {
  HostProviderAction,
  HostProviderLoginProgress,
  HostProviderPlatform,
} from "@orkestrator/protocol/agent-accounts";
import { stripAnsi } from "./login.js";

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

function piPrompt(output: string): Prompt | undefined {
  const line = output.match(/^ORK_LOGIN (.+)\n/m)?.[1];
  if (!line) return;
  const { url, userCode, needsCode } = JSON.parse(line);
  if (typeof url !== "string" || url.length > MAX_INPUT || !url.startsWith("https://")) return;
  const parsed = new URL(url);
  if (
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    ["access_token", "refresh_token", "device_code", "client_secret", "code"].some((key) =>
      parsed.searchParams.has(key),
    )
  )
    return;
  if (needsCode === true) return { url, needsCode: true };
  if (typeof userCode === "string" && /^[\w-]{4,32}$/.test(userCode)) return { url, userCode };
}

interface Login {
  progress: HostProviderLoginProgress;
  child?: ChildProcess;
  cancelled?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export interface HostLoginCommand {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/** One backend-owned operation per platform. A tab only observes its snapshot. */
export class HostProviderLogins {
  private readonly entries = new Map<HostProviderPlatform, Login>();
  private stopped = false;

  progress(platform: HostProviderPlatform): HostProviderLoginProgress {
    return { ...(this.entries.get(platform)?.progress ?? { state: "idle" }) };
  }

  start(
    platform: HostProviderPlatform,
    action: HostProviderAction,
    prepare: () => Promise<HostLoginCommand>,
    changed: () => void,
    apiKey?: unknown,
  ): HostProviderLoginProgress {
    if (this.stopped) throw new Error("Backend is shutting down.");
    if (this.entries.get(platform)?.progress.state === "pending")
      throw new Error("Finish or cancel the current sign-in first.");
    if (action === "api-key" && !validInput(apiKey)) throw new Error("Enter a valid API key.");
    const entry: Login = {
      progress: {
        state: "pending",
        operationId: randomUUID(),
        action,
      },
    };
    this.entries.set(platform, entry);
    const finish = (ok: boolean) => {
      if (entry.progress.state !== "pending") return;
      clearTimeout(entry.timer);
      entry.child = undefined;
      const { operationId } = entry.progress;
      entry.progress = entry.cancelled
        ? { state: "idle" }
        : {
            operationId,
            action,
            state: ok ? "succeeded" : "failed",
            ...(!ok
              ? {
                  error:
                    action === "logout"
                      ? "Could not sign out. Check the machine and try again."
                      : "Sign-in failed or expired. Check the provider and try again.",
                }
              : {}),
          };
      if (!this.stopped) changed();
    };
    const timeout = () => {
      if (entry.progress.state !== "pending") return;
      entry.child?.kill("SIGKILL");
      finish(false);
    };
    entry.timer = setTimeout(timeout, 60_000);
    entry.timer.unref?.();
    void prepare()
      .then(({ executable, args, env, cwd }) => {
        if (entry.progress.state !== "pending" || this.stopped) return;
        const child = spawn(executable, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
        entry.child = child;
        child.once("error", () => finish(false));
        child.once("close", (code) => finish(code === 0));
        child.stdin.on("error", () => undefined);
        if (action === "api-key") child.stdin.end(String(apiKey).trim() + "\n");
        let output = "";
        const read = (chunk: Buffer) => {
          if (action !== "oauth" || entry.progress.url || entry.progress.state !== "pending")
            return;
          output += chunk.toString();
          if (output.length > MAX_OUTPUT) return timeout();
          try {
            const prompt =
              platform === "grok"
                ? grokDevicePrompt(output)
                : platform === "antigravity"
                  ? antigravityPrompt(output)
                  : piPrompt(output);
            if (!prompt) return;
            output = "";
            entry.progress = { ...entry.progress, ...prompt };
            clearTimeout(entry.timer);
            entry.timer = setTimeout(timeout, 16 * 60_000);
            entry.timer.unref?.();
          } catch {
            timeout();
          }
        };
        child.stdout.on("data", read);
        child.stderr.on("data", platform !== "pi" ? read : () => undefined);
      })
      .catch(() => finish(false));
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

  cancel(platform: HostProviderPlatform, id: string) {
    const entry = this.entries.get(platform);
    if (
      entry &&
      entry.progress.operationId === id &&
      entry.progress.state === "pending" &&
      entry.progress.action === "oauth"
    ) {
      entry.cancelled = true;
      if (entry.child) entry.child.kill("SIGKILL");
      else {
        clearTimeout(entry.timer);
        entry.progress = { state: "idle" };
      }
    }
    return this.progress(platform);
  }

  shutdown() {
    this.stopped = true;
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer);
      entry.child?.kill("SIGKILL");
    }
    this.entries.clear();
  }
}

function validInput(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_INPUT &&
    Boolean(value.trim()) &&
    !/[\r\n\0]/.test(value)
  );
}
