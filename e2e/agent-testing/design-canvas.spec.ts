import { acknowledgeDockerReachabilityWarning } from "../docker-reachability-warning";
import { ensureProjectExpanded, sidebarEnvironmentRow } from "./sidebar-project";
import { expect, test } from "./browser-test";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { DesignLaunchProgress } from "@orkestrator/protocol/contract/domains/design";
import type { DesignCanvas, DesignFrame } from "@orkestrator/protocol/design-canvas";
import {
  countTabsTowardLimit,
  MAX_TABS_PER_ENVIRONMENT,
  PANE_LAYOUT_VERSION,
} from "@orkestrator/protocol/pane-layout";
import type { Page, Request } from "@playwright/test";
import { invokeRequestBody } from "./invoke-request";

// Every journey here routes thousands of modules per page load, so its trace
// outgrows the artifact sanitizer's 64 MiB limit and is discarded. Without DOM
// snapshots the gateway journey still copied 360 MiB. With snapshots,
// screenshots and sources all off, the two-load inactive image brief still
// exceeded the limit (2026-12-16). Playwright sets `trace` per worker, so a
// describe block cannot turn it back on for lighter journeys. A failure keeps
// its screenshot, the Playwright step log and the invoke-order log below.
test.use({ actionTimeout: 15_000, trace: "off" });

/** One renderer call to the gateway's invoke route: command name and timing only. */
interface InvokeEvent {
  ms: number;
  event: "sent" | "done" | "failed";
  command: string;
}

/** The newest invoke events a failure attachment keeps. */
const MAX_INVOKE_EVENTS = 2_000;
let invokeEvents: InvokeEvent[] = [];

test.beforeEach(async ({ page }) => {
  // The order in which the renderer sent and settled its invoke requests,
  // including ones a test intercepts. It is what a trace would have shown
  // for a request-ordering failure. Arguments are never recorded.
  const started = Date.now();
  const events: InvokeEvent[] = [];
  invokeEvents = events;
  const record = (request: Request, event: InvokeEvent["event"]) => {
    if (!request.url().includes("/__orkestrator/invoke")) return;
    let command = "unknown";
    try {
      command = String(invokeRequestBody(request)?.command ?? "unknown");
    } catch {
      // Not JSON; keep the placeholder.
    }
    events.push({ ms: Date.now() - started, event, command });
    if (events.length > MAX_INVOKE_EVENTS) events.shift();
  };
  page.on("request", (request) => record(request, "sent"));
  page.on("requestfinished", (request) => record(request, "done"));
  page.on("requestfailed", (request) => record(request, "failed"));
  await acknowledgeDockerReachabilityWarning(page);
});

test.afterEach(async () => {
  const testInfo = test.info();
  if (testInfo.status === testInfo.expectedStatus) return;
  await testInfo.attach("invoke-order", {
    body: JSON.stringify(invokeEvents, null, 1),
    contentType: "application/json",
  });
});

/** The phone layout's tools trigger, found by CSS so an open modal does not hide it. */
const MOBILE_TOOLS_TRIGGER = 'button[aria-label="Open tools"]';

/**
 * `text` in a message of the connected conversation. While a session reconnects,
 * the transcript shows its saved rows locked (`inert`), each beside a screen-reader
 * copy of its text, so a plain text lookup matches twice until the live rows
 * replace them.
 */
function liveMessageText(page: Page, text: string) {
  return page
    .getByTestId("transcript-region")
    .locator('[data-transcript-item="message"]:not([inert] *)')
    .getByText(text, { exact: true });
}

async function openDesignFixture(page: Page, environmentName: string) {
  const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";
  const status = JSON.parse(
    spawnSync("mise", ["run", "dev:status", "--profile", profile, "--json"], { encoding: "utf8" })
      .stdout,
  );
  expect(status.status).toBe("ready");
  const login = JSON.parse(
    spawnSync("mise", ["run", "dev:login", "--profile", profile, "--json"], { encoding: "utf8" })
      .stdout,
  );
  // This credential-free fixture exercises design I/O, not host Claude login.
  // Keep unrelated host-tool onboarding independent of the machine's PATH.
  await page.route("**/__orkestrator/invoke", async (route) => {
    const request = invokeRequestBody(route.request());
    if (request?.command === "check_claude_cli") await route.fulfill({ json: { result: false } });
    else await route.continue();
  });
  await page.goto(login.loginUrl);
  const invoke = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    const response = await page.request.post(
      new URL("/__orkestrator/invoke", status.browserUrl).href,
      { data: { command, args } },
    );
    expect(response.ok(), command).toBe(true);
    return (await response.json()).result;
  };
  const projects =
    await invoke<Array<{ id: string; name: string; localPath: string }>>("get_projects");
  const project = projects.find((project) => project.localPath === status.testProject)!;
  expect(project).toBeTruthy();
  const env = await invoke<{ id: string; name: string }>("create_environment", {
    projectId: project.id,
    name: environmentName,
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  return { invoke, project, env };
}

test("real gateway saves a design and rehydrates another client's edits", async ({ page }) => {
  // Four real reloads plus the initial navigation. On a contended host
  // the fourth reload alone started 114 s into the 120 s suite default.
  // Keep each action and assertion bounded independently.
  test.setTimeout(240_000);
  const { invoke, project, env } = await openDesignFixture(page, "design-canvas-smoke");
  try {
    await invoke("start_environment", { environmentId: env.id });
    const action = <T>(action: string, input: Record<string, unknown>) =>
      invoke<T>("design_action", { environmentId: env.id, action, input });
    const canvas = await action<DesignCanvas>("create_canvas", { name: "Gateway design" });
    const { frame } = await action<{ frame: DesignFrame }>("create_frame", {
      canvasId: canvas.id,
      expectedRevision: 1,
      name: "Screen",
      x: 0,
      y: 0,
      width: 480,
      height: 320,
      html: "<h1 id='title'>Shared design</h1>",
    });
    // Designs are .orkdes files in the repository: save one, then open it from the file tree.
    const exportPath = `designs/gateway-design-${canvas.id.replaceAll("-", "").slice(0, 8)}.orkdes`;
    await invoke("design_export_save", {
      environmentId: env.id,
      canvasId: canvas.id,
      relativePath: exportPath,
      revision: 2,
    });
    await page.reload();
    await ensureProjectExpanded(page, project.name);
    await page.getByText(env.name, { exact: true }).first().click();
    await page.getByRole("button", { name: "Show file panel", exact: true }).click();
    // The panel starts on Changes; explicitly select the tree before routing.
    await page.getByRole("tab", { name: "All files", exact: true }).click();
    await page.getByRole("button", { name: "designs", exact: true }).click();
    await page.getByRole("button", { name: exportPath.split("/")[1]!, exact: true }).click();

    const embedded = page.frameLocator('iframe[title="Screen"]');
    await expect(embedded.getByRole("heading")).toHaveText("Shared design");
    // Links rehydrate through the real gateway. An unsent conversation must
    // never offer an endpoint action that requires a saved resume identity.
    const linkConversation = async (tabId: string, label: string, sessionId?: string) => {
      const result = await invoke<{ ok: true; value: { id: string } }>("design_session_link", {
        environmentId: env.id,
        canvasId: canvas.id,
        link: { tabId, label, sessionId, platform: "codex", role: "design" },
      });
      expect(result.ok).toBe(true);
      return result.value;
    };
    const unsent = await linkConversation("unsent-design-tab", "Unsent design chat");
    const savedLink = await linkConversation(
      "closed-design-tab",
      "Saved design chat",
      "saved-thread",
    );
    expect(
      await invoke("design_session_resume", {
        environmentId: env.id,
        canvasId: canvas.id,
        linkId: unsent.id,
        expectedTabId: "unsent-design-tab",
        tabId: "must-not-open",
      }),
    ).toMatchObject({ ok: false, failure: { code: "invalid-input" } });
    await page.reload();
    await ensureProjectExpanded(page, project.name);
    await page.getByText(env.name, { exact: true }).first().click();
    await expect(embedded.getByRole("heading")).toHaveText("Shared design");
    await page.getByRole("button", { name: "Ask agent about the selection" }).click();
    const agentDialog = page.getByRole("dialog", { name: "Ask agent about this design" });
    await expect(agentDialog.getByTestId(`design-link-${unsent.id}`)).toContainText(
      "Closed — no conversation to resume",
    );
    await expect(
      agentDialog.getByRole("button", { name: "Resume Unsent design chat" }),
    ).toHaveCount(0);
    await expect(
      agentDialog.getByRole("button", { name: "Resume Saved design chat" }),
    ).toBeVisible();
    await agentDialog.getByRole("button", { name: "Close", exact: true }).click();
    const unsupportedCheck = async (route: import("@playwright/test").Route) => {
      if (invokeRequestBody(route.request())?.command === "design_session_link_states")
        await route.fulfill({
          status: 500,
          json: { error: "Unknown backend command: design_session_link_states" },
        });
      else await route.fallback();
    };
    await page.route("**/__orkestrator/invoke", unsupportedCheck);
    await page.getByRole("button", { name: "Ask agent about the selection" }).click();
    await expect(agentDialog.getByTestId(`design-link-${savedLink.id}`)).toContainText(
      "Closed — conversation ended",
    );
    await expect(agentDialog.getByRole("button", { name: "Resume Saved design chat" })).toHaveCount(
      0,
    );
    await agentDialog.getByRole("button", { name: "Close", exact: true }).click();
    await page.unroute("**/__orkestrator/invoke", unsupportedCheck);
    for (const link of [unsent, savedLink])
      await invoke("design_session_unlink", {
        environmentId: env.id,
        canvasId: canvas.id,
        linkId: link.id,
      });
    // Save as remembers the file the design was opened from.
    await page.getByRole("button", { name: "Export design to repository" }).click();
    const exportDialog = page.getByRole("dialog", { name: "Export design to repository" });
    await expect(exportDialog.getByLabel("Folder")).toHaveValue("designs");
    await expect(exportDialog.getByText(`${exportPath} is your previous export`)).toBeVisible();
    // Hold the real preview request to check the reserved layout and disabled controls.
    await exportDialog.getByLabel("File name").fill("preview.orkdes");
    await expect(
      exportDialog.getByText("New file: designs/preview.orkdes will be created."),
    ).toBeVisible();
    const revisionLabel = exportDialog.getByText("Exports committed revision 2.");
    const settledY = (await revisionLabel.boundingBox())!.y;
    let releasePreview!: () => void;
    const heldPreview = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    const holdPreview = async (route: import("@playwright/test").Route) => {
      if (invokeRequestBody(route.request())?.command === "design_export_preview")
        await heldPreview;
      await route.fallback();
    };
    await page.route("**/__orkestrator/invoke", holdPreview);
    try {
      await exportDialog.getByLabel("File name").fill("next.orkdes");
      const loading = exportDialog.getByText("Checking designs/next.orkdes…");
      await expect(loading).toBeVisible();
      const previewLayout = await loading.evaluate((node) => ({
        height: node.parentElement!.getBoundingClientRect().height,
        lineHeight: parseFloat(getComputedStyle(node).lineHeight),
      }));
      expect(previewLayout.height).toBeGreaterThanOrEqual(previewLayout.lineHeight * 2);
      expect((await revisionLabel.boundingBox())!.y).toBe(settledY);
      await expect(
        exportDialog.getByRole("button", { name: "Export revision 2", exact: true }),
      ).toBeDisabled();
    } finally {
      releasePreview();
      await page.unroute("**/__orkestrator/invoke", holdPreview);
    }
    await expect(
      exportDialog.getByText("New file: designs/next.orkdes will be created."),
    ).toBeVisible();
    await expect(
      exportDialog.getByRole("button", { name: "Export revision 2", exact: true }),
    ).toBeEnabled();
    await page.setViewportSize({ width: 390, height: 844 });
    // The open dialog survives the swap to the phone layout. Wait for that
    // layout (by CSS: the modal dialog hides the rest of the page from roles)
    // so the bounds are measured after it, not before.
    await expect(page.locator(MOBILE_TOOLS_TRIGGER)).toBeVisible();
    await expect(exportDialog).toBeVisible();
    const exportBounds = (await exportDialog.boundingBox())!;
    expect(exportBounds.x).toBeGreaterThanOrEqual(0);
    expect(exportBounds.x + exportBounds.width).toBeLessThanOrEqual(390);
    await page.setViewportSize({ width: 1440, height: 900 });
    await exportDialog.getByRole("button", { name: "Cancel" }).click();
    const environment = await invoke<{ worktreePath: string }>("get_environment", {
      environmentId: env.id,
    });
    const saved = await invoke<{ content: string }>("read_local_file", {
      worktreePath: environment.worktreePath,
      filePath: exportPath,
    });
    expect(JSON.parse(saved.content)).toMatchObject({
      id: canvas.id,
      format: "orkdes",
      revision: 2,
    });
    // Path shapes rejected by design validation remain available in the editor.
    const textPaths = [
      "UPPER.ORKDES",
      "has space.orkdes",
      "a".repeat(102) + ".orkdes",
      ".private/hidden.orkdes",
      "b".repeat(65) + "/overlong.orkdes",
      "d1/d2/d3/d4/d5/d6/d7/d8/deep.orkdes",
    ];
    for (const filePath of textPaths) {
      await invoke("write_local_file", {
        worktreePath: environment.worktreePath,
        filePath,
        base64Data: Buffer.from("plain text fallback").toString("base64"),
      });
    }
    await page.reload();
    await ensureProjectExpanded(page, project.name);
    await page.getByText(env.name, { exact: true }).first().click();
    await page.getByRole("button", { name: "Show file panel", exact: true }).click();
    await page.getByRole("tab", { name: "All files", exact: true }).click();
    for (const filePath of textPaths) {
      const segments = filePath.split("/");
      const name = segments.pop()!;
      for (const folder of segments)
        await page.getByRole("button", { name: folder, exact: true }).click();
      await page.getByRole("button", { name, exact: true }).click();
      // The renderer writes the layout as soon as the tab opens, but the write
      // is a backend round trip a loaded host can hold past the 5 s default
      // (case 0380). Waiting for the saved layout is the signal; the bound is a
      // hang watchdog.
      await expect
        .poll(
          async () => JSON.stringify(await invoke("get_pane_layout", { environmentId: env.id })),
          { timeout: 30_000 },
        )
        .toContain(`"filePath":"${filePath}"`);
      await page.getByRole("button", { name: `Close ${name}`, exact: true }).click();
    }
    // Return to the design after editing other tabs and reconcile missed updates.
    // A design tab is titled with its design's name (`DraggableTab`), so this
    // one reads "Gateway design N"; "Design N" is only the unnamed fallback.
    await page
      .getByRole("tablist", { name: "Environment tabs" })
      .getByRole("tab", { name: /^Gateway design\b/ })
      .click();
    await action("replace_frame_html", {
      canvasId: canvas.id,
      frameId: frame.id,
      expectedRevision: 1,
      html: "<h1 id='title'>Updated by another client</h1>",
    });
    await expect(embedded.getByRole("heading")).toHaveText("Updated by another client");
    await page.getByRole("button", { name: "Undo design change" }).click();
    await expect(embedded.getByRole("heading")).toHaveText("Shared design");
    await page.getByRole("button", { name: "Redo design change" }).click();
    await expect(embedded.getByRole("heading")).toHaveText("Updated by another client");
    await page.reload();
    await ensureProjectExpanded(page, project.name);
    await page.getByText(env.name, { exact: true }).first().click();
    await expect(embedded.getByRole("heading")).toHaveText("Updated by another client");
    const layout = await invoke<{ root: unknown }>("get_pane_layout", { environmentId: env.id });
    const serialized = JSON.stringify(layout.root);
    expect(serialized).toContain(canvas.id);
    expect(serialized).not.toContain("<h1");
  } finally {
    await invoke("stop_environment", { environmentId: env.id }).catch(() => undefined);
    await invoke("delete_environment", { environmentId: env.id }).catch(() => undefined);
  }
});

test("a guided design keeps the brief in its transcript across reload", async ({
  page,
}, testInfo) => {
  const { invoke, project, env } = await openDesignFixture(page, "design-guided-smoke");
  try {
    await invoke("start_environment", { environmentId: env.id });
    await page.reload();
    await ensureProjectExpanded(page, project.name);
    await page.getByText(env.name, { exact: true }).first().click();
    await page.getByRole("button", { name: "New design workspace" }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("Guided design");
    await page.getByRole("combobox", { name: "Design agent", exact: true }).click();
    await page.getByRole("option", { name: "Codex", exact: true }).click();
    await page.getByRole("textbox", { name: "Design brief" }).fill("Mock up the sidebar");
    await page.getByRole("button", { name: "Create design workspace", exact: true }).click();
    await expect(page.getByText("Guided design", { exact: true })).toBeVisible();
    await expect(
      page.getByText("A blank canvas for your next idea", { exact: true }),
    ).toBeVisible();
    // The brief is the conversation's first message. Look for it in the
    // transcript: the docked agent panel's header shows the conversation's
    // title, which a session titled from its first prompt also sets to the
    // brief once the title arrives.
    const brief = liveMessageText(page, "Mock up the sidebar");
    await expect(brief).toBeVisible();
    await expect(
      page.getByText("Use the orkestrator-design MCP server", { exact: false }),
    ).toHaveCount(0);
    await page.reload();
    await ensureProjectExpanded(page, project.name);
    await page.getByText(env.name, { exact: true }).first().click();
    await expect(brief).toBeVisible();
    await expect(
      page.getByText("Use the orkestrator-design MCP server", { exact: false }),
    ).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("design-workspace.png") });
  } finally {
    await invoke("stop_environment", { environmentId: env.id }).catch(() => undefined);
    await invoke("delete_environment", { environmentId: env.id }).catch(() => undefined);
  }
});

test("macOS Control+0 reveals the last tab at 50% app zoom without resetting a design", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
  });
  const { invoke, project, env } = await openDesignFixture(page, "design-tab-shortcuts");
  const strip = page.getByRole("tablist", { name: "Environment tabs" });
  const design = strip.getByRole("tab", { name: /^Shortcut design/ });
  const last = strip.getByRole("tab", { name: /^Last browser tab/ });
  const lastLabel = last.getByText(`Last browser tab ${MAX_TABS_PER_ENVIRONMENT}`, { exact: true });
  const appZoom = () => page.evaluate(() => getComputedStyle(document.documentElement).zoom);
  const selectEnvironment = async () => {
    await ensureProjectExpanded(page, project.name);
    await page.getByText(env.name, { exact: true }).first().click();
  };
  try {
    await invoke("start_environment", { environmentId: env.id });
    const canvas = await invoke<DesignCanvas>("design_action", {
      environmentId: env.id,
      action: "create_canvas",
      input: { name: "Shortcut design" },
    });
    const previous = await invoke<{ revision: number } | null>("get_pane_layout", {
      environmentId: env.id,
    });
    await invoke("save_pane_layout", {
      environmentId: env.id,
      expectedRevision: previous?.revision ?? 0,
      layout: {
        version: PANE_LAYOUT_VERSION,
        containerId: null,
        activePaneId: "pane",
        root: {
          kind: "leaf",
          id: "pane",
          activeTabId: "design",
          tabs: [
            { id: "design", type: "design-canvas", designCanvasData: { canvasId: canvas.id } },
            ...Array.from({ length: MAX_TABS_PER_ENVIRONMENT - 1 }, (_, index) => ({
              id: `browser-${index}`,
              type: "browser",
              displayTitle:
                index === MAX_TABS_PER_ENVIRONMENT - 2
                  ? "Last browser tab"
                  : `Workspace browser tab ${index + 1}`,
              browserData: { url: "" },
            })),
          ],
        },
      },
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.reload();
    await selectEnvironment();
    await expect(design).toHaveAttribute("aria-selected", "true");
    for (let step = 0; step < 5; step++) await page.keyboard.press("Control+-");
    await expect.poll(appZoom).toBe("0.5");
    const canvasZoom = page.getByRole("button", { name: /^Zoom \d+%\. Reset to 100%$/ });
    await page.getByRole("button", { name: "Zoom out", exact: true }).click();
    await expect(canvasZoom).toBeVisible();
    await expect(canvasZoom).not.toHaveAttribute("aria-label", "Zoom 100%. Reset to 100%");
    const zoomBefore = await canvasZoom.getAttribute("aria-label");

    await expect(last).not.toBeInViewport();
    await strip.screenshot({ path: testInfo.outputPath("tab-reveal-desktop-before.png") });
    await page.keyboard.press("Control+0");
    await expect(last).toHaveAttribute("aria-selected", "true");
    await expect(lastLabel).toBeInViewport({ ratio: 0.99 });
    await expect.poll(appZoom).toBe("0.5");
    await strip.screenshot({ path: testInfo.outputPath("tab-reveal-desktop.png") });
    await design.click();
    await expect(canvasZoom).toHaveAttribute("aria-label", zoomBefore!);

    await page.setViewportSize({ width: 640, height: 900 });
    await page.keyboard.press("Control+0");
    await expect(last).toHaveAttribute("aria-selected", "true");
    await strip.evaluate((element) => {
      element.scrollLeft = 0;
    });
    await expect(last).not.toBeInViewport();
    await strip.screenshot({ path: testInfo.outputPath("tab-reveal-narrow-before.png") });
    await page.keyboard.press("Control+0");
    await expect(lastLabel).toBeInViewport({ ratio: 0.99 });
    await strip.screenshot({ path: testInfo.outputPath("tab-reveal-narrow.png") });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.reload();
    await selectEnvironment();
    await expect(last).toHaveAttribute("aria-selected", "true");
    await expect(lastLabel).toBeInViewport({ ratio: 0.99 });
  } finally {
    await invoke("stop_environment", { environmentId: env.id }).catch(() => undefined);
    await invoke("delete_environment", { environmentId: env.id }).catch(() => undefined);
  }
});

test("private canvases survive reload and reopen beside after rename", async ({ page }) => {
  // Three full reloads plus import, two durable closes and a narrow-layout
  // rename exceeded 120 s under load even without the quota setup.
  test.setTimeout(240_000);
  const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";
  const status = JSON.parse(
    spawnSync("mise", ["run", "dev:status", "--profile", profile, "--json"], { encoding: "utf8" })
      .stdout,
  );
  const login = JSON.parse(
    spawnSync("mise", ["run", "dev:login", "--profile", profile, "--json"], { encoding: "utf8" })
      .stdout,
  );
  await page.route("**/__orkestrator/invoke", async (route) => {
    if (invokeRequestBody(route.request())?.command === "check_claude_cli")
      await route.fulfill({ json: { result: false } });
    else await route.continue();
  });
  await page.goto(login.loginUrl);
  const invoke = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    const response = await page.request.post(
      new URL("/__orkestrator/invoke", status.browserUrl).href,
      { data: { command, args } },
    );
    expect(response.ok(), command).toBe(true);
    return (await response.json()).result;
  };
  const projects =
    await invoke<Array<{ id: string; name: string; localPath: string }>>("get_projects");
  const project = projects.find((project) => project.localPath === status.testProject)!;
  const env = await invoke<{ id: string; name: string }>("create_environment", {
    projectId: project.id,
    name: "design-private-smoke",
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  const action = <T>(action: string, input: Record<string, unknown>) =>
    invoke<T>("design_action", { environmentId: env.id, action, input });
  const selectEnvironment = async () => {
    await ensureProjectExpanded(page, project.name);
    await page.getByText(env.name, { exact: true }).first().click();
  };
  // Reload reads the persisted layout. Observe both transitions so a stale
  // pre-open layout cannot satisfy the close check and restore the tab later.
  const closeBeforeReload = async (name: string, canvasId: string, closeName: RegExp) => {
    const hasTab = async () => {
      const layout = await invoke<{ root: unknown } | null>("get_pane_layout", {
        environmentId: env.id,
      });
      return layout ? JSON.stringify(layout.root).includes(`"canvasId":"${canvasId}"`) : null;
    };
    await expect.poll(hasTab, { message: `Saved open tab for ${name}` }).toBe(true);
    await page.getByRole("button", { name: closeName }).click();
    await expect.poll(hasTab, { message: `Saved close for ${name}` }).toBe(false);
  };
  const openLibrary = async () => {
    const tools = page.getByRole("button", { name: "Open tools", exact: true });
    if ((page.viewportSize()?.width ?? 1440) < 768) {
      // The phone layout opens its projects drawer only on a phone-sized first
      // load, so wait for the layout before checking for the drawer.
      await expect(page.locator(MOBILE_TOOLS_TRIGGER)).toBeVisible();
      const closeProjects = page
        .getByRole("button", { name: "Close projects and environments", exact: true })
        .first();
      if (await closeProjects.isVisible()) await closeProjects.click();
      await tools.click();
    }
    await page.getByRole("button", { name: "New design workspace" }).click();
    await page.getByRole("tab", { name: "Saved designs" }).click();
  };
  try {
    await invoke("start_environment", { environmentId: env.id });
    // An existing private record models an upgrade before repository exports.
    const existing = await action<DesignCanvas>("create_canvas", {
      name: "Existing private canvas",
    });
    await page.reload();
    await selectEnvironment();
    await page.getByRole("button", { name: "New design workspace" }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("Private canvas");
    await page.getByRole("combobox", { name: "Design agent", exact: true }).click();
    await page.getByRole("option", { name: "Blank canvas (no agent)", exact: true }).click();
    await page.getByRole("button", { name: "Create blank canvas" }).click();
    await expect(page.getByText("Private canvas", { exact: true })).toBeVisible();
    const privatePage = await invoke<{ value: { entries: Array<{ id: string }> } }>(
      "design_library",
      {
        environmentId: env.id,
        query: { search: "Private canvas" },
      },
    );
    const privateId = privatePage.value.entries.find((entry) => entry.id !== existing.id)!.id;
    await action("create_frame", {
      canvasId: privateId,
      expectedRevision: 1,
      name: "Private screen",
      x: 0,
      y: 0,
      width: 480,
      height: 320,
      html: "<h1>Private changes</h1>",
    });
    await expect(
      page.frameLocator('iframe[title="Private screen"]').getByRole("heading"),
    ).toHaveText("Private changes");
    await closeBeforeReload("Private canvas", privateId, /^Close Private canvas \d+$/);
    await page.reload();
    await selectEnvironment();
    await openLibrary();
    await page.getByRole("button", { name: /^Private canvas/ }).click();
    await page.getByRole("button", { name: "Open beside", exact: true }).click();
    await expect(page.getByText("Private canvas", { exact: true })).toBeVisible();
    await expect(
      page.frameLocator('iframe[title="Private screen"]').getByRole("heading"),
    ).toHaveText("Private changes");
    await page.getByRole("button", { name: /^Close Private canvas \d+$/ }).click();
    await openLibrary();
    await page.getByRole("button", { name: /^Existing private canvas/ }).click();
    await page.getByRole("button", { name: "Open beside", exact: true }).click();
    await expect(page.getByText("Existing private canvas", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /^Close Existing private canvas \d+$/ }).click();
    await page.getByRole("button", { name: "New design workspace" }).click();
    await page.getByRole("tab", { name: "Open design", exact: true }).click();
    const importPath = join(status.testProject, "private-import.orkdes");
    await writeFile(importPath, "{");
    const chooseFile = async () => {
      await page.getByRole("button", { name: "Choose .orkdes file…" }).click();
      const picker = page.getByRole("dialog", { name: "Open design (.orkdes)", exact: true });
      await expect(picker).toBeVisible();
      await picker.getByLabel("Path", { exact: true }).fill(importPath);
      await picker.getByLabel("Path", { exact: true }).press("Enter");
      await expect(picker.getByRole("button", { name: "Select file", exact: true })).toBeEnabled();
      await picker.getByRole("button", { name: "Select file", exact: true }).click();
      await expect(picker).toHaveCount(0);
    };
    await chooseFile();
    await expect(
      page.getByRole("dialog", { name: "Design workspace" }).getByRole("alert"),
    ).toBeVisible();
    await writeFile(importPath, JSON.stringify({ ...existing, name: "Imported private canvas" }));
    await chooseFile();
    await expect(page.getByText("Imported private canvas", { exact: true })).toBeVisible();
    const imported = await invoke<{ value: { entries: Array<{ id: string }> } }>("design_library", {
      environmentId: env.id,
      query: { search: "Imported private canvas" },
    });
    expect(imported.value.entries).toHaveLength(1);
    await closeBeforeReload(
      "Imported private canvas",
      imported.value.entries[0]!.id,
      /^Close Imported private canvas \d+$/,
    );
    await page.reload();
    await selectEnvironment();
    await page.setViewportSize({ width: 720, height: 900 });
    await openLibrary();
    await page.getByRole("searchbox", { name: "Search designs" }).fill("Imported private");
    await page.getByRole("button", { name: /^Imported private canvas/ }).click();
    await page.getByRole("button", { name: "Rename", exact: true }).click();
    await page.getByLabel("New name for Imported private canvas").fill("Imported private renamed");
    await page.getByRole("button", { name: "Save name", exact: true }).click();
    await page.getByRole("button", { name: /^Imported private renamed/ }).click();
    await page.getByRole("button", { name: "Open beside", exact: true }).click();
    await expect(page.getByText("Imported private renamed", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /^Close Imported private renamed \d+$/ }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
  } finally {
    await rm(join(status.testProject, "private-import.orkdes"), { force: true });
    await invoke("stop_environment", { environmentId: env.id }).catch(() => undefined);
    await invoke("delete_environment", { environmentId: env.id }).catch(() => undefined);
  }
});

// Filling the profile-wide quota can require 255 backend writes. Give that
// journey its own fixture, independent of the import and reload sequence.
test("private canvases can be retired to recover quota", async ({ page }) => {
  const { invoke, project, env } = await openDesignFixture(page, "design-quota-smoke");
  try {
    await invoke("start_environment", { environmentId: env.id });
    const action = (action: string, input: Record<string, unknown>) =>
      invoke("design_action", { environmentId: env.id, action, input });
    await action("create_canvas", { name: "Private canvas" });
    await page.reload();
    await ensureProjectExpanded(page, project.name);
    await page.getByText(env.name, { exact: true }).first().click();
    const result = await invoke<{ value: { quota: { live: number; liveLimit: number } } }>(
      "design_library",
      { environmentId: env.id, query: {} },
    );
    for (let i = result.value.quota.live; i < result.value.quota.liveLimit; i++)
      await action("create_canvas", { name: `Quota canvas ${i}` });
    await page.getByRole("button", { name: "New design workspace" }).click();
    await page.getByRole("tab", { name: "Saved designs" }).click();
    await expect(page.getByText(/Design limit reached/)).toBeVisible();
    await page.getByRole("tab", { name: "New design", exact: true }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("Blocked by quota");
    await page.getByRole("combobox", { name: "Design agent", exact: true }).click();
    await page.getByRole("option", { name: "Blank canvas (no agent)", exact: true }).click();
    await page.getByRole("button", { name: "Create blank canvas", exact: true }).click();
    // The launch service returns a generic failure. Check the actual refusal
    // at reservation and confirm the full library contains no new canvas.
    await expect(page.getByRole("alert")).toHaveText(
      "The design launch failed. Check Saved designs.",
    );
    const launches = await invoke<{ operations: unknown[] }>("design_get_launch", {
      environmentId: env.id,
    });
    expect(launches.operations).toContainEqual(
      expect.objectContaining({ state: "failed", stage: "reserve", canvasId: null }),
    );
    const blocked = await invoke<{ value: { entries: unknown[]; quota: { live: number } } }>(
      "design_library",
      { environmentId: env.id, query: { search: "Blocked by quota" } },
    );
    expect(blocked.value.entries).toEqual([]);
    expect(blocked.value.quota.live).toBe(result.value.quota.liveLimit);
    await page.getByRole("tab", { name: "Saved designs", exact: true }).click();
    await page.getByRole("searchbox", { name: "Search designs" }).fill("Private canvas");
    await page.getByRole("button", { name: /^Private canvas/ }).click();
    await page.getByRole("button", { name: "Move to trash", exact: true }).click();
    await page.getByRole("button", { name: "Move to trash", exact: true }).click();
    await expect(page.getByText(/Design limit reached/)).toHaveCount(0);
    await page.getByRole("tab", { name: "New design", exact: true }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("After quota recovery");
    await page.getByRole("combobox", { name: "Design agent", exact: true }).click();
    await page.getByRole("option", { name: "Blank canvas (no agent)", exact: true }).click();
    await page.getByRole("button", { name: "Create blank canvas" }).click();
    await expect(page.getByText("After quota recovery", { exact: true })).toBeVisible();
  } finally {
    await invoke("stop_environment", { environmentId: env.id }).catch(() => undefined);
    await invoke("delete_environment", { environmentId: env.id }).catch(() => undefined);
  }
});

test("an image brief launched from an environment the user left reaches its agent once", async ({
  page,
}) => {
  const { invoke, project, env } = await openDesignFixture(page, "design-brief-inactive");
  const select = async (name: string) => {
    await ensureProjectExpanded(page, project.name);
    await sidebarEnvironmentRow(page, name).click();
  };
  const other = await invoke<{ id: string; name: string }>("create_environment", {
    projectId: project.id,
    name: "design-brief-elsewhere",
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  // The backend owns the launch (`design_launch`): it creates the canvas,
  // queues the brief and links the conversation. Hold the request until the
  // user has left, so all of it happens off screen, and hold the answer until
  // the brief has been delivered, so nothing can depend on the renderer
  // hearing about it.
  const submitted = Promise.withResolvers<string>();
  const left = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const rendererSends: string[] = [];
  await page.route("**/__orkestrator/invoke", async (route) => {
    const request = invokeRequestBody(route.request());
    if (request?.command === "design_launch") {
      submitted.resolve(request.args.requestId);
      await left.promise;
      const response = await route.fetch();
      await delivered.promise;
      await route.fulfill({ response });
      return;
    }
    if (
      request?.command === "dispatch_native_agent_intent" ||
      request?.command === "enqueue_prompt_queue_message"
    )
      rendererSends.push(request.command);
    await route.fallback();
  });
  try {
    await invoke("start_environment", { environmentId: env.id });
    await invoke("start_environment", { environmentId: other.id });
    await page.reload();
    await select(env.name);
    const dialog = page.getByRole("dialog", { name: "Design workspace", exact: true });
    await page.getByRole("button", { name: "New design workspace" }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("Inactive brief");
    await page.getByRole("combobox", { name: "Design agent", exact: true }).click();
    await page.getByRole("option", { name: "Codex", exact: true }).click();
    const brief = page.getByRole("textbox", { name: "Design brief" });
    await brief.fill("Mock up the header");
    await brief.evaluate(async (input) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 8;
      const blob = await new Promise<Blob>((resolve) =>
        canvas.toBlob((blob) => resolve(blob!), "image/png"),
      );
      const data = new DataTransfer();
      data.items.add(new File([blob], "header.png", { type: "image/png" }));
      // Encoding yields to startup dialogs. The paste hook accepts only the
      // focused composer, so restore focus in the same task as this synthetic paste.
      input.focus();
      input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData: data }));
    });
    await expect(page.getByRole("list", { name: "Attached images" }).locator("img")).toHaveCount(1);
    await page.getByRole("button", { name: "Create design workspace", exact: true }).click();
    const requestId = await submitted.promise;
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await select(other.name);
    left.resolve();

    const launch = async () =>
      (
        await invoke<{ operations: DesignLaunchProgress[] }>("design_get_launch", {
          environmentId: env.id,
          requestId,
        })
      ).operations[0];
    await expect
      .poll(launch, { timeout: 60_000 })
      .toMatchObject({ state: "succeeded", agent: "codex", linkId: expect.any(String) });
    const { tabId } = (await launch())!;
    const logicalSessionKey = `env-${env.id}:${tabId}`;
    const briefRows = async () => {
      const projection = await invoke<{
        messages: Array<{ role: string; parts: Array<{ type: string; content: string }> }>;
      } | null>("get_native_agent_projection", {
        environmentId: env.id,
        agent: "codex",
        logicalSessionKey,
      });
      return (projection?.messages ?? []).filter((message) => message.role === "user");
    };
    await expect.poll(async () => (await briefRows()).length, { timeout: 60_000 }).toBe(1);
    const [row] = await briefRows();
    expect(row!.parts.find((part) => part.type === "text")?.content).toContain(
      "Mock up the header",
    );
    // The pasted image was stored in the worktree and went with the brief.
    expect(row!.parts.filter((part) => part.type === "file").map((part) => part.content)).toEqual([
      expect.stringMatching(/\/\.orkestrator\/clipboard\/[^/]+\.png$/),
    ]);
    // Delivered, not merely queued, while its environment was off screen. The
    // agent can show the brief before the backend has recorded its acceptance,
    // so wait for that record; a reservation that never clears still fails.
    await expect
      .poll(async () => {
        const queue = await invoke<{ messages: unknown[]; inFlight?: unknown } | null>(
          "get_prompt_queue",
          { queueKey: `codex\u0000${logicalSessionKey}` },
        );
        return { messages: queue?.messages ?? [], inFlight: queue?.inFlight ?? null };
      })
      .toEqual({ messages: [], inFlight: null });

    // The late answer belongs to a dialog the user closed in an environment
    // they left: it must not open anything over the one on screen.
    const answer = page.waitForResponse(
      (response) =>
        response.url().endsWith("/__orkestrator/invoke") &&
        invokeRequestBody(response.request())?.command === "design_launch",
    );
    delivered.resolve();
    await (await answer).finished();
    // The page has the whole answer. Let it act on it and paint the result, or
    // the checks below could pass before a wrongly opened tab appears.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve))),
        ),
    );
    await expect(sidebarEnvironmentRow(page, other.name)).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("tab", { name: /^Inactive brief/ })).toHaveCount(0);

    await select(env.name);
    await page.getByRole("button", { name: "New design workspace" }).click();
    await dialog.getByRole("button", { name: "Check launch", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    // In the transcript: the docked panel's header can show the same text as
    // the conversation's title (see the guided design above).
    await expect(liveMessageText(page, "Mock up the header")).toBeVisible();
    await expect(
      page.getByText("Use the orkestrator-design MCP server", { exact: false }),
    ).toHaveCount(0);
    expect(await briefRows()).toHaveLength(1);
    expect(rendererSends).toEqual([]);
    const draft = await invoke<{ value: { text: string; attachments: unknown[] } } | null>(
      "get_compose_draft",
      { draftKey: `codex:${env.id}:${encodeURIComponent(logicalSessionKey)}` },
    );
    expect(draft?.value.text ?? "").toBe("");
    expect(draft?.value.attachments ?? []).toEqual([]);

    // Nothing opened in the other environment since, either.
    await select(other.name);
    await expect(sidebarEnvironmentRow(page, other.name)).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("tab", { name: /^Inactive brief/ })).toHaveCount(0);
  } finally {
    left.resolve();
    delivered.resolve();
    for (const target of [env, other]) {
      await invoke("stop_environment", { environmentId: target.id }).catch(() => undefined);
      await invoke("delete_environment", { environmentId: target.id }).catch(() => undefined);
    }
  }
});

test("a blank design opens its agent at capacity and keeps its unsent draft across reload", async ({
  page,
}, testInfo) => {
  const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";
  const status = JSON.parse(
    spawnSync("mise", ["run", "dev:status", "--profile", profile, "--json"], { encoding: "utf8" })
      .stdout,
  );
  const login = JSON.parse(
    spawnSync("mise", ["run", "dev:login", "--profile", profile, "--json"], { encoding: "utf8" })
      .stdout,
  );
  const attemptedSends: string[] = [];
  await page.route("**/__orkestrator/invoke", async (route) => {
    const command = invokeRequestBody(route.request())?.command;
    if (command === "check_claude_cli") await route.fulfill({ json: { result: false } });
    else if (
      command === "dispatch_native_agent_intent" ||
      command === "enqueue_prompt_queue_message"
    ) {
      attemptedSends.push(command);
      await route.abort();
    } else await route.continue();
  });
  await page.goto(login.loginUrl);
  const invoke = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    const response = await page.request.post(
      new URL("/__orkestrator/invoke", status.browserUrl).href,
      { data: { command, args } },
    );
    expect(response.ok(), command).toBe(true);
    return (await response.json()).result;
  };
  const projects =
    await invoke<Array<{ id: string; name: string; localPath: string }>>("get_projects");
  const project = projects.find((candidate) => candidate.localPath === status.testProject)!;
  const env = await invoke<{ id: string; name: string }>("create_environment", {
    projectId: project.id,
    name: "design-draft-reload",
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  const selectEnvironment = async () => {
    await ensureProjectExpanded(page, project.name);
    await page.getByText(env.name, { exact: true }).first().click();
  };

  try {
    await invoke("start_environment", { environmentId: env.id });
    const previous = await invoke<{ revision: number } | null>("get_pane_layout", {
      environmentId: env.id,
    });
    await invoke("save_pane_layout", {
      environmentId: env.id,
      expectedRevision: previous?.revision ?? 0,
      layout: {
        version: PANE_LAYOUT_VERSION,
        containerId: null,
        activePaneId: "pane",
        root: {
          kind: "leaf",
          id: "pane",
          activeTabId: "browser-0",
          tabs: Array.from({ length: MAX_TABS_PER_ENVIRONMENT - 1 }, (_, i) => ({
            id: `browser-${i}`,
            type: "browser",
            browserData: { url: "" },
          })),
        },
      },
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await selectEnvironment();
    await page.getByRole("button", { name: "New design workspace" }).click();
    await page.getByRole("textbox", { name: "Name", exact: true }).fill("Draft design");
    await page.getByRole("combobox", { name: "Design agent", exact: true }).click();
    await page.getByRole("option", { name: "Codex", exact: true }).click();
    await page.getByRole("button", { name: "Create design workspace", exact: true }).click();

    const panel = page.getByRole("region", { name: "Agent panel" });
    const input = panel.getByRole("textbox");
    const chip = panel.getByRole("button", { name: "Remove design context" });
    const strip = page.getByRole("tablist", { name: "Environment tabs" });
    const design = strip.getByRole("tab", { name: /^Draft design/ });
    const popOut = page.getByRole("button", { name: "Open agent in its own tab" });
    await expect(chip).toBeVisible();
    await expect(strip.getByRole("tab")).toHaveCount(MAX_TABS_PER_ENVIRONMENT);
    await popOut.click();
    const capacityMessage = page.getByText("Tab limit reached", { exact: true });
    await expect(capacityMessage).toBeVisible();
    await capacityMessage.locator("xpath=../..").screenshot({
      path: testInfo.outputPath("design-pop-out-at-capacity.png"),
    });
    await expect(design).toHaveAttribute("aria-selected", "true");
    await expect(panel).toBeVisible();
    await expect(input).toHaveAttribute("aria-placeholder", "Message Codex");
    await expect(input).toBeEmpty();
    await input.press("Enter");
    await expect(input).toBeEmpty();
    const tools = panel.getByTestId("session-interaction-tools");
    await expect(panel.getByRole("button", { name: "Add attachment" })).toBeVisible();
    await expect(tools).toHaveCount(1);
    await expect(tools).toBeHidden();
    await panel.screenshot({ path: "output/visual-previews/design-opening-real-desktop.png" });
    const resize = page.getByRole("separator", { name: "Resize agent panel" });
    await resize.press("End");
    await expect(panel.getByRole("button", { name: "Session deliverables" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Record a demonstration" })).toBeVisible();
    await panel.screenshot({ path: "output/visual-previews/design-opening-real-wide.png" });
    await resize.press("Home");

    const draftText = "Keep this design draft";
    await input.fill(draftText);
    let agentTabId: string | undefined;
    await expect
      .poll(async () => {
        const layout = await invoke<{
          root: { tabs: Array<{ id: string; type: string; embeddedIn?: string }> };
        } | null>("get_pane_layout", {
          environmentId: env.id,
        });
        const tabs = layout?.root.tabs ?? [];
        const host = tabs.find((tab) => tab.type === "design-canvas");
        agentTabId = tabs.find(
          (tab) => tab.id.startsWith("design-agent-") && tab.embeddedIn === host?.id,
        )?.id;
        expect(countTabsTowardLimit(tabs)).toBeLessThanOrEqual(MAX_TABS_PER_ENVIRONMENT);
        return agentTabId;
      })
      .toBeTruthy();
    const draftKey = `codex:${env.id}:${encodeURIComponent(`env-${env.id}:${agentTabId}`)}`;
    await expect
      .poll(async () => invoke("get_compose_draft", { draftKey }))
      .toMatchObject({
        value: { text: draftText, annotations: [{ source: "design" }] },
      });

    await page.reload();
    await selectEnvironment();
    await expect(input).toHaveText(draftText);
    await expect(chip).toBeVisible();
    const firstTab = strip.getByRole("tab").first();
    await firstTab.press("Delete");
    await expect(strip.getByRole("tab")).toHaveCount(MAX_TABS_PER_ENVIRONMENT - 1);
    await expect(design).toHaveAttribute("aria-selected", "true");
    await popOut.click();
    await expect(strip.getByRole("tab")).toHaveCount(MAX_TABS_PER_ENVIRONMENT);
    const detached = strip.getByRole("tab", { name: /^Codex \d+ · Design$/, selected: true });
    await expect(detached).toBeInViewport();
    await expect(
      page.getByRole("tabpanel", { name: /^Codex \d+ · Design$/ }).getByRole("textbox"),
    ).toHaveText(draftText);
    await expect(popOut).toBeHidden();
    await strip.screenshot({ path: testInfo.outputPath("design-agent-popped-out.png") });
    expect(attemptedSends).toEqual([]);
  } finally {
    await invoke("stop_environment", { environmentId: env.id }).catch(() => undefined);
    await invoke("delete_environment", { environmentId: env.id }).catch(() => undefined);
  }
});
