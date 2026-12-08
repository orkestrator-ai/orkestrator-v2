import type { Locator, Page } from "@playwright/test";
import { closeElectronWithin } from "./design-electron-cleanup";
import { expect, test } from "./electron-fixtures";
import { ownProcessGroup, stopProcessGroup } from "../process-cleanup";
import { _electron as electron } from "playwright";
import type { ElectronApplication } from "playwright";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";

import {
  AGENT_TEST_HIDDEN_WINDOWS_ENV,
  resolveRuntimeProfile,
} from "../../apps/desktop/electron/runtime-profile";
import { prepareFixtureRepository } from "../../apps/desktop/scripts/dev/fixture";
import { initializeProfile, reserveLoopbackPorts } from "../../apps/desktop/scripts/dev/profile-io";
import {
  ELECTRON_TEST_SWITCHES,
  HEADLESS_ELECTRON_SWITCHES,
  headlessElectronRequested,
  withoutDisplay,
} from "./electron-launch-switches";
import { recordElectronDiagnostics, recordProcessOutput } from "./electron-diagnostics";
import { dismissStartupDialogs } from "./electron-startup-dialogs";
import { electronSpecEnvironment } from "./electron-spec-environment";
import { seedLocalWindowTransport } from "./local-window-transport-config";
import { fitWithinWorkArea, nativeResizeTarget, type WindowSize } from "./native-window-resize";
import { terminalVisibleText } from "./terminal-visible-text";
import { watchElectronStartup } from "./electron-startup-recovery";

/**
 * The desktop half of terminal input recovery
 * (docs/architecture/event-snapshot-recovery.md): the
 * same recovery flow as terminal-input-resume.spec.ts, through the real
 * Electron main process, IPC and BackendHttpClient. A wrapper around the main
 * process's fetch loses one write's response after the backend applied it.
 * The wrapper sees only commands main forwards, so the window is pinned to
 * main's relay: the direct gateway transport (the default since to-do 4501
 * task 2) sends them from the renderer instead.
 */

type Project = { id: string; name: string };
type Environment = { id: string; name: string; worktreePath?: string | null };
type Fault = "none" | "lose" | "down";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const packageRoot = path.join(repositoryRoot, "apps", "desktop");
const webRoot = path.join(repositoryRoot, "apps", "web");
const electronExecutable = path.join(packageRoot, "node_modules", ".bin", "electron");
const editor = ["vim", "nvim"].find(
  (name) => spawnSync("sh", ["-c", `command -v ${name}`]).status === 0,
);
const TERMINAL_WRITE = "local_terminal_write";

async function waitForUrl(url: string): Promise<void> {
  await expect
    .poll(
      async () =>
        fetch(url)
          .then((response) => response.ok)
          .catch(() => false),
      { timeout: 30_000 },
    )
    .toBe(true);
}

/** Records every backend command the main process sends and injects faults. */
async function installFetchFault(app: ElectronApplication): Promise<void> {
  await app.evaluate((_electron, terminalWrite) => {
    const state = globalThis as typeof globalThis & {
      __resumeFault?: string;
      __resumeSent?: Array<{ command: string; args: Record<string, unknown> }>;
      __resumeLost?: number;
    };
    if (state.__resumeSent) return;
    state.__resumeFault = "none";
    state.__resumeSent = [];
    state.__resumeLost = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      let body: { command?: string; args?: Record<string, unknown> } = {};
      try {
        body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      } catch {}
      if (!body.command) return original(input, init);
      state.__resumeSent!.push({ command: body.command, args: body.args ?? {} });
      // The isolated profile exercises terminals, not login.
      if (body.command === "check_claude_cli") return Response.json({ result: false });
      if (body.command !== terminalWrite || state.__resumeFault === "none") {
        return original(input, init);
      }
      if (state.__resumeFault === "lose") {
        state.__resumeLost! += 1;
        await original(input, init);
        state.__resumeFault = "down";
      }
      throw new TypeError("fetch failed");
    }) as typeof fetch;
  }, TERMINAL_WRITE);
}

type WindowGeometry = { size: WindowSize; minimum: WindowSize; workArea: WindowSize };

/** The main window's outer size, minimum size and its display's work area, in DIPs. */
async function readWindowGeometry(app: ElectronApplication): Promise<WindowGeometry> {
  return app.evaluate(({ BrowserWindow, screen }) => {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]!;
    const [width, height] = window.getSize();
    const [minWidth, minHeight] = window.getMinimumSize();
    const { workArea } = screen.getDisplayMatching(window.getBounds());
    return {
      size: { width: width!, height: height! },
      minimum: { width: minWidth!, height: minHeight! },
      workArea: { width: workArea.width, height: workArea.height },
    };
  });
}

/**
 * Shrinks the main window to its display's work area when it is larger, and
 * waits for the window manager to settle it. A window that already fits is
 * left alone.
 */
async function fitWindowToWorkArea(app: ElectronApplication): Promise<void> {
  const geometry = await readWindowGeometry(app);
  const fitted = fitWithinWorkArea(geometry.size, geometry.workArea, geometry.minimum);
  if (fitted.width === geometry.size.width && fitted.height === geometry.size.height) return;
  await app.evaluate(({ BrowserWindow, screen }, size) => {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]!;
    const { workArea } = screen.getDisplayMatching(window.getBounds());
    window.setBounds({ x: workArea.x, y: workArea.y, ...size });
  }, fitted);
  // The window manager applies the request asynchronously and may adjust it,
  // so wait for the size to move rather than for an exact size. The resize
  // step reads the size again and works from whatever the window settled at.
  await expect
    .poll(async () => (await readWindowGeometry(app)).size, {
      message: `fit window ${JSON.stringify(geometry)} to ${JSON.stringify(fitted)}`,
    })
    .not.toEqual(geometry.size);
}

test.beforeAll(() => {
  const build = spawnSync("bun", ["scripts/electron-bundle.ts"], {
    cwd: packageRoot,
    encoding: "utf8",
  });
  expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
});

test("Electron keeps a lost terminal write fenced until Resume, without restarting the PTY", async () => {
  test.skip(!editor, "needs vim or nvim on PATH to type into a full-screen editor");
  test.setTimeout(300_000);
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "orkestrator-electron-resume-"));
  let vite: ChildProcess | null = null;
  let app: ElectronApplication | null = null;
  const [rendererPort, gatewayPort] = (await reserveLoopbackPorts(2)) as [number, number];
  const profile = resolveRuntimeProfile({
    repositoryRoot,
    requestedId: "electron-resume",
    flavor: "agent-test",
    rendererPort,
    gatewayPort,
    roots: {
      developmentRoot: path.join(temporaryRoot, "dev"),
      productionDataDir: path.join(temporaryRoot, "production"),
      homeDir: temporaryRoot,
    },
  });
  const profilePath = await initializeProfile(profile);
  // The fault injector wraps main's fetch, which a local window's commands
  // reach only with the direct transport turned off.
  await seedLocalWindowTransport(profile.dataDir, false);
  const projectPath = await prepareFixtureRepository(
    profile,
    path.join(repositoryRoot, "test-fixtures", "agent-project"),
  );
  const rendererUrl = `http://127.0.0.1:${rendererPort}`;
  try {
    vite = spawn("bun", ["run", "dev"], {
      cwd: webRoot,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        VITE_DEV_HOST: "127.0.0.1",
        VITE_DEV_PORT: String(rendererPort),
        VITE_ORKESTRATOR_PROFILE: profile.id,
      },
    });
    ownProcessGroup(vite);
    recordProcessOutput("vite", vite);
    await waitForUrl(rendererUrl);
    const headless = headlessElectronRequested();
    app = await electron.launch({
      // A watchdog on launch, not a startup budget: a loaded host can take longer than 30 s.
      timeout: 60_000,
      executablePath: electronExecutable,
      args: [
        ...ELECTRON_TEST_SWITCHES,
        ...(headless ? HEADLESS_ELECTRON_SWITCHES : []),
        path.join(repositoryRoot, "apps", "desktop", "dist", "electron", "main.js"),
      ],
      cwd: repositoryRoot,
      env: electronSpecEnvironment(headless ? withoutDisplay(process.env) : process.env, {
        ELECTRON_DEV: "1",
        VITE_DEV_SERVER_URL: rendererUrl,
        ORKESTRATOR_RUNTIME_PROFILE_FILE: profilePath,
        // macOS has no headless Ozone: keep the window and Dock icon off the
        // signed-in desktop, as `dev:test` does. The window still has its
        // native size and the renderer still paints, so the resize below is
        // as real as on a shown window. The inherited variable is scrubbed
        // (`scrubProfileEnvironment`), so only this override can set it.
        ...(process.platform === "darwin" ? { [AGENT_TEST_HIDDEN_WINDOWS_ENV]: "1" } : {}),
      }),
    });
    recordElectronDiagnostics(app);
    const electronApp = app;
    const startup = watchElectronStartup(electronApp);
    dismissStartupDialogs(electronApp);
    await installFetchFault(electronApp);
    const window = await electronApp.firstWindow({ timeout: 60_000 });
    // Actions auto-wait for the element to be actionable; this only guards a hang.
    window.setDefaultTimeout(60_000);
    // index.html's title stays until Vite serves and runs renderer-entry; under
    // host load that startup takes longer than expect's 5 s default. A start
    // that lost its modules to ERR_NETWORK_CHANGED is reloaded (flake 2340).
    await startup.waitForTitle(window, profile.electronTitle, { timeoutMs: 60_000 });
    if (process.platform === "darwin") {
      // Take a visibility snapshot after the initial title loads.
      const onDesktop = await electronApp.evaluate(({ app: main, BrowserWindow }) => ({
        visibleWindows: BrowserWindow.getAllWindows().filter((each) => each.isVisible()).length,
        dock: main.dock?.isVisible() ?? false,
      }));
      expect(onDesktop).toEqual({ visibleWindows: 0, dock: false });
    }
    if (headless) {
      // Headless Ozone ignores the constructor size and starts at 1x1, so the
      // native resize below would have nothing to shrink.
      await electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.setSize(1280, 860);
      });
    } else {
      // On a screen smaller than the 1400x900 window, fit it to the work area
      // first, so the native resize below starts from a size it can change.
      await fitWindowToWorkArea(electronApp);
    }
    const invoke = <T>(command: string, args: Record<string, unknown> = {}) =>
      window.evaluate(
        ({ command, args }) =>
          (
            globalThis as typeof globalThis & {
              orkestrator: {
                invoke<R>(command: string, args?: Record<string, unknown>): Promise<R>;
              };
            }
          ).orkestrator.invoke<T>(command, args),
        { command, args },
      );
    const setFault = (fault: Fault) =>
      electronApp.evaluate((_electron, value) => {
        (globalThis as typeof globalThis & { __resumeFault?: string }).__resumeFault = value;
      }, fault);
    const mainProcessState = () =>
      electronApp.evaluate(() => {
        const state = globalThis as typeof globalThis & {
          __resumeSent?: Array<{ command: string; args: Record<string, unknown> }>;
          __resumeLost?: number;
        };
        return { sent: state.__resumeSent ?? [], lost: state.__resumeLost ?? 0 };
      });
    const writes = async () =>
      (await mainProcessState()).sent.filter((entry) => entry.command === TERMINAL_WRITE);

    const project = await invoke<Project>("add_project", {
      gitUrl: path.join(profile.fixtureDir, "origin.git"),
      localPath: projectPath,
    });
    const created: Environment[] = [];
    for (const name of ["resume", "resume-other"]) {
      const environment = await invoke<Environment>("create_environment", {
        projectId: project.id,
        name: `${name}-${Date.now()}`,
        networkAccessMode: "restricted",
        environmentType: "local",
      });
      created.push(environment);
      await invoke("start_environment", { environmentId: environment.id });
      const layout = await invoke<{ revision?: number } | null>("get_pane_layout", {
        environmentId: environment.id,
      });
      await invoke("save_pane_layout", {
        environmentId: environment.id,
        expectedRevision: layout?.revision ?? 0,
        layout: {
          version: PANE_LAYOUT_VERSION,
          containerId: null,
          activePaneId: "pane-shell",
          root: {
            kind: "leaf",
            id: "pane-shell",
            activeTabId: "tab-shell",
            tabs: [{ id: "tab-shell", type: "plain" }],
          },
        },
      });
    }
    const [target, other] = created as [Environment, Environment];
    const worktree = (await invoke<Environment>("get_environment", { environmentId: target.id }))
      .worktreePath!;
    expect(worktree).toBeTruthy();

    await window.reload();
    await startup.waitForTitle(window, profile.electronTitle, { timeoutMs: 60_000 });
    startup.dispose();
    // The environment's row in the sidebar list. The name alone also matches
    // the workspace's own list of environments, which made the `or` below
    // match two elements and fail strict mode at once.
    const sidebarEntry = (page: Page, name: string) =>
      page.locator("[data-sidebar-scroll]").getByText(name, { exact: true }).first();
    const openEnvironment = async (
      page: Page,
      name: string,
      afterSidebarReady?: (expand: Locator) => Promise<void>,
    ) => {
      const expand = page.getByRole("button", { name: `Expand project ${project.name}` });
      const entry = sidebarEntry(page, name);
      await expect(expand.or(entry)).toBeVisible({ timeout: 60_000 });
      await afterSidebarReady?.(expand);
      // A startup dialog (gh or Docker missing) can open between these steps.
      // A modal hides the sidebar from role queries, and `isVisible()` neither
      // waits nor runs the dismissing locator handlers, so a single check
      // could skip the expand and leave the project collapsed (flake 1320).
      // Retry until the entry shows; the button is named "Expand" only while
      // the project is collapsed, so a retry cannot collapse it again.
      await expect(async () => {
        if (await expand.isVisible()) await expand.click({ timeout: 10_000 });
        await expect(entry).toBeVisible({ timeout: 5_000 });
      }).toPass({ timeout: 60_000 });
      await page.mouse.move(0, 0);
      await page.keyboard.press("Escape");
      await entry.click();
    };
    const focusTerminal = async () => {
      const terminal = window.locator(".xterm:visible").first();
      await expect(terminal).toBeVisible({ timeout: 60_000 });
      // Run actionability/modal handlers away from the toast, without sending
      // a mouse event that would move vim's cursor.
      await terminal.click({ trial: true, position: { x: 12, y: 12 } });
      await terminal.locator(".xterm-helper-textarea").focus();
    };
    await test.step("Open the environment after a startup dialog interrupts project expansion", async () => {
      const dismissLabel = "Dismiss test startup dialog";
      const dismiss = window.getByRole("button", { name: dismissLabel, exact: true });
      // The stand-in by CSS, which a real modal's aria-hidden cannot hide.
      const standIn = window.locator("dialog[data-test-startup-stand-in]");
      const overlap = window.locator("dialog[data-test-startup-overlap]");
      let dismissedThroughFallback = false;
      // A real startup dialog (GitHub CLI missing) can open over the stand-in
      // after this handler started: Radix marks the stand-in aria-hidden, the
      // role locator stops resolving and an unbounded click waits out the
      // action's whole timeout (flake 1320, 2026-12-08). Bound the click and
      // fall back to a dispatched click on the CSS locator, as the shared
      // startup-dialog handlers do (electron-startup-dialogs.ts).
      await window.addLocatorHandler(
        dismiss,
        async (button) => {
          // Force the second modal to arrive after Playwright has matched the
          // handler trigger. Mirror Radix hiding the stand-in from role queries.
          await standIn.evaluate((dialog) => {
            const other = document.createElement("dialog");
            other.dataset.testStartupOverlap = "";
            other.textContent = "Overlapping startup dialog";
            document.body.append(other);
            other.showModal();
            dialog.setAttribute("aria-hidden", "true");
          });
          try {
            await expect(dismiss).toHaveCount(0);
            await button.click({ timeout: 5_000 }).catch(async () => {
              await standIn.locator("button").dispatchEvent("click", undefined, { timeout: 5_000 });
              dismissedThroughFallback = true;
            });
            await expect(standIn).toHaveCount(0);
          } finally {
            await overlap.evaluate((dialog: HTMLDialogElement) => {
              dialog.close();
              dialog.remove();
            });
          }
        },
        { times: 1 },
      );
      // The stand-in hides Expand, so the project must start collapsed. The
      // sidebar collapses a project only once it has seen it with no
      // environments (`collapseEmptyProjects`); this test creates them right
      // after adding the project, so whether the renderer saw it empty first
      // is a race. A project left expanded across the reload never shows
      // Expand, and the stand-in waited out its 60 s for it (flake 1320,
      // 2026-12-06). Collapse it here. The role names change with the state,
      // so a retry cannot expand it again.
      const collapse = window.getByRole("button", {
        name: `Collapse project ${project.name}`,
        exact: true,
      });
      await expect(async () => {
        if (await collapse.isVisible()) await collapse.click({ timeout: 5_000 });
        await expect(
          window.getByRole("button", { name: `Expand project ${project.name}`, exact: true }),
        ).toBeVisible({ timeout: 5_000 });
        // The row leaves once the collapse has finished animating.
        await expect(sidebarEntry(window, target.name)).toBeHidden({ timeout: 5_000 });
      }).toPass({ timeout: 60_000 });
      await openEnvironment(window, target.name, async (expand) => {
        // Install the modal after the ready check and before the first expand
        // attempt. Mirror the aria-hidden that Radix applies to the sidebar.
        // Reach the button by its attribute, not its role, so a real startup
        // dialog that opened after the ready check, and hid it from role
        // queries, cannot hold this install up (flake 1320, 2026-12-06).
        const expandButton = window.locator(
          `button[aria-label=${JSON.stringify(`Expand project ${project.name}`)}]`,
        );
        await expandButton.evaluate((button, label) => {
          const previous = button.getAttribute("aria-hidden");
          const dialog = document.createElement("dialog");
          dialog.dataset.testStartupStandIn = "";
          const dismiss = document.createElement("button");
          dismiss.textContent = label;
          dismiss.addEventListener("click", () => {
            if (previous === null) button.removeAttribute("aria-hidden");
            else button.setAttribute("aria-hidden", previous);
            dialog.close();
            dialog.remove();
          });
          dialog.append(dismiss);
          document.body.append(dialog);
          dialog.showModal();
          button.setAttribute("aria-hidden", "true");
        }, dismissLabel);
        expect(await expand.isVisible(), "the dialog hides Expand from role queries").toBe(false);
      });
      // By CSS: a role count would also read 0 while another modal hid it.
      await expect(standIn).toHaveCount(0);
      expect(dismissedThroughFallback).toBe(true);
    });
    await focusTerminal();

    await window.keyboard.type("echo PID=$$");
    await window.keyboard.press("Enter");
    await expect.poll(async () => (await writes()).length, { timeout: 30_000 }).toBeGreaterThan(0);
    const sessionId = String((await writes())[0]!.args.sessionId);
    const output = async () =>
      terminalVisibleText(
        (await invoke<{ output: string }>("get_terminal_output_snapshot", { sessionId })).output,
      );
    const screen = async () =>
      terminalVisibleText(
        (await invoke<{ output: string } | null>("get_terminal_state_snapshot", { sessionId }))
          ?.output ?? "",
      );
    const shellPid = async (count: number) => {
      await expect.poll(async () => (await output()).match(/PID=\d+/g)?.length ?? 0).toBe(count);
      return [...(await output()).matchAll(/PID=(\d+)/g)].at(-1)![1]!;
    };
    const pidBefore = await shellPid(1);

    // macOS Vim starts with noruler under -u NONE; enable the readiness
    // indicator explicitly rather than relying on nvim or distro defaults.
    await window.keyboard.type(`${editor} -u NONE -N -n -c "set ruler" resume.txt`);
    await window.keyboard.press("Enter");
    // The shell echoes the filename before the editor is ready. Wait for
    // the empty editor's ruler so startup cannot discard the first input.
    await expect.poll(screen).toMatch(/resume\.txt[^\n]*0,0-1/);
    await focusTerminal();
    await window.keyboard.insertText("ibefore-");
    await expect.poll(screen).toContain("before-");

    // Let nvim’s terminal-query replies settle before losing a keystroke response.
    await window.waitForTimeout(1_000);
    // Run modal handlers and restore focus before raw keyboard input.
    await focusTerminal();
    await setFault("lose");
    await window.keyboard.type("X");
    const toast = window
      .locator("[data-sonner-toast]")
      .filter({ hasText: "Terminal input failed" });
    await expect(toast).toBeVisible();
    await expect(toast).toContainText(
      "Check the terminal before resuming: part of your last input may have reached the shell.",
    );
    await expect(toast.getByRole("button", { name: "Resume input" })).toBeVisible();
    await expect(toast.getByRole("button", { name: "Reconnect" })).toBeVisible();
    // An editor can draw the keystroke as its own cell; the saved buffer is the
    // precise check.
    await expect.poll(screen).toMatch(/before-[^]*X/);

    const resizes = async () =>
      (await mainProcessState()).sent.filter(
        (entry) => entry.command === "local_terminal_resize" && entry.args.sessionId === sessionId,
      );
    const resizeTerminalWindow = async (phase: "fenced" | "resumed") => {
      const resizesBefore = await resizes();
      const previousGrid = resizesBefore.at(-1)?.args;
      const beforeResize = await readWindowGeometry(electronApp);
      const resizeTarget = nativeResizeTarget(
        beforeResize.size,
        beforeResize.minimum,
        beforeResize.workArea,
      );
      await electronApp.evaluate(({ BrowserWindow }, { width, height }) => {
        const focused = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]!;
        focused.setSize(width, height);
      }, resizeTarget);
      await expect
        .poll(async () => (await readWindowGeometry(electronApp)).size, {
          message: `${phase} native window resize from ${JSON.stringify(beforeResize)} to ${JSON.stringify(resizeTarget)}`,
        })
        .not.toEqual(beforeResize.size);
      await expect
        .poll(
          async () =>
            (await resizes())
              .slice(resizesBefore.length)
              .some(
                ({ args }) => args.cols !== previousGrid?.cols || args.rows !== previousGrid?.rows,
              ),
          { message: `new terminal grid for the ${phase} session` },
        )
        .toBe(true);
      test.info().annotations.push({
        type: "native-resize",
        description: JSON.stringify({ phase, from: beforeResize, to: resizeTarget }),
      });
    };

    // Restore the backend, then resize the native window.
    await setFault("none");
    expect((await mainProcessState()).lost).toBe(1);
    await resizeTerminalWindow("fenced");
    const writesWhileFenced = (await writes()).length;
    await focusTerminal();
    await window.keyboard.type("Y");
    await expect(toast).toBeVisible();
    await window.waitForTimeout(1_000);
    expect((await writes()).length).toBe(writesWhileFenced);

    const sentBeforeResume = (await mainProcessState()).sent.length;
    await toast.getByRole("button", { name: "Resume input" }).click();
    await expect(toast).toBeHidden();
    // Answered in the main process by the sequencer; no HTTP request.
    expect(
      (await mainProcessState()).sent.slice(sentBeforeResume).map((entry) => entry.command),
    ).not.toContain("local_terminal_input_resume");
    await focusTerminal();
    await window.keyboard.type("Z");
    await expect
      .poll(async () => (await writes()).some((entry) => String(entry.args.data).endsWith("Z")))
      .toBe(true);
    await resizeTerminalWindow("resumed");
    await window.keyboard.press("Escape");
    await window.keyboard.type(":wq");
    await window.keyboard.press("Enter");
    await expect
      .poll(() => readFile(path.join(worktree, "resume.txt"), "utf8").catch(() => null))
      .toBe("before-XZ\n");
    // vim reads ahead, so input typed before it exits would be swallowed.
    await expect.poll(async () => /[%$#]\s*$/.test(await output())).toBe(true);
    // Resume kept the PTY: the same shell process answers.
    await window.keyboard.type("echo PID=$$");
    await window.keyboard.press("Enter");
    expect(await shellPid(2)).toBe(pidBefore);

    // Switching environments does not re-arm a fenced terminal either.
    await setFault("lose");
    await window.keyboard.insertText("echo lost");
    await expect(toast).toBeVisible();
    await setFault("none");
    expect((await mainProcessState()).lost).toBe(2);
    await openEnvironment(window, other.name);
    await expect(window.locator(".xterm:visible").first()).toBeVisible({ timeout: 60_000 });
    await openEnvironment(window, target.name);
    await focusTerminal();
    const writesAfterSwitch = (await writes()).length;
    await window.keyboard.type("-fenced");
    await expect(toast).toBeVisible();
    await window.waitForTimeout(1_000);
    expect((await writes()).length).toBe(writesAfterSwitch);
    await toast.getByRole("button", { name: "Resume input" }).click();
    await expect(toast).toBeHidden();
    await focusTerminal();
    await window.keyboard.type("-resumed");
    await window.keyboard.press("Enter");
    await expect.poll(output).toMatch(/lost-resumed\r?\n/);
    expect(await output()).not.toContain("-fenced");
    await window.keyboard.type("echo PID=$$");
    await window.keyboard.press("Enter");
    expect(await shellPid(3)).toBe(pidBefore);

    for (const environment of created) {
      await invoke("stop_environment", { environmentId: environment.id }).catch(() => undefined);
    }
  } finally {
    await closeElectronWithin(app).catch(() => undefined);
    if (vite) await stopProcessGroup(vite).catch(() => undefined);
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});
