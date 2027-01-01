import { expect, test, type Locator, type Page, type TestInfo } from "./browser-test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { loadAppWithDevRetry } from "./dev-startup-retry";
import { terminalVisibleText } from "./terminal-visible-text";
import { expandProjectUntilVisible } from "./sidebar-project";
import { invokeRequestBody } from "./invoke-request";

/**
 * A root terminal in the fixture container, opened from the real renderer
 * (**New root terminal**) against a profile started with
 * `--fixture-environments local,container`. The shell runs as uid 0, a
 * harmless command works, and outbound access follows the environment's
 * network mode: a host the restricted allowlist does not name is refused in a
 * restricted container (while GitHub, which it allows, answers) and reachable
 * in a full-network one (`--fixture-network full`).
 *
 * A second terminal is opened after the root one and left behind it, because a
 * tab that is not showing keeps its terminal laid out: Playwright counts it as
 * visible, but a click on it lands on the terminal in front.
 */

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";
const environmentName =
  process.env.ORKESTRATOR_AGENT_TEST_ROOT_TERMINAL_ENVIRONMENT ?? "fixture-container";

type Status = { status: string; browserUrl: string };
type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
type OpenedTerminal = { tabId: string; sessionId: string };

/** How long a button, tab or showing terminal gets to take a click, far below the test's limit. */
const CLICK_TIMEOUT_MS = 15_000;

function profileCommand<T>(command: string): T {
  const result = spawnSync("mise", ["run", command, "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.status !== 0) throw new Error(result.stderr || `${command} failed`);
  return JSON.parse(result.stdout) as T;
}

async function login(page: Page, testInfo: TestInfo, status: Status): Promise<Invoke> {
  // The one-shot login URL is parsed in memory and never copied into output.
  const { loginUrl } = profileCommand<{ loginUrl?: unknown }>("dev:login");
  if (typeof loginUrl !== "string") throw new Error("dev:login returned no login URL");
  await loadAppWithDevRetry(page, testInfo, () =>
    page.goto(loginUrl, { waitUntil: "domcontentloaded" }),
  );
  // The context's request client outlives the page, for cleanup after it closes.
  const request = page.context().request;
  return async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    const response = await request.post(new URL("/__orkestrator/invoke", status.browserUrl).href, {
      data: { command, args },
    });
    expect(response.ok(), `${command} failed`).toBe(true);
    return ((await response.json()) as { result: T }).result;
  };
}

/** Opens a terminal tab with `button` and returns the tab and session it created. */
async function openTerminal(
  page: Page,
  user: string | undefined,
  button: Locator,
): Promise<OpenedTerminal> {
  // Terminals of tabs that were already open may still be attaching.
  const existing = await page
    .locator("[data-terminal-tab-id]")
    .evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-terminal-tab-id")),
    );
  let tabId: string | undefined;
  const attached = page.waitForResponse(
    (response) => {
      if (!response.url().endsWith("/__orkestrator/invoke")) return false;
      try {
        const body = invokeRequestBody(response.request()) as {
          command?: string;
          args?: { user?: string | null; terminalKey?: string };
        };
        if (body.command !== "create_terminal_session") return false;
        if ((body.args?.user ?? undefined) !== user) return false;
        // The renderer keys a tab's session by the tab's own ID.
        const key = body.args?.terminalKey;
        if (!key || existing.includes(key)) return false;
        tabId = key;
        return true;
      } catch {
        return false;
      }
    },
    { timeout: 60_000 },
  );
  // Awaited together, so a failed click is the error reported and the wait it
  // leaves behind cannot reject unobserved when the page closes.
  const [response] = await Promise.all([attached, button.click({ timeout: CLICK_TIMEOUT_MS })]);
  const { result } = (await response.json()) as { result: { sessionId: string } };
  return { tabId: tabId!, sessionId: result.sessionId };
}

/**
 * Clicks the terminal of one tab, found by the tab's ID rather than among all
 * visible terminals. A terminal behind another tab cannot take the click, so
 * the click has its own limit and the error says which terminal was meant.
 */
async function focusTerminal(page: Page, tabId: string, timeout = CLICK_TIMEOUT_MS) {
  const terminal = page.locator(`[data-terminal-tab-id="${tabId}"]`);
  try {
    await terminal.locator(".xterm").click({ timeout });
  } catch (error) {
    const behind = await terminal
      .evaluate((element) => getComputedStyle(element).pointerEvents === "none", undefined, {
        timeout: 1_000,
      })
      .catch(() => false);
    throw new Error(
      `The terminal of tab ${tabId} took no click within ${timeout} ms` +
        (behind ? ": it is behind another tab" : ""),
      { cause: error },
    );
  }
}

test.skip(process.env.ORKESTRATOR_AGENT_TEST_DOCKER !== "1", "Docker fixture profile required");

test("Docker fixture root terminal runs as root and follows the network mode", async ({
  page,
}, testInfo) => {
  test.setTimeout(4 * 60_000);
  const status = profileCommand<Status>("dev:status");
  expect(status.status).toBe("ready");
  await page.setViewportSize({ width: 1280, height: 860 });
  const invoke = await login(page, testInfo, status);

  // The environment is found by name in any project, so a profile restarted
  // without re-seeding its fixture (no `testProject` in its status) works too.
  let environment:
    { id: string; name: string; containerId?: string; networkAccessMode?: string } | undefined;
  for (const project of await invoke<Array<{ id: string }>>("get_projects")) {
    environment = (
      await invoke<
        Array<{ id: string; name: string; containerId?: string; networkAccessMode?: string }>
      >("get_environments", { projectId: project.id })
    ).find((entry) => entry.name === environmentName);
    if (environment) break;
  }
  expect(environment?.containerId, `${environmentName} has no container`).toBeTruthy();
  const fullNetwork = environment!.networkAccessMode === "full";
  testInfo.annotations.push({
    type: "network",
    description: fullNetwork ? "full" : "restricted",
  });
  // The tabs this test opens are removed afterwards by restoring the layout.
  const originalLayout = await invoke<unknown>("get_pane_layout", {
    environmentId: environment!.id,
  });

  const ownedSessions: string[] = [];

  try {
    const expand = page.getByRole("button", { name: /^Expand project / }).first();
    const collapse = page.getByRole("button", { name: /^Collapse project / }).first();
    await expect(expand.or(collapse)).toBeVisible({ timeout: 30_000 });
    await expandProjectUntilVisible(expand, collapse, { timeout: 30_000 });
    const item = page.getByText(environmentName, { exact: true }).first();
    await expect(item).toBeVisible({ timeout: 15_000 });
    await item.click();

    // The renderer creates the root tab's session as the uid-0 `orkroot` user.
    const rootTerminal = page.getByRole("button", { name: "New root terminal", exact: true });
    await expect(rootTerminal).toBeEnabled({ timeout: 60_000 });
    const root = await openTerminal(page, "orkroot", rootTerminal);
    const { sessionId } = root;
    ownedSessions.push(sessionId);
    expect(sessionId).toContain(":");
    const outputOf = async (session: string) =>
      terminalVisibleText(
        (
          await invoke<{ output: string }>("get_terminal_output_snapshot", {
            sessionId: session,
          })
        ).output,
      );
    const output = () => outputOf(sessionId);
    const waitForPrompt = (session: string) =>
      expect
        .poll(async () => /[#$%>\u276f]\s*$/.test((await outputOf(session)).trimEnd()), {
          timeout: 60_000,
        })
        .toBe(true);
    // Wait for the shell's prompt (the image's zsh theme ends it with ❯) before
    // typing, so no input is lost to startup.
    await waitForPrompt(sessionId);

    // Another terminal, opened later so it comes last in the page.
    const newTerminal = page.getByRole("button", { name: "New terminal tab", exact: true });
    const other = await openTerminal(page, undefined, newTerminal);
    ownedSessions.push(other.sessionId);
    await waitForPrompt(other.sessionId);
    // It is in front of the root terminal now, so focusing that one must fail
    // quickly and say why, not wait for the test's limit.
    await expect(focusTerminal(page, root.tabId, 2_000)).rejects.toThrow(
      "it is behind another tab",
    );
    await page
      .locator(`[role="tab"][id^="pane-tab:"][id$=":${encodeURIComponent(root.tabId)}"]`)
      .click({ timeout: CLICK_TIMEOUT_MS });

    // Keystrokes reach a session through `terminal_write`.
    const writtenSessions: string[] = [];
    page.on("request", (request) => {
      if (!request.url().endsWith("/__orkestrator/invoke")) return;
      try {
        const body = invokeRequestBody(request) as {
          command?: string;
          args?: { sessionId?: string };
        };
        if (body.command === "terminal_write" && body.args?.sessionId) {
          writtenSessions.push(body.args.sessionId);
        }
      } catch {
        // Not a JSON command.
      }
    });
    await focusTerminal(page, root.tabId);
    // A space is harmless at a prompt and is erased again below.
    await page.keyboard.press("Space");
    await expect.poll(() => writtenSessions.length, { timeout: 10_000 }).toBeGreaterThan(0);
    await page.keyboard.press("Backspace");
    expect(writtenSessions.at(-1), "keystrokes do not reach the root session").toBe(sessionId);

    const run = async (command: string, marker: RegExp, timeout = 60_000) => {
      await page.keyboard.type(command);
      await page.keyboard.press("Enter");
      let match: RegExpMatchArray | null = null;
      await expect
        .poll(
          async () => {
            match = (await output()).match(marker);
            return Boolean(match);
          },
          { timeout },
        )
        .toBe(true);
      return match! as RegExpMatchArray;
    };

    // Arithmetic in the command keeps the echoed input from matching the marker.
    const identity = await run(
      'echo "ROOT_$((1+1))_UID=$(id -u)_USER=$(id -un)_HOME=$HOME"',
      /ROOT_2_UID=(\d+)_USER=(\S+)_HOME=(\S+)/,
    );
    expect(identity[1], "root terminal uid").toBe("0");
    // A harmless command that needs root: write and remove a file under /root.
    await run(
      'f=/root/.orkestrator-root-check-$$; touch "$f" && rm "$f" && echo "WRITE_$((2+2))=ok"',
      /WRITE_4=ok/,
    );

    const probe = async (url: string, label: string) => {
      const result = await run(
        `curl -sS -o /dev/null --connect-timeout 8 --max-time 15 -w 'HTTP=%{http_code}\\n' ${url}; echo "${label}_$((3+3))_EXIT=$?"`,
        new RegExp(`${label}_6_EXIT=(\\d+)`),
        45_000,
      );
      return Number(result[1]);
    };
    const blocked = await probe("https://example.com", "BLOCKED");
    if (fullNetwork) {
      expect(blocked, "a full-network container reaches example.com").toBe(0);
    } else {
      expect(blocked, "a restricted container is refused example.com").not.toBe(0);
      // The allowlist still works, so the refusal is the policy, not a dead network.
      expect(await probe("https://github.com", "ALLOWED"), "github.com is allowed").toBe(0);
    }
    expect(await outputOf(other.sessionId), "a command was typed into the other tab").not.toMatch(
      /ROOT_|WRITE_|BLOCKED_|ALLOWED_/,
    );
  } finally {
    // Every step is tried even when an earlier one fails, and the failures are
    // reported softly, beside the test's own error rather than instead of it.
    const cleanupErrors: string[] = [];
    const attempt = async (step: string, action: () => Promise<unknown>) => {
      try {
        await action();
      } catch (error) {
        cleanupErrors.push(`${step}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    await attempt("restore the layout", async () => {
      // Close the page first so the renderer cannot save its layout again, then
      // restore the original tabs, which drops the tabs this test opened.
      await page.close();
      const current = await invoke<{ revision?: number } | null>("get_pane_layout", {
        environmentId: environment!.id,
      });
      if (current) {
        const restored = originalLayout as {
          version?: number;
          containerId?: string | null;
          activePaneId?: string;
          root?: unknown;
        } | null;
        await (restored?.root
          ? invoke("save_pane_layout", {
              environmentId: environment!.id,
              expectedRevision: current.revision ?? 0,
              layout: {
                version: restored.version,
                containerId: restored.containerId ?? null,
                activePaneId: restored.activePaneId,
                root: restored.root,
              },
            })
          : invoke("delete_pane_layout", {
              environmentId: environment!.id,
              expectedRevision: current.revision ?? 0,
            }));
      }
    });
    // Removing a tab from the layout leaves its shell running.
    for (const owned of ownedSessions) {
      await attempt(`detach ${owned}`, () => invoke("detach_terminal", { sessionId: owned }));
    }
    expect.soft(cleanupErrors, "the test could not clean up after itself").toEqual([]);
  }
});
