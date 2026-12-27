import { expect, test, type Page } from "./browser-test";
import type { NodeSummariesResult, NodeSummary } from "@orkestrator/protocol/node-summaries";
import { invoke, login, profileStatus, type Environment } from "./container-wiring-support";
import { expandProjectUntilVisible } from "./sidebar-project";
import { invokeRequestBody } from "./invoke-request";

async function fixtureProject() {
  const { testProject } = profileStatus();
  const projects =
    await invoke<Array<{ id: string; name: string; localPath: string }>>("get_projects");
  const project = projects.find((candidate) => candidate.localPath === testProject);
  if (!project) throw new Error("The test profile has no fixture project");
  return project;
}

async function projectHeader(page: Page, name: string) {
  const expand = page.getByRole("button", { name: `Expand project ${name}`, exact: true });
  const collapse = page.getByRole("button", { name: `Collapse project ${name}`, exact: true });
  await expect(expand.or(collapse)).toBeVisible();
  return { expand };
}

test("a real startup alert hides Expand until sidebar navigation dismisses it", async ({
  page,
}, testInfo) => {
  const project = await fixtureProject();
  const environment = await invoke<Environment>("create_environment", {
    projectId: project.id,
    name: `startup-sidebar-${crypto.randomUUID().slice(0, 8)}`,
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  const releaseGithubStatus = Promise.withResolvers<void>();
  try {
    await invoke("start_environment", { environmentId: environment.id });
    await page.route("**/__orkestrator/invoke", async (route) => {
      const { command } = invokeRequestBody(route.request());
      switch (command) {
        case "check_docker":
          return route.fulfill({ json: { result: { available: true, reason: null } } });
        case "check_claude_cli":
          return route.fulfill({ json: { result: false } });
        case "check_github_cli":
          return route.fulfill({ json: { result: true } });
        case "get_available_ai_cli":
          return route.fulfill({ json: { result: "codex" } });
        case "get_github_cli_status":
          // Let the sidebar load before the real App mounts its startup alert.
          await releaseGithubStatus.promise;
          return route.fulfill({
            json: {
              result: {
                installed: false,
                authenticated: false,
                canSignIn: false,
                reminderDismissed: false,
              },
            },
          });
        default:
          return route.fallback();
      }
    });
    await login(page, testInfo);
    const { expand } = await projectHeader(page, project.name);
    const collapse = page.getByRole("button", {
      name: `Collapse project ${project.name}`,
      exact: true,
    });
    if (await collapse.isVisible()) await collapse.click();
    await expect(expand).toBeVisible();

    releaseGithubStatus.resolve();
    const alert = page.getByRole("alertdialog", { name: "GitHub CLI not found" });
    await expect(alert).toBeVisible();
    await expect(expand).toHaveCount(0);
    const entry = page
      .locator("[data-sidebar-scroll]")
      .getByText(environment.name, { exact: true });
    await expandProjectUntilVisible(expand, entry, {
      clickTarget: (remainingTimeout) => entry.click({ timeout: remainingTimeout(2_000) }),
    });

    await expect(alert).toHaveCount(0);
    await expect(collapse).toBeVisible();
    await expect(page.locator(".xterm:visible").first()).toBeVisible();
  } finally {
    releaseGithubStatus.resolve();
    await invoke("delete_environment", { environmentId: environment.id });
  }
});

function skipIdlePreloads(page: Page) {
  return page.addInitScript(() => {
    Object.defineProperty(navigator, "connection", { value: { saveData: true } });
  });
}

async function holdChunk(page: Page, module: string) {
  const url = new RegExp(`/${module}\\.tsx?(?:\\?|$)`);
  const release = Promise.withResolvers<"load" | "reject">();
  await page.route(url, async (route) => {
    if ((await release.promise) === "reject") await route.abort();
    else await route.fallback();
  });
  return { url, release: () => release.resolve("load"), reject: () => release.resolve("reject") };
}

for (const dialog of [
  {
    module: "ReviewLaunchDialog",
    trigger: "Code review",
    loading: "Loading review options…",
    heading: "Configure code review",
  },
  {
    module: "MultiReviewLaunchDialog",
    trigger: "Multi Review",
    shortcut: "Meta+Shift+M",
    loading: "Loading Multi Review options…",
    heading: "Configure Multi Review",
  },
  {
    module: "AgentLaunchDialog",
    // The script configuration shortcut also works while Run commands is
    // disabled (this fixture has no run commands).
    trigger: "Run commands",
    shortcut: "Meta+Shift+G",
    loading: "Loading script options…",
    heading: "Configure run script",
  },
]) {
  test(`a cold ${dialog.heading} can be cancelled before its chunk arrives`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await skipIdlePreloads(page);
    const chunk = await holdChunk(page, dialog.module);
    const fixture = await fixtureProject();
    const environment = await invoke<Environment>("create_environment", {
      projectId: fixture.id,
      name: `cold-dialog-${crypto.randomUUID().slice(0, 8)}`,
      environmentType: "local",
      networkAccessMode: "restricted",
    });
    try {
      await invoke("start_environment", { environmentId: environment.id });
      await login(page, testInfo);
      const { expand } = await projectHeader(page, fixture.name);
      const entry = page.getByText(environment.name, { exact: true });
      await expandProjectUntilVisible(expand, entry);
      await entry.click();
      // Connecting the fixture's terminal can focus it. Let that finish
      // before moving focus to the toolbar to start the interaction.
      await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
      const trigger = page.getByRole("button", { name: dialog.trigger, exact: true });
      await expect(trigger).toBeVisible();
      const request = page.waitForRequest(chunk.url);
      // Dispatch the press without a hover, focus, click, or context menu first.
      await trigger.dispatchEvent("pointerdown", {
        button: 0,
        pointerType: "touch",
        pointerId: 1,
        bubbles: true,
      });
      await trigger.dispatchEvent("pointerup", {
        button: 0,
        pointerType: "touch",
        pointerId: 1,
        bubbles: true,
      });
      await request;
      const open = async () => {
        await trigger.focus();
        if (dialog.shortcut) await page.keyboard.press(dialog.shortcut);
        else await trigger.click({ button: "right" });
      };
      const loading = page.getByRole("status", { name: dialog.loading });
      const heading = page.getByRole("heading", { name: dialog.heading });
      const cancel = page.getByRole("button", { name: "Cancel", exact: true });

      await open();
      // The overlay shows after its delay (plan item 1001). Focus sits on the
      // overlay, not on Cancel, so Enter typed for the dialog cancels nothing.
      await expect(loading).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`${dialog.module}-slow.png`) });
      await expect(cancel).not.toBeFocused();
      await page.keyboard.press("Enter");
      await expect(loading).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(loading).toHaveCount(0);
      await expect(trigger).toBeFocused();

      await open();
      await expect(loading).toBeVisible();
      await cancel.click();
      await expect(loading).toHaveCount(0);
      await expect(trigger).toBeFocused();

      const arrived = page.waitForResponse(chunk.url);
      chunk.release();
      await arrived;
      await expect(heading).toHaveCount(0);
      await open();
      await expect(heading).toBeVisible();
    } finally {
      chunk.release();
      await invoke("delete_environment", { environmentId: environment.id });
    }
  });
}

test("cold Open file carries text into the search field", async ({ page }, testInfo) => {
  const project = await fixtureProject();
  const environment = await invoke<Environment>("create_environment", {
    projectId: project.id,
    name: `open-file-${crypto.randomUUID().slice(0, 8)}`,
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  await skipIdlePreloads(page);
  const chunk = await holdChunk(page, "OpenFileSearchDialog");
  try {
    await invoke("start_environment", { environmentId: environment.id });
    await login(page, testInfo);
    const { expand } = await projectHeader(page, project.name);
    const entry = page.getByText(environment.name, { exact: true });
    await expandProjectUntilVisible(expand, entry);
    await entry.click();
    const terminal = page.locator(".xterm-helper-textarea:focus");
    await expect(terminal).toHaveCount(1);
    await page.keyboard.press("Meta+Shift+p");
    const loading = page.getByRole("status", { name: "Loading file search…" });
    const pending = page.getByRole("textbox", { name: "Loading file search…" });
    await expect(loading).toBeVisible();
    await expect(pending).toBeFocused();
    await page.keyboard.insertText("fixture");
    await expect(pending).toHaveValue("fixture");
    await page.screenshot({ path: testInfo.outputPath("open-file-slow.png") });
    chunk.release();
    const dialog = page.getByRole("dialog", { name: "Open file" });
    const search = dialog.getByRole("textbox", { name: "Search files" });
    await expect(search).toHaveValue("fixture");
    await page.screenshot({ path: testInfo.outputPath("open-file-ready.png") });
    await page.keyboard.insertText("name");
    await expect(search).toHaveValue("fixturename");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(terminal).toHaveCount(1);
    await page.keyboard.press("Meta+Shift+p");
    await expect(search).toHaveValue("");
  } finally {
    chunk.release();
    await invoke("delete_environment", { environmentId: environment.id });
  }
});

test("the merge options can be cancelled while their dialog loads", async ({ page }, testInfo) => {
  const project = await fixtureProject();
  const environment = await invoke<Environment>("create_environment", {
    projectId: project.id,
    name: `merge-dialog-${crypto.randomUUID().slice(0, 8)}`,
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  await skipIdlePreloads(page);
  const chunk = await holdChunk(page, "MergePrDialog");
  try {
    await invoke("start_environment", { environmentId: environment.id });
    await invoke("set_environment_pr", {
      environmentId: environment.id,
      prUrl: "https://github.com/orkestrator-fixture/none/pull/1",
      prState: "open",
      hasMergeConflicts: null,
    });
    await login(page, testInfo);
    const { expand } = await projectHeader(page, project.name);
    const entry = page.getByText(environment.name, { exact: true });
    await expandProjectUntilVisible(expand, entry);
    await entry.click();
    // Let the terminal's first-focus handoff finish before choosing a return target.
    await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
    const merge = page.getByRole("button", { name: "Merge PR", exact: true });
    await merge.focus();
    await expect(merge).toBeFocused();
    await page.keyboard.press("Enter");
    const loading = page.getByRole("status", { name: "Loading merge options…" });
    await expect(loading).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("merge-slow.png") });
    await page.keyboard.press("Escape");
    await expect(loading).toHaveCount(0);
    await expect(merge).toBeFocused();
    chunk.release();
    await merge.click();
    const dialog = page.getByRole("alertdialog", { name: "Merge pull request" });
    await expect(dialog).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("merge-ready.png") });
  } finally {
    chunk.release();
    await invoke("delete_environment", { environmentId: environment.id });
  }
});

// Each platform's own chord. On macOS, Ctrl+K belongs to the text field that has
// focus (it deletes to the end of the line), and the loading palette's field
// has it, so Ctrl+K is only the search shortcut everywhere on other platforms.
for (const [name, viewport, platform, shortcut] of [
  ["desktop", { width: 1440, height: 900 }, "MacIntel", "Meta+k"],
  ["narrow", { width: 390, height: 844 }, "Linux x86_64", "Control+k"],
] as const) {
  test(`the cold palette on a ${name} viewport can be dismissed from the keyboard`, async ({
    page,
  }, testInfo) => {
    // The case must not depend on the machine that runs the suite.
    await page.addInitScript((value) => {
      Object.defineProperty(navigator, "platform", { value });
    }, platform);
    await page.setViewportSize(viewport);
    await skipIdlePreloads(page);
    const chunk = await holdChunk(page, "ProjectSearchBar");
    try {
      await login(page, testInfo);
      const trigger = page.getByTestId("project-search-trigger");
      if (name === "narrow" && !(await trigger.isVisible())) {
        await page
          .getByRole("button", { name: "Open projects and environments", exact: true })
          .click();
      }
      const request = page.waitForRequest(chunk.url);
      if (name === "desktop") await trigger.hover();
      else await trigger.focus();
      await request;
      await trigger.focus();
      const loading = page.getByRole("status", { name: "Loading search…" });
      const palette = page.getByRole("dialog", { name: "Search projects and environments" });

      for (const dismiss of ["Escape", shortcut]) {
        await page.keyboard.press(shortcut);
        await expect(loading).toBeVisible();
        await page.keyboard.press(dismiss);
        await expect(loading).toHaveCount(0);
        await expect(trigger).toBeFocused();
      }

      await page.keyboard.press(shortcut);
      await expect(loading).toBeVisible();
      await page.keyboard.insertText("@😀你");
      await page.screenshot({ path: testInfo.outputPath(`palette-${name}-slow.png`) });
      const arrived = page.waitForResponse(chunk.url);
      chunk.release();
      await arrived;
      await expect(palette.getByRole("combobox")).toHaveValue("@😀你");
      await page.screenshot({ path: testInfo.outputPath(`palette-${name}-ready.png`) });
      await page.keyboard.press("Escape");
      await expect(palette).toHaveCount(0);
      await expect(trigger).toBeFocused();
    } finally {
      chunk.release();
    }
  });
}

test("the pending palette leaves typing in a field that receives focus", async ({
  page,
}, testInfo) => {
  await skipIdlePreloads(page);
  const chunk = await holdChunk(page, "ProjectSearchBar");
  try {
    await login(page, testInfo);
    await page.evaluate(() => {
      const field = document.createElement("input");
      field.setAttribute("aria-label", "Other field");
      document.body.append(field);
      field.style.cssText = "position:fixed;top:0;left:0;z-index:90";
    });
    const now = Date.now();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(now + 1000);
    await page.keyboard.press("Meta+k");
    await expect(page.getByTestId("lazy-dialog-loading")).toHaveAttribute("data-state", "pending");
    const field = page.getByRole("textbox", { name: "Other field" });
    // A physical pointer event avoids waiting for animation frames while the clock is paused.
    await page.mouse.click(5, 5);
    await expect(field).toBeFocused();
    await page.keyboard.type("outside");
    await expect(field).toHaveValue("outside");
    await page.clock.resume();
    chunk.release();
    const palette = page.getByRole("dialog", { name: "Search projects and environments" });
    await expect(palette.getByRole("combobox")).toHaveValue("");
  } finally {
    chunk.release();
  }
});

for (const { module, target } of [
  { module: "SettingsPage", target: "settings" },
  { module: "CreateEnvironmentFlowDialog", target: "context menu" },
  { module: "CreateEnvironmentFlowDialog", target: "project row" },
  { module: "CreateEnvironmentFlowDialog", target: "project launcher" },
] as const) {
  test(`hovering the ${target} control starts loading its dialog before selection`, async ({
    page,
  }, testInfo) => {
    const project = await fixtureProject();
    await skipIdlePreloads(page);
    const chunk = await holdChunk(page, module);
    try {
      await login(page, testInfo);
      const request = page.waitForRequest(chunk.url);
      if (target === "context menu") {
        await page
          .getByTestId("sidebar-list-content")
          .getByText(project.name, { exact: true })
          .click({ button: "right" });
        await page.getByRole("menuitem", { name: "New environment", exact: true }).hover();
      } else if (target === "project row") {
        await page
          .getByRole("button", { name: `New environment in ${project.name}`, exact: true })
          .hover();
      } else if (target === "project launcher") {
        await page
          .getByRole("button", { name: `Create environment for ${project.name}`, exact: true })
          .hover();
      } else {
        await page.getByRole("button", { name: "Global settings", exact: true }).hover();
      }
      await request;
      await expect(page.getByTestId("lazy-dialog-loading")).toHaveCount(0);
    } finally {
      chunk.release();
    }
  });
}

test("design and graph launchers preload while their dialogs are closed", async ({
  page,
}, testInfo) => {
  const fixture = await fixtureProject();
  const config = await invoke<{ global: Record<string, unknown> }>("get_config");
  const environment = await invoke<Environment>("create_environment", {
    projectId: fixture.id,
    name: `intent-launch-${crypto.randomUUID().slice(0, 8)}`,
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  const targets = [
    { module: "DesignWorkspaceDialog", name: "New design workspace" },
    { module: "GraphLaunchDialog", name: "Run graph…" },
  ];
  try {
    await skipIdlePreloads(page);
    await invoke("update_global_config", {
      global: { ...config.global, experimentalGraphs: true },
    });
    await login(page, testInfo);
    const { expand } = await projectHeader(page, fixture.name);
    const entry = page.getByText(environment.name, { exact: true });
    await expandProjectUntilVisible(expand, entry);
    await entry.click();
    for (const { module, name } of targets) {
      const button = page.getByRole("button", { name, exact: true });
      await expect(button).toBeEnabled();
      await Promise.all([
        page.waitForRequest(new RegExp(`/${module}\\.tsx(?:\\?|$)`)),
        button.focus(),
      ]);
      await expect(page.getByTestId("lazy-dialog-loading")).toHaveCount(0);
    }
  } finally {
    await invoke("update_global_config", { global: config.global });
    await invoke("delete_environment", { environmentId: environment.id });
  }
});

test("a fast cold import never commits the palette loading status", async ({ page }, testInfo) => {
  await skipIdlePreloads(page);
  const chunk = await holdChunk(page, "ProjectSearchBar");
  try {
    await login(page, testInfo);
    await page.evaluate(() => {
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (
              node instanceof Element &&
              (node.matches('[role="status"][aria-label="Loading search…"]') ||
                node.querySelector('[role="status"][aria-label="Loading search…"]'))
            )
              document.documentElement.dataset.paletteStatusSeen = "true";
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    // Freeze the overlay clock while the staged module and its dependencies
    // arrive. Then resume the clock and let React finish its own retry.
    const now = Date.now();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(now + 1000);
    const requested = page.waitForRequest(chunk.url);
    await page.keyboard.press("Meta+k");
    const url = (await requested).url();
    await expect(page.getByTestId("lazy-dialog-loading")).toHaveAttribute("data-state", "pending");
    await page.clock.runFor(30);
    chunk.release();
    // Joining the browser's module graph observes evaluation, including dependency work.
    await page.evaluate(async (moduleUrl) => {
      await import(moduleUrl);
    }, url);
    await page.clock.runFor(350);
    await page.clock.resume();
    await expect(
      page.getByRole("dialog", { name: "Search projects and environments" }),
    ).toBeVisible();
    await expect(page.locator("html")).not.toHaveAttribute("data-palette-status-seen", "true");
  } finally {
    chunk.release();
  }
});

test("the project board displays its column placeholder while its chunk is held", async ({
  page,
}, testInfo) => {
  const fixture = await fixtureProject();
  const chunk = await holdChunk(page, "ProjectWorkspace");
  try {
    await login(page, testInfo);
    await page
      .getByTestId("sidebar-list-content")
      .getByText(fixture.name, { exact: true })
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open board", exact: true }).click();
    const placeholder = page.getByTestId("project-board-placeholder");
    await expect(placeholder).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("board-slow.png") });
    chunk.release();
    await expect(placeholder).toHaveCount(0);
    await expect(
      page.getByText("Changes run in isolated environments", { exact: true }),
    ).toBeVisible();
  } finally {
    chunk.release();
  }
});

test("idle launch preloads wait for settlement and continue after a rejection", async ({
  page,
}, testInfo) => {
  const chunks = await Promise.all(
    ["ReviewLaunchDialog", "MultiReviewLaunchDialog", "AgentLaunchDialog", "SettingsPage"].map(
      (name) => holdChunk(page, name),
    ),
  );
  const requested: number[] = [];
  page.on("request", (request) => {
    const index = chunks.findIndex(({ url }) => url.test(request.url()));
    if (index >= 0) requested.push(index);
  });
  try {
    await login(page, testInfo);
    for (const [index, chunk] of chunks.entries()) {
      await expect.poll(() => requested).toEqual(chunks.slice(0, index + 1).map((_, i) => i));
      // Give a grouped preload's other requests time to reach the router.
      await page.evaluate(() => new Promise((done) => requestIdleCallback(done)));
      expect(requested).toHaveLength(index + 1);
      if (index === 0) chunk.reject();
      else chunk.release();
    }
  } finally {
    for (const chunk of chunks) chunk.release();
  }
});

test("idle code preloads start while the terminal font responses are held", async ({
  page,
}, testInfo) => {
  const fonts = /\/FiraCodeNerdFont-(?:Regular|Bold)\.woff2(?:\?|$)/;
  const release = Promise.withResolvers<void>();
  const requests = new Set<string>();
  await page.route(fonts, async (route) => {
    requests.add(new URL(route.request().url()).pathname);
    await release.promise;
    await route.fallback();
  });
  try {
    const review = page.waitForRequest(/\/ReviewLaunchDialog\.tsx(?:\?|$)/);
    await login(page, testInfo);
    await review;
    await expect.poll(() => requests.size).toBe(2);
  } finally {
    release.resolve();
  }
});

test("the cold files panel can close before its shared module arrives", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await skipIdlePreloads(page);
  const project = await fixtureProject();
  const chunk = await holdChunk(page, "shell-features");
  try {
    await login(page, testInfo);
    await page.getByText(project.name, { exact: true }).first().click();
    const show = page.getByRole("button", { name: "Show file panel", exact: true });
    const hide = page.getByRole("button", { name: "Hide file panel", exact: true });
    const loading = page.getByRole("status", { name: "Loading files panel" });
    await show.click();
    await expect(loading).toBeVisible();
    await hide.click();
    await expect(loading).toHaveCount(0);
    chunk.release();
    const tabs = page.getByRole("tablist", { name: "Files panel views" });
    await expect(tabs).toHaveCount(0);
    await show.click();
    await expect(tabs).toBeVisible();
  } finally {
    chunk.release();
  }
});

test("a cold folder picker can cancel from the real repository settings trigger", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await skipIdlePreloads(page);
  const project = await fixtureProject();
  const chunk = await holdChunk(page, "shell-features");
  try {
    await login(page, testInfo);
    await page.getByText(project.name, { exact: true }).first().click({ button: "right" });
    await page.getByRole("menuitem", { name: "Repository settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Repository settings", exact: true });
    const browse = settings.getByRole("button", { name: "Browse for local path" });
    await browse.click();
    const loading = page.getByRole("status", { name: "Loading the folder picker…" });
    await expect(loading).toBeVisible();
    await expect(page.getByTestId("lazy-dialog-loading")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(loading).toHaveCount(0);
    await expect(browse).toBeFocused();
    chunk.release();
    const picker = page.getByRole("dialog", { name: "Select repository directory" });
    await expect(picker).toHaveCount(0);
    await browse.click();
    await expect(picker).toBeVisible();
  } finally {
    chunk.release();
  }
});

test("a cold project copy can cancel from the sidebar menu", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await skipIdlePreloads(page);
  const project = await fixtureProject();
  const peerId = "bk_startup_copy_test" as NodeSummary["nodeId"];
  const peer: NodeSummary = {
    nodeId: peerId,
    view: {
      nodeId: peerId,
      enabled: true,
      displayName: "Copy destination",
      fallbackName: "Copy destination",
      routes: [],
      routeOrder: [],
      hasCredential: false,
      attachment: { status: "pending" },
      connection: { state: "unavailable", epoch: 0 },
      addedAt: "2026-12-01T00:00:00.000Z",
      source: "portal",
    },
    available: false,
    freshness: "stale",
    loadedAt: null,
    truncated: false,
    lastError: null,
    projects: [],
    environments: [],
  };
  await page.route("**/__orkestrator/invoke", async (route) => {
    if (invokeRequestBody(route.request())?.command !== "get_node_summaries")
      return route.fallback();
    const response = await route.fetch();
    const { result } = (await response.json()) as { result: NodeSummariesResult };
    await route.fulfill({ response, json: { result: { ...result, nodes: [peer] } } });
  });
  const chunk = await holdChunk(page, "shell-features");
  try {
    await login(page, testInfo);
    const open = async () => {
      await page.getByText(project.name, { exact: true }).first().click({ button: "right" });
      await page.getByRole("menuitem", { name: "Copy to Machine…" }).click();
    };
    await open();
    const loading = page.getByRole("status", { name: "Loading the project copy…" });
    await expect(loading).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(loading).toHaveCount(0);
    chunk.release();
    const dialog = page.getByTestId("project-copy-dialog");
    await expect(dialog).toHaveCount(0);
    await open();
    await expect(dialog).toBeVisible();
  } finally {
    chunk.release();
  }
});

for (const [connectionName, connection] of [
  ["Save-Data", { saveData: true }],
  ["slow 2G", { effectiveType: "slow-2g" }],
  ["2G", { effectiveType: "2g" }],
] as const) {
  test(`the bug report stays cold while idle with ${connectionName} and cancels while loading`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript((hint) => {
      Object.defineProperty(navigator, "connection", { value: hint });
      const idle = window.requestIdleCallback.bind(window);
      window.requestIdleCallback = (callback, options) =>
        idle((deadline) => {
          document.documentElement.dataset.idleRan = "true";
          callback(deadline);
        }, options);
      idle(() => {
        document.documentElement.dataset.idleRan = "true";
      });
    }, connection);
    const chunk = await holdChunk(page, "shell-features");
    const requests: string[] = [];
    page.on("request", (request) => {
      if (chunk.url.test(request.url())) requests.push(new URL(request.url()).pathname);
    });
    try {
      await login(page, testInfo);
      const trigger = page.getByRole("button", { name: "Report a bug", exact: true });
      await expect(trigger).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-idle-ran", "true");
      // Drain idle work scheduled by the mounted shell before firing user intent.
      await page.evaluate(
        () => new Promise((done) => requestIdleCallback(() => requestIdleCallback(done))),
      );
      expect(requests).toHaveLength(0);
      await trigger.focus();
      await page.keyboard.press("Enter");
      const loading = page.getByRole("status", { name: "Loading bug report…" });
      await expect(loading).toBeVisible();
      expect(requests).toHaveLength(1);
      if (connectionName === "Save-Data")
        await page.screenshot({ path: testInfo.outputPath("bug-report-loading.png") });
      await page.keyboard.press("Escape");
      await expect(loading).toHaveCount(0);
      await expect(trigger).toBeFocused();
      chunk.release();
      const sheet = page.getByRole("dialog", { name: "Report a bug" });
      await expect(sheet).toHaveCount(0);
      await trigger.click();
      await expect(sheet).toBeVisible();
    } finally {
      chunk.release();
    }
  });
}

test("the cold GitHub reminder reserves room for its load error and dismissal", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await skipIdlePreloads(page);
  let offerReminder = false;
  await page.route("**/__orkestrator/invoke", (route) => {
    const command = invokeRequestBody(route.request())?.command;
    if (command === "get_github_cli_status") {
      return route.fulfill({
        json: {
          result: {
            installed: true,
            authenticated: !offerReminder,
            canSignIn: true,
            reminderDismissed: false,
          },
        },
      });
    }
    if (command === "check_claude_cli") return route.fulfill({ json: { result: false } });
    if (command === "get_available_ai_cli") return route.fulfill({ json: { result: "codex" } });
    return route.fallback();
  });
  const chunk = await holdChunk(page, "shell-features");
  try {
    await login(page, testInfo);
    offerReminder = true;
    // The login helper waits for the sidebar. On reload the modal can take focus first.
    await page.reload({ waitUntil: "domcontentloaded" });
    const reminder = page.getByRole("alertdialog", { name: "Sign in to GitHub" });
    await expect(reminder.getByRole("status", { name: "Loading GitHub sign-in" })).toBeVisible();
    chunk.reject();
    const error = reminder.getByRole("alert");
    const dismiss = reminder.getByRole("button", { name: "Not now" });
    await expect(error).toBeVisible();
    await expect(error.getByRole("button", { name: "Reload application" })).toBeEnabled();
    const header = await reminder.getByRole("heading").boundingBox();
    const panel = await error.boundingBox();
    const footer = await dismiss.boundingBox();
    expect(panel!.y).toBeGreaterThan(header!.y + header!.height);
    expect(panel!.y + panel!.height).toBeLessThan(footer!.y);
    await page.screenshot({ path: testInfo.outputPath("github-reminder-load-error.png") });
    await dismiss.click();
    await expect(reminder).toHaveCount(0);
  } finally {
    chunk.release();
  }
});

test("renderer vocabulary starts after the first application paint", async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    performance.setResourceTimingBufferSize(5000);
    const observer = new MutationObserver(() => {
      if (!document.querySelector("#root > *")) return;
      performance.mark("app-dom-committed");
      observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  const vocabularyUrl = /\/log-vocabulary\/renderer\.ts(?:\?|$)/;
  const response = page.waitForResponse(vocabularyUrl);
  await login(page, testInfo);
  expect((await response).ok()).toBe(true);
  const timing = () =>
    page.evaluate((pattern) => {
      const request = performance
        .getEntriesByType("resource")
        .find((entry) => new RegExp(pattern).test(entry.name));
      return {
        requested: request?.startTime,
        committed: performance.getEntriesByName("app-dom-committed")[0]?.startTime,
        painted: performance.getEntriesByName("first-contentful-paint")[0]?.startTime,
      };
    }, vocabularyUrl.source);
  await expect.poll(timing).toEqual({
    requested: expect.any(Number),
    committed: expect.any(Number),
    painted: expect.any(Number),
  });
  const { requested, committed, painted } = await timing();
  expect(requested!).toBeGreaterThan(committed!);
  expect(requested!).toBeGreaterThan(painted!);
});

test("Agent Info keeps its trigger focused when Escape cancels the cold open", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const chunk = await holdChunk(page, "AgentInfoPopover");
  const button = page
    .locator('button[aria-haspopup="dialog"]')
    .and(page.getByRole("button", { name: /agent information/i }));
  const panel = page.getByRole("dialog", { name: "Agent information" });
  try {
    await login(page, testInfo);
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(button).toHaveAttribute("aria-busy", "true");
    await page.keyboard.press("Escape");
    await expect(button).toBeFocused();
    await expect(button).toHaveAttribute("aria-expanded", "false");

    const response = page.waitForResponse(chunk.url);
    chunk.release();
    await response;
    await expect(panel).toHaveCount(0);
    await page.keyboard.press("Enter");
    await expect(panel).toBeVisible();
    await expect(button).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  } finally {
    chunk.release();
  }
});

test("a failed Agent Info chunk leaves the narrow workspace usable", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/\/AgentInfoPopover\.tsx(?:\?|$)/, (route) => route.fulfill({ status: 503 }));
  await login(page, testInfo);
  const trigger = page.getByRole("button", { name: "Open agent information" });
  const drawer = page.getByRole("dialog", { name: "Projects and environments" });
  const closeDrawer = drawer
    .getByRole("button", { name: "Close projects and environments" })
    .first();
  await expect(drawer).toBeVisible();
  await closeDrawer.click();
  await trigger.click();
  const error = page.getByRole("alert").filter({ hasText: "Could not load agent information." });
  await expect(error).toBeVisible();
  const sidebar = page.getByRole("button", { name: "Open projects and environments" });
  await sidebar.click();
  await expect(drawer).toBeVisible();
  // The drawer covers the title bar. Close it before dismissing the error.
  await closeDrawer.click();
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(error).toBeHidden();
  await expect(trigger).toBeFocused();
});
