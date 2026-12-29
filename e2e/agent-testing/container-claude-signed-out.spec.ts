import { spawnSync } from "node:child_process";
import path from "node:path";
import { expect, test, type Page } from "./browser-test";
import {
  containerProcessesInSessions,
  containerSessionsRunning,
} from "./container-terminal-processes";
import { terminalVisibleText } from "./terminal-visible-text";

/**
 * A prompt the image's own Claude CLI refuses while signed out, when no end
 * hook follows: the environment must stop showing as working within 15 s and
 * ring `agent_failed` (`claude-terminal-settle.ts`; container-lifecycle.md,
 * "Turns no hook ends"). The CLI, its `UserPromptSubmit` hook, the container
 * terminal and the backend are real, so a CLI that draws something new around
 * its refusal fails here.
 *
 * This is the part of `container-claude-terminal-signal.spec.ts` that needs no
 * login, no model and no opt-in, so the default Docker suite runs it. That spec
 * skips there; it also covers answered turns, a refused login and the sidebar.
 * On a profile that gave the container a Claude login there is nothing to
 * refuse, so this one skips; `--no-agent-credentials` keeps the login out.
 *
 * For the test, `~/.claude/settings.json` loses its `StopFailure` hook (the
 * pinned CLI does ring it, which would hide the fallback) and points the CLI at
 * a closed loopback port, so no request can reach a provider. It is restored
 * afterwards. The report is content-free.
 */

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";
const environmentName =
  process.env.ORKESTRATOR_AGENT_TEST_ROOT_TERMINAL_ENVIRONMENT ?? "fixture-container";
const SETTLE_BUDGET_MS = 15_000;
const SETTINGS_BACKUP = "/tmp/orkestrator-qa-signed-out-settings.json";

type Status = { status: string; browserUrl: string };
type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
type Environment = {
  id: string;
  name: string;
  containerId?: string | null;
  hasUnreadWork?: boolean;
  unreadReason?: string;
  agentActivityState?: string;
};

function profileCommand<T>(command: string): T {
  const result = spawnSync("mise", ["run", command, "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.status !== 0) throw new Error(result.stderr || `${command} failed`);
  return JSON.parse(result.stdout) as T;
}

/** Signs in without rendering the app: this spec needs only the session cookie. */
async function login(page: Page, status: Status): Promise<Invoke> {
  // The one-shot login URL is parsed in memory and never copied into output.
  const { loginUrl } = profileCommand<{ loginUrl?: unknown }>("dev:login");
  if (typeof loginUrl !== "string") throw new Error("dev:login returned no login URL");
  const request = page.context().request;
  const exchange = await request.get(loginUrl, { maxRedirects: 0 });
  expect(exchange.status(), "the login exchange was refused").toBeLessThan(400);
  return async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    const response = await request.post(new URL("/__orkestrator/invoke", status.browserUrl).href, {
      data: { command, args },
    });
    expect(response.ok(), `${command} failed`).toBe(true);
    return ((await response.json()) as { result: T }).result;
  };
}

function asNode(containerId: string, script: string): string {
  const result = spawnSync("docker", ["exec", "--user", "node", containerId, "sh", "-c", script], {
    encoding: "utf8",
    timeout: 15_000,
  });
  if (result.status !== 0) throw new Error("docker exec failed");
  return result.stdout.trim();
}

test.skip(process.env.ORKESTRATOR_AGENT_TEST_DOCKER !== "1", "Docker fixture profile required");

test("Docker fixture signed-out Claude CLI prompt stops working and rings failed", async ({
  page,
}, testInfo) => {
  test.setTimeout(3 * 60_000);
  const status = profileCommand<Status>("dev:status");
  expect(status.status).toBe("ready");
  const invoke = await login(page, status);

  const findEnvironment = async (): Promise<Environment | undefined> => {
    for (const project of await invoke<Array<{ id: string }>>("get_projects")) {
      const found = (
        await invoke<Environment[]>("get_environments", { projectId: project.id })
      ).find((entry) => entry.name === environmentName);
      if (found) return found;
    }
    return undefined;
  };
  const environment = await findEnvironment();
  expect(environment?.containerId, `${environmentName} has no container`).toBeTruthy();
  const containerId = environment!.containerId!;
  // Before anything is changed: `dev:test` hands containers the host's login by default.
  test.skip(
    asNode(containerId, '[ -s "$HOME/.claude/.credentials.json" ] && echo login || echo none') !==
      "none",
    "The container has a Claude login; start the profile with --no-agent-credentials",
  );
  // An earlier spec's bell must not answer for this one.
  await invoke("set_environment_unread", { environmentId: environment!.id, unread: false });

  const claudeBefore = containerSessionsRunning(containerId, "claude");
  let claude = new Set<number>();
  let sessionId: string | undefined;
  try {
    // The first backup survives an interrupted run.
    asNode(
      containerId,
      `set -e; s="$HOME/.claude/settings.json"; b=${SETTINGS_BACKUP}; [ -f "$b" ] || cp "$s" "$b"
jq 'del(.hooks.StopFailure, .env.ANTHROPIC_AUTH_TOKEN, .env.ANTHROPIC_API_KEY)
  | .env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9"
  | .env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1"' "$b" > "$s.qa"
cat "$s.qa" > "$s"; rm -f "$s.qa"`,
    );

    ({ sessionId } = await invoke<{ sessionId: string }>("create_terminal_session", {
      containerId,
      environmentId: environment!.id,
      terminalKey: `claude-signed-out-${Date.now()}`,
      cols: 100,
      rows: 30,
      trackEnvironmentActivity: true,
    }));
    await invoke("start_terminal_session", { sessionId });
    const write = (data: string) => invoke("terminal_write", { sessionId, data });
    const output = async () =>
      terminalVisibleText(
        (await invoke<{ output: string }>("get_terminal_output_snapshot", { sessionId })).output,
      );
    /** Lower-cased without whitespace: the CLI moves the cursor instead of printing spaces. */
    const text = async () => (await output()).replace(/\s+/g, "").toLowerCase();

    // The image's zsh prompt ends with ❯; wait for it so no input is lost.
    await expect
      .poll(async () => /[#$%>❯]\s*$/.test((await output()).trimEnd()), { timeout: 60_000 })
      .toBe(true);
    await write("claude --dangerously-skip-permissions\r");
    await expect
      .poll(async () => (await text()).includes("bypasspermissionson"), { timeout: 60_000 })
      .toBe(true);
    claude = new Set(
      [...containerSessionsRunning(containerId, "claude")].filter((sid) => !claudeBefore.has(sid)),
    );
    expect(claude.size, "the terminal's claude is not running in the container").toBe(1);

    const prompt = "Reply with only the word PONG.";
    await write(prompt);
    // An Enter in the same read as the text is a newline, not a submit.
    await expect
      .poll(async () => (await text()).includes("replywithonlythewordpong."), { timeout: 15_000 })
      .toBe(true);
    await page.waitForTimeout(500);
    const refusalsBefore = (await text()).split("pleaserun/login").length;
    await write("\r");
    await expect
      .poll(async () => (await text()).split("pleaserun/login").length, { timeout: 30_000 })
      .toBeGreaterThan(refusalsBefore);
    const refusedAt = Date.now();
    // The hook ran, so the settle below is what ends the turn.
    expect(asNode(containerId, "cat /tmp/.claude-state-snapshot")).toMatch(/^working /);

    await expect
      .poll(async () => (await findEnvironment())?.unreadReason, { timeout: SETTLE_BUDGET_MS })
      .toBe("agent_failed");
    const settled = await findEnvironment();
    expect(settled?.hasUnreadWork).toBe(true);
    expect(settled?.agentActivityState).not.toBe("working");
    expect(asNode(containerId, "cat /tmp/.claude-state-snapshot")).toMatch(/^failed /);
    await testInfo.attach("container-claude-signed-out.json", {
      body: JSON.stringify({ refusedToFailedMs: Date.now() - refusedAt }),
      contentType: "application/json",
    });
  } finally {
    try {
      if (sessionId) await invoke("detach_terminal", { sessionId });
      if (claude.size > 0) {
        await expect
          .poll(() => containerProcessesInSessions(containerId, claude).length, {
            timeout: 15_000,
          })
          .toBe(0);
      }
      await invoke("set_environment_unread", { environmentId: environment!.id, unread: false });
    } finally {
      // Last: Claude must stop before its settings change.
      asNode(
        containerId,
        `b=${SETTINGS_BACKUP}; if [ -f "$b" ]; then cat "$b" > "$HOME/.claude/settings.json" && rm -f "$b"; fi`,
      );
    }
  }
});
