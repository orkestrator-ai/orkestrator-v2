import { acknowledgeDockerReachabilityWarning } from "../docker-reachability-warning";
import { ensureProjectExpanded, sidebarEnvironmentRow } from "./sidebar-project";
import { dismissSidebarTooltip } from "./sidebar-tooltip";
import { expect, test, type Page } from "./browser-test";
import type { Locator } from "@playwright/test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { enableExperimentalGraphs } from "./experimental-graphs";
import { invokeRequestBody, invokeResultOf } from "./invoke-request";

/**
 * The read-only Graphs designer against the real backend (item 110): open
 * it from the action bar, view a built-in on the canvas, inspect a node,
 * import JSON (refused, then accepted with compile errors pinned to the
 * canvas), approve a project template, duplicate a built-in, and rehydrate
 * after a reload. Credential-free: no agent runs.
 */

test.use({ actionTimeout: 15_000 });
/**
 * For the first action after a load, and for a view whose code loads when it is
 * first opened: the development server's modules can keep a busy page from
 * drawing for 14 s. The limit the suite gives its other waits.
 */
const LOAD_WAIT_MS = 30_000;
test.beforeEach(async ({ page }) => {
  const withoutClaude = page.getByRole("button", { name: "Continue without Claude", exact: true });
  await page.addLocatorHandler(withoutClaude, (button) => button.click());
  await acknowledgeDockerReachabilityWarning(page);
});

function devJson(command: string, profile: string) {
  return JSON.parse(
    spawnSync("mise", ["run", command, "--profile", profile, "--json"], { encoding: "utf8" })
      .stdout,
  );
}

async function openEnvironment(page: Page, projectName: string, environmentName: string) {
  await ensureProjectExpanded(page, projectName);
  await page.getByText(environmentName, { exact: true }).first().click();
}

/**
 * Clicks a node of the open graph after "Fit View", as a person would who
 * cannot see it. A long graph opens on its start, with later nodes outside the
 * canvas: Playwright then scrolls the canvas to reach one, React Flow scrolls
 * straight back, and on a slow page the click lands on something else (flake
 * 10725). The fitted canvas is scaled, so rounding leaves a node that is wholly
 * in view a hair under a ratio of 1.
 */
async function clickGraphNode(designer: Locator, id: string): Promise<void> {
  await designer.getByRole("button", { name: "Fit View" }).click();
  const node = designer.locator(`.react-flow__node[data-id="${id}"]`);
  await expect(node).toBeInViewport({ ratio: 0.99 });
  await node.click();
}

test("Graphs designer shows built-ins, imports JSON and pins diagnostics", async ({
  page,
}, testInfo) => {
  const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";
  const status = devJson("dev:status", profile);
  expect(status.status).toBe("ready");
  const login = devJson("dev:login", profile);
  await page.route("**/__orkestrator/invoke", async (route) => {
    const request = invokeRequestBody(route.request());
    if (request?.command === "check_claude_cli") await route.fulfill({ json: { result: false } });
    else await route.continue();
  });
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(login.loginUrl);
  const invoke = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    const response = await page.request.post(
      new URL("/__orkestrator/invoke", status.browserUrl).href,
      { data: { command, args } },
    );
    expect(response.ok(), command).toBe(true);
    return (await response.json()).result;
  };
  await enableExperimentalGraphs(invoke);

  const projects =
    await invoke<Array<{ id: string; name: string; localPath: string }>>("get_projects");
  const project = projects.find((candidate) => candidate.localPath === status.testProject)!;
  expect(project).toBeTruthy();

  // A project template in the fixture checkout (never this repository).
  const exported = await invoke<{ text: string }>("graph_template_export", {
    ref: { scope: "builtin", id: "multi-review" },
  });
  const projectTemplate = JSON.parse(exported.text);
  delete projectTemplate.engine;
  projectTemplate.id = "qa-project-review";
  projectTemplate.name = "QA project review";
  // Give fitView a graph wider than the canvas but still above the readable
  // zoom floor, with run inputs and outputs on either side.
  projectTemplate.layout = Object.fromEntries(
    projectTemplate.nodes.map(({ id }: { id: string }, index: number) => [
      id,
      { x: (index % 3) * 280, y: Math.floor(index / 3) * 230 },
    ]),
  );
  const graphsDirectory = join(status.testProject, ".orkestrator", "graphs");
  await mkdir(graphsDirectory, { recursive: true });
  await writeFile(
    join(graphsDirectory, "qa-project-review.graph.json"),
    JSON.stringify(projectTemplate, null, 2),
  );

  const projectPath = ".orkestrator/graphs/qa-project-review.graph.json";
  const revokeProjectTrust = () =>
    invoke("graph_template_trust", {
      projectId: project.id,
      path: projectPath,
      action: "revoke",
    }).catch(() => undefined);
  // An approval left by an earlier run on this profile would start it trusted.
  await revokeProjectTrust();

  const env = await invoke<{ id: string; name: string }>("create_environment", {
    projectId: project.id,
    name: "graphs-designer-smoke",
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  const other = await invoke<{ id: string; name: string }>("create_environment", {
    projectId: project.id,
    name: "graphs-designer-other",
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  const created: string[] = [];
  try {
    await invoke("start_environment", { environmentId: env.id });
    await page.reload();
    await openEnvironment(page, project.name, env.name);

    // Open the designer from the action bar.
    await page.getByRole("button", { name: "Graphs", exact: true }).click();
    const designer = page.locator("[data-graph-designer]");
    await expect(designer).toBeVisible();
    await expect(page.getByText(/^Graphs \d$/)).toBeVisible();
    const library = designer.getByRole("navigation", { name: "Graph templates" });
    const builtIns = library.getByRole("region", { name: "Built-in templates" });
    await expect(builtIns.getByText("Build pipeline", { exact: true })).toBeVisible();
    await expect(library.locator('[data-graph-engine-status="retired"]')).toHaveText(
      "Retired engine",
    );

    // View a built-in: the canvas draws its nodes and loop, and it compiles cleanly.
    await builtIns.getByText("Build pipeline", { exact: true }).click();
    await expect(designer.locator('[data-graph-node-id="review"]')).toBeVisible();
    await expect(designer.locator('[data-graph-loop="rounds"]')).toBeVisible();
    await expect(designer.locator('[data-graph-loop="publication"]')).toBeVisible();
    await expect(designer.locator(".react-flow__edge").first()).toBeAttached();
    await expect(designer.locator("[data-graph-compile-clean]")).toBeVisible();
    await expect(designer.locator("[data-graph-cost]")).toContainText("Sessions");
    await expect(designer.getByRole("button", { name: "Edit as JSON" })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("01-built-in.png") });

    // Inspect a node by click, then move with the keyboard in topological order.
    await clickGraphNode(designer, "review");
    const inspector = designer.locator("[data-graph-inspector]");
    await expect(inspector.getByRole("heading", { name: "Review" })).toBeVisible();
    await expect(inspector.locator("[data-graph-enforcement-matrix]")).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(inspector.getByRole("heading", { name: "Consolidate" })).toBeVisible();
    await expect(designer.locator('.react-flow__node[data-id="consolidate"]')).toBeFocused();

    // Import JSON: refused text shows the guard's errors.
    await designer.getByRole("button", { name: /Import JSON/ }).click();
    const dialog = page.getByRole("dialog", { name: "Import a graph template" });
    await dialog.getByLabel("Template JSON").fill('{"format": "orkestrator.graph"');
    await dialog.getByRole("button", { name: "Import", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("not imported");

    // Valid JSON that does not compile: diagnostics pinned to the loop.
    const pipeline = JSON.parse(
      (
        await invoke<{ text: string }>("graph_template_export", {
          ref: { scope: "builtin", id: "build-pipeline" },
        })
      ).text,
    );
    delete pipeline.engine;
    pipeline.id = "qa-too-many-rounds";
    pipeline.name = "QA too many rounds";
    // Passes the schema guard, fails the compiler: Prepare now wants a decision.
    pipeline.nodes.find((node: { id: string }) => node.id === "prepare").inputs[0].type =
      "decision@1";
    await dialog.getByLabel("Template JSON").fill(JSON.stringify(pipeline));
    await dialog.getByRole("button", { name: "Import", exact: true }).click();
    await expect(dialog).toBeHidden();
    created.push("qa-too-many-rounds");
    await expect(designer.locator("[data-graph-designer-title]")).toHaveText("QA too many rounds");
    const diagnostic = designer
      .locator('[data-graph-diagnostic="edge-type-mismatch"] button')
      .first();
    await expect(diagnostic).toBeVisible();
    await expect(designer.locator(".react-flow__edge.graph-edge-error").first()).toBeAttached();
    await expect(
      designer.locator('[data-graph-node-id="prepare"][data-graph-diagnostics]'),
    ).toBeVisible();
    const edge = designer.locator('.react-flow__edge[data-id="reviewed-prepare"]');
    const edgeLayer = () =>
      edge.evaluate((element) => getComputedStyle(element.closest("svg")!).zIndex);
    const unselectedLayer = await edgeLayer();
    await diagnostic.click();
    await expect(inspector.getByRole("heading", { name: "Edge reviewed-prepare" })).toBeVisible();
    await expect(edge).toHaveClass(/\bselected\b/);
    await expect(edge.locator(".react-flow__edge-path")).toHaveCSS("stroke-width", "3px");
    expect(await edgeLayer()).toBe(unselectedLayer);
    // Selecting the diagnostic brings both ends of the edge into view.
    const canvasBox = (await designer.locator("[data-graph-canvas]").boundingBox())!;
    for (const end of ["reviewed", "prepare"]) {
      await expect
        .poll(async () => {
          const box = await designer.locator(`.react-flow__node[data-id="${end}"]`).boundingBox();
          return (
            box !== null &&
            box.x >= canvasBox.x &&
            box.y >= canvasBox.y &&
            box.x + box.width <= canvasBox.x + canvasBox.width &&
            box.y + box.height <= canvasBox.y + canvasBox.height
          );
        })
        .toBe(true);
    }
    await page.screenshot({ path: testInfo.outputPath("02-imported-diagnostics.png") });

    // The tab and its template come back after a reload (backend snapshots).
    await page.reload();
    await openEnvironment(page, project.name, env.name);
    await expect(designer.locator("[data-graph-designer-title]")).toHaveText("QA too many rounds");
    await expect(
      designer.locator('[data-graph-diagnostic="edge-type-mismatch"]').first(),
    ).toBeVisible();

    // Switching to another environment and back keeps the tab and its template.
    await dismissSidebarTooltip(page, project.name);
    await sidebarEnvironmentRow(page, other.name).click();
    await expect(designer).toBeHidden();
    await dismissSidebarTooltip(page, project.name);
    await sidebarEnvironmentRow(page, env.name).click();
    await expect(designer.locator("[data-graph-designer-title]")).toHaveText("QA too many rounds");

    // Project templates show trust; approving pins the digest shown.
    const projectRows = library.getByRole("region", { name: "Project templates" });
    await expect(projectRows.locator('[data-graph-trust="untrusted"]')).toBeVisible();
    await projectRows.getByRole("button", { name: "Approve" }).click();
    await expect(projectRows.locator('[data-graph-trust="trusted"]')).toBeVisible();
    await page.setViewportSize({ width: 1920, height: 1200 });
    await projectRows.getByText("QA project review", { exact: true }).click();
    await expect(designer.locator("[data-graph-designer-title]")).toHaveText("QA project review");
    const flow = designer.locator(".react-flow");
    const marginPercent = () =>
      flow.evaluate((element) => {
        const canvas = element.getBoundingClientRect();
        const nodes = Array.from(element.querySelectorAll(".react-flow__node"), (node) =>
          node.getBoundingClientRect(),
        );
        return {
          left: ((Math.min(...nodes.map((node) => node.left)) - canvas.left) / canvas.width) * 100,
          right:
            ((canvas.right - Math.max(...nodes.map((node) => node.right))) / canvas.width) * 100,
        };
      });
    await expect(async () => {
      const margins = await marginPercent();
      expect(margins.left).toBeCloseTo(5.4, 0);
      expect(margins.right).toBeCloseTo(5.4, 0);
    }).toPass({ timeout: 10_000 });

    // React Flow's forced mode wins even inside a light-themed ancestor.
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "light";
    });
    await expect(flow).toHaveCSS("color-scheme", "dark");
    const controls = flow.locator(".react-flow__controls");
    await expect(controls).toHaveCSS("margin-left", "15px");
    const nodeBackground = await flow
      .locator("[data-graph-node-id]")
      .first()
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    await expect(controls.locator("button").first()).toHaveCSS("background-color", nodeBackground);
    await page.screenshot({ path: testInfo.outputPath("03-fitted-canvas.png") });

    // Duplicate a built-in into an editable user template.
    await builtIns.getByText("Multi Review", { exact: true }).click();
    await expect(designer.locator("[data-graph-designer-title]")).toHaveText("Multi Review");
    await designer.getByRole("button", { name: /Duplicate/ }).click();
    await expect(designer.locator("[data-graph-designer-title]")).toHaveText("Multi Review (copy)");
    created.push("multi-review-copy");
    await designer.getByRole("button", { name: "Edit as JSON" }).click();
    await expect(designer.locator("[data-graph-json-editor] textarea")).toHaveValue(
      /"format": "orkestrator.graph"/,
    );

    // A narrow viewport stacks the panes and keeps them reachable.
    await page.setViewportSize({ width: 820, height: 1000 });
    await expect(designer.locator("[data-graph-canvas]")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("04-narrow.png") });
  } finally {
    for (const id of created) {
      await invoke("graph_template_delete", { id }).catch(() => undefined);
    }
    await revokeProjectTrust();
    await rm(join(status.testProject, ".orkestrator", "graphs"), { recursive: true, force: true });
    await invoke("stop_environment", { environmentId: env.id }).catch(() => undefined);
    await invoke("delete_environment", { environmentId: env.id }).catch(() => undefined);
    await invoke("delete_environment", { environmentId: other.id }).catch(() => undefined);
  }
});

test("switching graphs off persists across reload and keeps an open designer usable", async ({
  page,
}) => {
  const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";
  const status = devJson("dev:status", profile);
  expect(status.status).toBe("ready");
  const login = devJson("dev:login", profile);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(login.loginUrl);
  const invoke = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    const response = await page.request.post(
      new URL("/__orkestrator/invoke", status.browserUrl).href,
      { data: { command, args } },
    );
    expect(response.ok(), command).toBe(true);
    return (await response.json()).result;
  };
  type Config = { global: Record<string, unknown> };
  const original = await invoke<Config>("get_config");
  await enableExperimentalGraphs(invoke);
  const projects =
    await invoke<Array<{ id: string; name: string; localPath: string }>>("get_projects");
  const project = projects.find((candidate) => candidate.localPath === status.testProject)!;
  expect(project).toBeTruthy();
  const env = await invoke<{ id: string; name: string }>("create_environment", {
    projectId: project.id,
    name: "graphs-switch-off",
    environmentType: "local",
    networkAccessMode: "restricted",
  });
  const ticket = await invoke<{ id: string }>("add_kanban_task", {
    projectId: project.id,
    title: "Graphs switch-off regression",
    description: "Check the graph launch action after loading the saved configuration.",
  });
  const openTicketMenu = async () => {
    await page
      .getByRole("button", { name: new RegExp(`^${project.name}`) })
      .first()
      .click({ timeout: LOAD_WAIT_MS });
    await dismissSidebarTooltip(page, project.name);
    await page.getByRole("tab", { name: "Kanban", exact: true }).click();
    await page
      .getByText("Graphs switch-off regression", { exact: true })
      .hover({ timeout: LOAD_WAIT_MS });
    await page
      .getByRole("button", { name: "Task actions for Graphs switch-off regression", exact: true })
      .click();
    return page.getByRole("menu");
  };
  const openExperimentalSettings = async () => {
    await page.getByRole("button", { name: "Global settings", exact: true }).click();
    await page
      .getByRole("navigation", { name: "Settings sections" })
      .getByRole("button", { name: "Experimental", exact: true })
      .click();
    return page.getByRole("switch", { name: "Enable graphs" });
  };
  try {
    await invoke("start_environment", { environmentId: env.id });
    await page.reload();
    // Establish the positive controls first: neither absence check can pass
    // just because the environment or ticket failed to load.
    const enabledMenu = await openTicketMenu();
    await expect(enabledMenu.getByRole("menuitem", { name: "Run graph…" })).toBeVisible();
    await page.keyboard.press("Escape");
    await openEnvironment(page, project.name, env.name);
    await expect(page.getByRole("button", { name: "Run graph…", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Graphs", exact: true }).click();
    const designer = page.locator("[data-graph-designer]");
    await designer.getByText("Build pipeline", { exact: true }).click();
    await expect(designer.locator('[data-graph-node-id="review"]')).toBeVisible();

    const toggle = await openExperimentalSettings();
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect
      .poll(async () => (await invoke<Config>("get_config")).global.experimentalGraphs)
      .toBe(false);
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
    await expect(page.getByRole("button", { name: "Graphs", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Run graph…", exact: true })).toHaveCount(0);
    // The tab stays mounted and interactive immediately after disabling.
    await clickGraphNode(designer, "review");
    await expect(
      designer
        .locator("[data-graph-inspector]")
        .getByRole("heading", { name: "Review", exact: true }),
    ).toBeVisible();

    // Wait for the renderer's own get_config answer, not merely its default
    // off state during startup, before checking the hidden launch controls. It
    // usually shares a request with the other reads a starting window sends.
    let loaded: Config | undefined;
    const configLoaded = page.waitForResponse(async (response) => {
      loaded ??= await invokeResultOf<Config>(response, "get_config");
      return loaded !== undefined;
    });
    await page.reload();
    await configLoaded;
    expect(loaded?.global.experimentalGraphs).toBe(false);
    await openEnvironment(page, project.name, env.name);
    await expect(designer.locator('[data-graph-node-id="review"]')).toBeVisible();
    await expect(page.getByRole("button", { name: "Graphs", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Run graph…", exact: true })).toHaveCount(0);
    await designer.getByRole("button", { name: /^Build, agent/ }).press("Enter");
    await expect(
      designer
        .locator("[data-graph-inspector]")
        .getByRole("heading", { name: "Build", exact: true }),
    ).toBeVisible();
    const disabledMenu = await openTicketMenu();
    await expect(disabledMenu.getByRole("menuitem", { name: "Run graph…" })).toHaveCount(0);
    await expect(
      disabledMenu.getByRole("menuitem", { name: "Open task", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(await openExperimentalSettings()).not.toBeChecked();
  } finally {
    const current = await invoke<Config>("get_config");
    await invoke("update_global_config", {
      global: {
        ...current.global,
        experimentalGraphs: original.global.experimentalGraphs ?? false,
      },
    });
    await invoke("delete_kanban_task", { taskId: ticket.id }).catch(() => undefined);
    await invoke("stop_environment", { environmentId: env.id }).catch(() => undefined);
    await invoke("delete_environment", { environmentId: env.id }).catch(() => undefined);
  }
});
