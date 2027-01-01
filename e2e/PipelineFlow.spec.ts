import { expect, test, type Page } from "@playwright/test";

type Box = { x: number; y: number; width: number; height: number };

function graph(page: Page) {
  return page.getByRole("tablist", { name: "Build pipeline" });
}

function node(page: Page, title: string) {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return graph(page).getByRole("tab", { name: new RegExp(`^${escaped},`) });
}

async function boxes(page: Page): Promise<Box[]> {
  return graph(page)
    .getByRole("tab")
    .evaluateAll((nodes) =>
      nodes.map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      }),
    );
}

function overlapping(list: Box[]): number {
  let pairs = 0;
  list.forEach((a, i) =>
    list.slice(i + 1).forEach((b) => {
      if (
        a.x < b.x + b.width &&
        b.x < a.x + a.width &&
        a.y < b.y + b.height &&
        b.y < a.y + a.height
      )
        pairs += 1;
    }),
  );
  return pairs;
}

const isWide = (page: Page) => page.viewportSize()!.width >= 960;

test("returns keyboard focus and resets the pipeline error dialog after a live update", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=error-notice&view=build&restore=1");
  const trigger = page.getByRole("button", { name: "View full error" });
  const dialog = page.getByRole("dialog", { name: "Pipeline failed" });

  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  const diagnostic = dialog.getByRole("listitem");
  expect(await diagnostic.textContent()).toBe(
    "Web typecheck failed\n  Exit code: 1\n    Cannot find module",
  );
  await expect(diagnostic).toHaveCSS("white-space", "pre-wrap");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close", exact: true }).last().press("Enter");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  const updateError = (error: string) =>
    page.evaluate(
      (value) => window.orkestrator!.invoke("fixture_update_error", { error: value }),
      error,
    );
  await updateError("Build crashed");
  await expect(page.getByTestId("build-pipeline-error-summary")).toHaveText("Build crashed");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeHidden();

  await updateError("Build restarted.\nA new failure occurred.");
  await expect(trigger).toBeVisible();
  await expect(dialog).toBeHidden();
  await trigger.click();
  await expect(dialog.getByTestId("build-pipeline-error-full")).toContainText(
    "A new failure occurred.",
  );

  await page.reload();
  await expect(page.getByTestId("build-pipeline-error-summary")).toHaveText("Build restarted.");
  await expect(trigger).toBeVisible();
  await expect(dialog).toBeHidden();
});

test("keeps an unbroken pipeline error on one line and offers details when clipped", async ({
  page,
}) => {
  const error = "W".repeat(64);
  await page.goto("/pipeline-flow?scenario=error-notice&unbrokenError");
  const trigger = page.getByRole("button", { name: "View full error" });
  const summary = page.getByTestId("build-pipeline-error-summary");
  await expect(summary).toHaveText(error);

  const readLayout = () =>
    summary.evaluate((element) => {
      const { lineHeight } = getComputedStyle(element);
      return {
        lines: Math.round(element.clientHeight / parseFloat(lineHeight)),
        clipped: element.scrollWidth > element.clientWidth,
      };
    });
  if (isWide(page)) {
    await expect(trigger).toBeHidden();
    expect(await readLayout()).toEqual({ lines: 1, clipped: false });
    await page.setViewportSize({ width: 390, height: 844 });
  }
  await expect(trigger).toBeVisible();
  expect(await readLayout()).toEqual({ lines: 1, clipped: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Pipeline failed" });
  await expect(dialog.getByTestId("build-pipeline-error-full")).toHaveText(error);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(trigger).toBeHidden();
  expect(await readLayout()).toEqual({ lines: 1, clipped: false });
});

/** Each face row's name, text and box, top to bottom, plus whether the title is cut short. */
async function face(page: Page, title: string) {
  return node(page, title).evaluate((element) => {
    const titleElement = element.querySelector<HTMLElement>("[data-flow-node-title]")!;
    return {
      box: element.getBoundingClientRect().toJSON() as Box,
      rows: [...element.querySelectorAll<HTMLElement>("[data-flow-node-row]")].map((row) => ({
        name: row.getAttribute("data-flow-node-row")!,
        text: row.textContent ?? "",
        box: row.getBoundingClientRect().toJSON() as Box,
      })),
      titleTruncated: titleElement.scrollWidth > titleElement.clientWidth,
    };
  });
}

/**
 * Every edge leaves a node's right edge and enters another's left edge at
 * the node's vertical centre, so a taller node still meets its edges square.
 */
async function edgeEndsMeetNodeCentres(page: Page): Promise<string[]> {
  return graph(page).evaluate((canvas) => {
    const origin = canvas.getBoundingClientRect();
    const rects = [...canvas.querySelectorAll<HTMLElement>('[role="tab"]')].map((element) => {
      const box = element.getBoundingClientRect();
      return {
        left: box.left - origin.left,
        right: box.right - origin.left,
        centre: box.top - origin.top + box.height / 2,
      };
    });
    const misses: string[] = [];
    for (const path of canvas.querySelectorAll<SVGPathElement>("path[data-flow-edge]")) {
      const numbers = (path.getAttribute("d") ?? "").match(/-?\d+(\.\d+)?/g)!.map(Number);
      const [x1, y1] = numbers;
      const [x2, y2] = numbers.slice(-2);
      const near = (a: number, b: number) => Math.abs(a - b) <= 1;
      if (!rects.some((rect) => near(rect.right, x1!) && near(rect.centre, y1!)))
        misses.push(`${path.dataset.flowEdge} start`);
      if (!rects.some((rect) => near(rect.left, x2!) && near(rect.centre, y2!)))
        misses.push(`${path.dataset.flowEdge} end`);
    }
    return misses;
  });
}

test("draws the pipeline left to right, with definite steps ahead and faded", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=fanout");
  await expect(graph(page).getByRole("tab")).toHaveCount(13);
  expect(overlapping(await boxes(page))).toBe(0);
  const layout = await page.locator("[data-flow-layout]").getAttribute("data-flow-layout");
  expect(layout).toBe(isWide(page) ? "graph" : "stacked");
  // Ticket and Setup first; Verify, PR and PR status ahead as placeholders.
  const titles = await graph(page)
    .getByRole("tab")
    .evaluateAll((nodes) =>
      nodes.map((element) => element.getAttribute("aria-label")!.split(",")[0]),
    );
  expect(titles).toEqual([
    "Ticket",
    "Setup",
    "Build",
    "Prepare",
    "Reviewer 1",
    "Reviewer 2",
    "Reviewer 3",
    "Reviewer 4",
    "Consolidation",
    "Verify",
    "PR",
    "PR status",
    "Notes",
  ]);
  for (const title of ["Consolidation", "Verify", "PR", "PR status", "Notes"]) {
    await expect(node(page, title)).toHaveAttribute("data-flow-placeholder", "");
  }
  // Address and Fix only sometimes run, so nothing stands for them ahead.
  await expect(
    graph(page).locator('[data-flow-node="address"], [data-flow-node="fix"]'),
  ).toHaveCount(0);
  await expect(node(page, "Reviewer 1")).not.toHaveAttribute("data-flow-placeholder", "");
});

test("the Ticket labels its start separately from runtime and retains it after reload", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=loops");
  const ticket = node(page, "Ticket");
  const start = ticket.locator('time[data-flow-node-row="start"]');
  await expect(start).toHaveText(/^Started /);
  const text = await start.textContent();
  await expect(ticket).toHaveAccessibleName(`Ticket, Started with, ${text}`);
  await expect(ticket.locator('[data-flow-node-row="runtime"]')).toHaveCount(0);
  expect((await face(page, "Ticket")).rows.map((row) => row.name)).toEqual([
    "title",
    "detail",
    "start",
  ]);
  expect(overlapping(await boxes(page))).toBe(0);
  if (isWide(page)) expect(await edgeEndsMeetNodeCentres(page)).toEqual([]);
  await page.reload();
  await expect(start).toHaveText(text!);
  await expect(ticket).toHaveAccessibleName(`Ticket, Started with, ${text}`);
});

test("shows the reviewer fan-out as Multi Review does", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=fanout");
  await expect(node(page, "Reviewer 1")).toHaveAttribute("data-flow-state", "running");
  await expect(node(page, "Reviewer 3")).toContainText("queued · #1 of 1");
  await expect(node(page, "Reviewer 4")).toContainText("starting");
  const failed = node(page, "Reviewer 2");
  await expect(failed).toHaveAttribute("data-flow-state", "failed");
  // The first line of the error on the node; the whole text in its tooltip.
  await expect(failed.locator("[data-flow-node-error]")).toHaveText(
    "Reviewer process exited with code 137",
  );
  await expect(failed).toHaveAccessibleDescription(
    "Reviewer process exited with code 137 Out of memory while reading the package",
  );
  await failed.hover();
  await expect(page.getByTestId("pipeline-node-error-tooltip")).toContainText(
    "Out of memory while reading the package",
  );
  await expect(node(page, "Reviewer 1")).toContainText("claude · Opus");
  if (isWide(page)) {
    await expect(page.locator('path[data-flow-edge][data-edge-state="active"]')).toHaveCount(1);
  }
});

test("unrolls repeated passes to the right instead of looping back", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=loops");
  const titles = await graph(page)
    .getByRole("tab")
    .evaluateAll((nodes) =>
      nodes.map((element) => element.getAttribute("aria-label")!.split(",")[0]),
    );
  expect(titles).toEqual([
    "Ticket",
    "Setup",
    "Build",
    "Review",
    "Address Findings",
    "Verify",
    "Rework",
    "Review 2",
    "Verify 2",
    "PR",
    "Resolve conflicts",
    "PR status",
    "Notes",
  ]);
  const list = await boxes(page);
  expect(overlapping(list)).toBe(0);
  for (let index = 1; index < list.length; index += 1) {
    if (isWide(page)) expect(list[index]!.x).toBeGreaterThan(list[index - 1]!.x);
    else expect(list[index]!.y).toBeGreaterThan(list[index - 1]!.y);
  }
  // A finished pipeline has nothing ahead.
  await expect(graph(page).locator("[data-flow-placeholder]")).toHaveCount(0);
  // Review shows its issue counts.
  await expect(node(page, "Review")).toContainText("2");
});

test("selects the running step on arrival and a node on a click", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=fanout");
  await expect(node(page, "Reviewer 1")).toHaveAttribute("aria-selected", "true");
  const inspector = page.getByTestId("pipeline-inspector");
  await expect(inspector).toContainText("Transcript of rev-1.");
  await node(page, "Build").click();
  await expect(node(page, "Build")).toHaveAttribute("aria-selected", "true");
  await expect(inspector).toHaveAttribute(
    "aria-labelledby",
    (await node(page, "Build").getAttribute("id"))!,
  );
  await expect(inspector).toContainText("Transcript of build.");
  // Messages go to the running stage only.
  await expect(page.getByRole("textbox", { name: "Send a message to the agent" })).toHaveCount(0);
});

test("a long press on the Build title lets a single tap open its session", async ({
  page,
  context,
  browserName,
}, testInfo) => {
  test.skip(
    browserName !== "chromium" || testInfo.project.name !== "mobile-chromium",
    "Requires Chromium touch input",
  );
  await page.goto("/pipeline-flow?scenario=fanout");
  const title = node(page, "Build").locator("[data-flow-node-title]");
  await expect(node(page, "Build")).toHaveCSS("user-select", "none");
  // The report came from an iPhone, and no WebKit engine runs here. Chromium
  // drops the WebKit-only declarations from computed style, so check that the
  // stylesheet still ships the ones Safari reads.
  const css = await page.evaluate(async () => {
    const texts = await Promise.all(
      Array.from(document.styleSheets, async (sheet) =>
        sheet.href ? (await fetch(sheet.href)).text() : (sheet.ownerNode?.textContent ?? ""),
      ),
    );
    return texts.join("\n");
  });
  expect(css).toMatch(/\.select-none\s*\{[^}]*-webkit-user-select:\s*none/);
  expect(css).toMatch(/-webkit-touch-callout\\:none\\\]\s*\{[^}]*-webkit-touch-callout:\s*none/);
  await expect(node(page, "Build")).toHaveClass(/\[-webkit-touch-callout:none\]/);
  await title.evaluate((element) => element.scrollIntoView({ block: "center" }));
  const box = (await title.boundingBox())!;
  const cdp = await context.newCDPSession(page);
  const open = page.getByRole("menuitem", { name: "Open session" });
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
    });
    await expect(open).toBeVisible();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");
    await open.tap();
    await expect(page.getByRole("menu")).toBeHidden();
    expect(await page.evaluate(() => window.__openedTabs)).toMatchObject([
      { options: { resumeSessionId: "build-session", requireExistingResumeSession: true } },
    ]);
  } finally {
    await cdp.detach();
  }
});

test("double-clicking a step opens its session in a tab of its own", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=fanout");
  await node(page, "Build").dblclick();
  const opened = await page.evaluate(() => window.__openedTabs);
  expect(opened).toHaveLength(1);
  expect(opened![0]!.options).toMatchObject({
    resumeSessionId: "build-session",
    requireExistingResumeSession: true,
  });
});

test("shows the ticket the pipeline started with, never the prompt", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=fanout");
  await node(page, "Ticket").click();
  const ticket = page.getByTestId("pipeline-ticket");
  await expect(ticket.getByRole("heading", { name: "Build pipeline flow graph" })).toBeVisible();
  await expect(ticket.getByRole("region", { name: "Summary" })).toContainText("Multi Review");
  await expect(ticket.getByRole("region", { name: "Summary" }).locator("strong")).toHaveText(
    "Multi Review",
  );
  await expect(ticket.getByRole("region", { name: "Acceptance criteria" })).toContainText(
    "Inspector below",
  );
  await expect(ticket.getByRole("region", { name: /Comments/ })).toContainText("mobile");
  // No images were attached, so that section is left out.
  await expect(ticket.getByRole("region", { name: /Reference images/ })).toHaveCount(0);
  await expect(page.getByText("You are building a feature")).toHaveCount(0);
});

test("the Ticket inspector tiles the ticket's sections and stacks them when narrow", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=ticket-tiles");
  await node(page, "Ticket").click();
  const grid = page.getByTestId("ticket-sections-grid");
  await expect(grid).toBeVisible();
  const tiles = grid.locator("section");
  await expect(tiles).toHaveText([
    /Summary/,
    /Problem/,
    /Context/,
    /Constraints/,
    /Acceptance criteria/,
    /Delivery/,
    /Rollout/,
  ]);
  await expect(page.getByTestId("ticket-delivery-policy")).toHaveText("Push, no PR");
  // The newest Verify's ticks, on the inspector and the node face.
  const criteria = grid.getByTestId("ticket-criterion");
  await expect(criteria).toHaveCount(2);
  await expect(criteria.nth(0)).toHaveAttribute("data-status", "passed");
  await expect(criteria.nth(1)).toHaveAttribute("data-status", "not-checked");
  await expect(criteria.nth(1)).toContainText("Needs a real phone.");
  await expect(page.getByTestId("ticket-criteria-tally")).toHaveText("1/2 passed · 1 not checked");
  await expect(page.getByTestId("pipeline-ticket-verify-round")).toContainText("round 2");
  await expect(node(page, "Ticket")).toContainText("1/2 criteria");
  const layout = await grid.evaluate((element) => ({
    width: element.getBoundingClientRect().width,
    tiles: [...element.querySelectorAll("section")].map((tile) =>
      tile.getBoundingClientRect().toJSON(),
    ) as Box[],
  }));
  const problem = layout.tiles[1]!;
  const context = layout.tiles[2]!;
  // 36rem is the container width at which tiles go side by side.
  if (layout.width >= 576) {
    expect(Math.abs(problem.y - context.y)).toBeLessThan(1);
    expect(context.x).toBeGreaterThan(problem.x);
  } else {
    expect(context.y).toBeGreaterThanOrEqual(problem.y + problem.height);
  }
  for (const tile of layout.tiles) {
    expect(tile.x + tile.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
  }
});

test("an unpublished conflict shows the resolver and the next PR attempt after reload", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=publication-conflict");
  await expect(node(page, "Resolve conflicts")).toHaveAttribute("aria-selected", "true");
  await node(page, "PR").click();
  await expect(page.getByTestId("pipeline-inspector")).toContainText("Transcript of publication.");
  await page.reload();
  await expect(node(page, "PR")).toContainText("Haiku");
  await expect(node(page, "Resolve conflicts")).toContainText("Opus");
  await expect(node(page, "Resolve conflicts")).toHaveAttribute("data-flow-state", "running");
  await expect(node(page, "PR 2")).toHaveAttribute("data-flow-placeholder", "");
  await expect(node(page, "PR 2")).toContainText("Haiku");
  await expect(node(page, "PR status")).toContainText("No pull request yet");
});

test("the PR status node shows the link, its state and CI checks", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=loops");
  const pr = node(page, "PR status");
  await expect(pr).toContainText("acme/app/pull/42");
  await expect(pr.locator("[data-pr-checks]")).toHaveAttribute("data-pr-checks", "failing");
  await expect(pr).toContainText("CI failing · 2/4");
  await pr.click();
  await expect(page.getByTestId("pipeline-pr-state")).toHaveText("Open");
  await expect(page.getByTestId("pipeline-pr-checks")).toHaveText(
    "2 of 4 checks passed · 1 failing · 1 pending",
  );
});

test("one running reviewer stops from its context menu, the rest of the panel carrying on", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=fanout");
  const running = node(page, "Reviewer 1");
  await expect(running).toHaveAttribute("data-flow-state", "running");
  await running.click({ button: "right" });
  const stop = page.getByRole("menuitem", { name: "Stop reviewer" });
  await stop.click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__pipelineCommands?.filter(
          (entry) => entry.command === "stop_build_pipeline_reviewer",
        ),
      ),
    )
    .toHaveLength(1);
  await expect(running).toHaveAttribute("data-flow-state", "cancelled");
  await expect(node(page, "Reviewer 3")).not.toHaveAttribute("data-flow-state", "cancelled");

  // A settled reviewer offers nothing to stop.
  await running.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Open session" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Stop reviewer" })).toHaveCount(0);
});

test("a running reviewer restarts alone from its context menu", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=fanout");
  await node(page, "Reviewer 1").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Restart reviewer" }).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__pipelineCommands?.filter(
          (entry) => entry.command === "restart_build_pipeline_reviewer",
        ),
      ),
    )
    .toEqual([
      {
        command: "restart_build_pipeline_reviewer",
        args: expect.objectContaining({ reviewerId: "r1" }),
      },
    ]);
  // A failed reviewer keeps Retry; a queued one has nothing to restart yet.
  await node(page, "Reviewer 2").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Retry reviewer" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Restart reviewer" })).toHaveCount(0);
});

test("one reviewer of a consolidated pass reruns alone, superseding Consolidation onward", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=reviewer-rerun");
  await expect(node(page, "Consolidation")).toHaveAttribute("data-flow-state", "complete");
  await node(page, "Reviewer 2").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Restart reviewer" }).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__pipelineCommands?.filter(
          (entry) => entry.command === "restart_build_pipeline_reviewer",
        ),
      ),
    )
    .toEqual([
      {
        command: "restart_build_pipeline_reviewer",
        args: expect.objectContaining({ reviewerId: "rerun-rev-2" }),
      },
    ]);
  const assertRerun = async () => {
    // The rerun slot waits in its own panel beside the kept report; the old
    // Consolidation and Address are one previous attempt, and the pass
    // consolidates again after it.
    await expect(node(page, "Reviewer 2")).toHaveAttribute("data-flow-state", "not-started");
    await expect(node(page, "Reviewer 1")).toHaveAttribute("data-flow-state", "complete");
    await expect(node(page, "Previous attempt")).toBeVisible();
    await expect(node(page, "Consolidation")).toHaveAttribute("data-flow-state", "not-started");
    await expect(node(page, "Consolidation 2")).toHaveCount(0);
  };
  await assertRerun();
  // A reload rebuilds the same graph from the stored record.
  await page.goto("/pipeline-flow?scenario=reviewer-rerun&restore=1&view=build");
  await assertRerun();
});

test("a reviewer's focus, findings so far and a moved worktree are shown", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=live-findings");
  await expect(node(page, "Reviewer 1")).toContainText("Focus: Security");
  // A phone shows the notice as a pill until it is opened.
  const stale = page.getByTestId("pipeline-review-stale");
  const stalePill = page.getByRole("button", { name: /^Review may be out of date:/ });
  await expect(stale.or(stalePill)).toBeVisible();
  if (await stalePill.isVisible()) await stalePill.click();
  await expect(stale).toContainText("worktree changed");
  await node(page, "Reviewer 1").click();
  const findings = page.getByTestId("pipeline-reviewer-provisional");
  await expect(findings).toContainText("1 finding reported so far");
  await expect(findings).toContainText("Retry drops the queued message");
});

test("node actions run from the context menu and the inspector", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=fanout");
  await node(page, "Reviewer 2").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Retry reviewer" }).click();
  await expect
    .poll(() => page.evaluate(() => window.__pipelineCommands?.map((entry) => entry.command)))
    .toContain("retry_build_pipeline_reviewer");
  await expect(node(page, "Reviewer 2")).toHaveAttribute("data-flow-state", "not-started");

  await node(page, "Build").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Open session" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Cancel pipeline" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Pause pipeline" }).click();
  await expect
    .poll(() => page.evaluate(() => window.__pipelineCommands?.map((entry) => entry.command)))
    .toContain("pause_build_pipeline");

  await node(page, "Reviewer 1").click();
  await page
    .getByTestId("pipeline-inspector")
    .getByRole("button", { name: "Open review as Multi Review" })
    .click();
  const opened = await page.evaluate(() => window.__openedTabs);
  expect(opened!.at(-1)).toMatchObject({
    type: "multi-review",
    options: { multiReviewId: "flow-pipeline" },
  });
});

test("an expanded previous attempt keeps the live line beside every superseded step", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=rewound-loop");
  await node(page, "Previous attempt").click();
  await page.getByTestId("pipeline-inspector").getByRole("button", { name: "Show steps" }).click();
  // The attempt's own node stays, followed by its steps.
  const superseded = [
    "Previous attempt",
    "Verify · round 1",
    "Rework · round 2",
    "Review · round 2",
    "Verify · round 2",
  ];
  for (const title of superseded) await expect(node(page, title)).toBeVisible();
  if (isWide(page)) {
    // The wide graph routes the live line over the attempt in one bypass edge.
    await expect(
      graph(page).locator('path[data-flow-edge="review->verify-1-rerun"]'),
    ).toBeAttached();
    return;
  }
  // Stacked: each consecutive superseded step draws its own bypass beside it,
  // from the step the restart rewound to, without covering the node.
  const bypasses = page.locator('[data-flow-layout="stacked"] div[data-flow-edge^="bypass-"]');
  await expect(bypasses).toHaveCount(superseded.length);
  for (const [index, title] of superseded.entries()) {
    const nodeBox = (await node(page, title).boundingBox())!;
    const bypass = bypasses.nth(index);
    await expect(bypass).toHaveAttribute("data-flow-source", "review");
    const box = (await bypass.boundingBox())!;
    // Spans the node's height and runs past its right edge.
    expect(box.y).toBeLessThanOrEqual(nodeBox.y);
    expect(box.y + box.height).toBeGreaterThanOrEqual(nodeBox.y + nodeBox.height);
    expect(box.x + box.width).toBeGreaterThan(nodeBox.x + nodeBox.width);
  }
  expect(overlapping(await boxes(page))).toBe(0);
});

test("rewinding code names the dropped commits before it resets anything", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=code-rewind");
  await node(page, "Build").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Prepare package again" }).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__pipelineCommands?.find((entry) => entry.command === "restart_build_pipeline_step"),
      ),
    )
    .toMatchObject({ args: { stageId: "review-package:build" } });

  await node(page, "Build").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rewind code to here…" }).click();
  const dialog = page.getByTestId("pipeline-code-rewind-dialog");
  await expect(dialog.getByTestId("pipeline-code-rewind-commits")).toContainText(
    "fix: address the review",
  );
  await expect(dialog).toContainText("origin/flow already has 2 commits");
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__pipelineCommands?.some((entry) => entry.command === "rewind_build_pipeline_code"),
      ),
    )
    .toBe(false);
  await dialog.getByRole("button", { name: "Drop 2 commits and restart" }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__pipelineCommands?.find((entry) => entry.command === "rewind_build_pipeline_code"),
      ),
    )
    .toMatchObject({ args: { stageId: "build", expectedHead: "c".repeat(40) } });
});

test("collapses the graph so the inspector takes the room", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=fanout");
  const toggle = page.getByRole("button", { name: "Pipeline", exact: true });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("tabpanel", { name: /^Reviewer 1,/ })).toBeVisible();
  const before = (await page.getByTestId("pipeline-inspector").boundingBox())!;
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(graph(page)).toHaveCount(0);
  await expect(page.getByRole("tabpanel", { name: "Reviewer 1", exact: true })).toBeVisible();
  const after = (await page.getByTestId("pipeline-inspector").boundingBox())!;
  expect(after.y).toBeLessThan(before.y);
  await toggle.click();
  await expect(graph(page).getByRole("tab")).toHaveCount(13);
});

test("a new pipeline shows its setup running", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=new");
  await expect(node(page, "Setup")).toHaveAttribute("data-flow-state", "running");
  await expect(node(page, "Setup")).toHaveAttribute("aria-selected", "true");
  await expect(graph(page).locator("[data-flow-placeholder]")).toHaveCount(6);
});

async function openReviewPass(page: Page) {
  await node(page, "Reviewer 1").click();
  await page
    .getByTestId("pipeline-inspector")
    .getByRole("button", { name: "Open review as Multi Review" })
    .click();
  await expect(page.getByTestId("pipeline-review-header")).toBeVisible();
  await expect(node(page, "Build")).toHaveCount(0);
}

test("failed standalone review retains its reason and accessible inspector when collapsed", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=failed-review");
  await openReviewPass(page);
  await node(page, "Consolidation").click();
  const inspector = page.getByTestId("pipeline-inspector");
  await expect(page.getByRole("tabpanel", { name: /^Consolidation,/ })).toBeVisible();
  await expect(inspector).toContainText("Consolidation could not read the review package");
  await expect(inspector.getByRole("button", { name: "Retry failed step" })).toBeEnabled();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByRole("tabpanel", { name: "Consolidation", exact: true })).toBeVisible();
  await expect(inspector).toContainText("Consolidation could not read the review package");
  await expect(inspector.getByRole("button", { name: "Retry failed step" })).toBeEnabled();
});

test("a mounted pipeline-pass tab retains lifecycle controls with its graph collapsed", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=fanout");
  await openReviewPass(page);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(graph(page)).toHaveCount(0);
  const inspector = page.getByTestId("pipeline-inspector");
  await inspector.getByRole("button", { name: "Pause pipeline" }).click();
  await expect(inspector.getByRole("button", { name: "Resume pipeline" })).toBeVisible();
  await expect(inspector.getByRole("button", { name: "Cancel pipeline" })).toBeVisible();
  await inspector.getByRole("button", { name: "Resume pipeline" }).click();
  await expect(inspector.getByRole("button", { name: "Pause pipeline" })).toBeVisible();
  await inspector.getByRole("button", { name: "Cancel pipeline" }).click();
  await expect(inspector.getByRole("button", { name: "Pause pipeline" })).toHaveCount(0);
  await expect(inspector.getByRole("button", { name: "Cancel pipeline" })).toHaveCount(0);
  expect(
    await page.evaluate(() =>
      window.__pipelineCommands
        ?.filter((entry) => /^(pause|resume|cancel)_build_pipeline$/.test(entry.command))
        .map((entry) => entry.command),
    ),
  ).toEqual(["pause_build_pipeline", "resume_build_pipeline", "cancel_build_pipeline"]);
});

test("a review pass rehydrates progress missed while inactive and after reload", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=fanout");
  await openReviewPass(page);
  await page.getByRole("button", { name: "Switch away" }).click();
  await page.getByRole("button", { name: "Finish in background" }).click();
  await page.getByRole("button", { name: "Return to review" }).click();
  await expect(node(page, "Reviewer 1")).toHaveAttribute("data-flow-state", "complete");
  await node(page, "Reviewer 1").click();
  await expect(page.getByTestId("pipeline-inspector")).toContainText("Finished while inactive.");
  expect(
    await page.evaluate(() =>
      window.__pipelineCommands?.some((entry) => entry.command === "get_build_pipeline"),
    ),
  ).toBe(true);
  await page.goto("/pipeline-flow?scenario=fanout&restore=1");
  await page.reload();
  await expect(page.getByTestId("pipeline-review-header")).toBeVisible();
  await expect(node(page, "Reviewer 1")).toHaveAttribute("data-flow-state", "complete");
  await node(page, "Reviewer 1").click();
  await expect(page.getByTestId("pipeline-inspector")).toContainText("Finished while inactive.");
});

test("remote review passes retain their provider session and route controls to the workspace", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=fanout&remote=1");
  await openReviewPass(page);
  await node(page, "Reviewer 2").dblclick();
  expect(await page.evaluate(() => window.__openedTabs?.at(-1))).toMatchObject({
    type: "codex",
    options: {
      resumeSessionId: "remote-rev-2-session",
      requireExistingResumeSession: true,
      isReviewTab: true,
    },
  });
  await page
    .getByTestId("pipeline-inspector")
    .getByRole("button", { name: "Retry reviewer" })
    .click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__pipelineCommands?.filter(
          (entry) => entry.command === "retry_build_pipeline_reviewer",
        ),
      ),
    )
    .toEqual([
      {
        command: "retry_build_pipeline_reviewer",
        args: { pipelineId: "remote-pipeline", reviewerId: "r2" },
      },
    ]);
});

test("ticket references show BMP and SVG images, preview, and the changed indicator", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=images");
  await node(page, "Ticket").click();
  const ticket = page.getByTestId("pipeline-ticket");
  await expect(page.getByTestId("pipeline-ticket-changed")).toBeVisible();
  await expect(ticket.getByRole("img")).toHaveCount(2);
  for (const filename of ["reference.svg", "reference.bmp"]) {
    await ticket.getByRole("button", { name: `Show image ${filename}` }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("img", { name: filename })).toBeVisible();
    await expect
      .poll(() =>
        dialog
          .getByRole("img", { name: filename })
          .evaluate((image) => (image as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
  }
});

/** When the fixture's steps started. The dates are fixed, so real time gives ever longer runs. */
const STEP_STARTED_AT = {
  Build: Date.parse("2026-10-26T09:00:30.000Z"),
  Prepare: Date.parse("2026-10-26T09:10:40.000Z"),
};

/** Holds the page's time `seconds` after a step started. Its timers keep running. */
async function setElapsed(page: Page, step: keyof typeof STEP_STARTED_AT, seconds: number) {
  await page.clock.setFixedTime(STEP_STARTED_AT[step] + seconds * 1_000);
}

test("a running node keeps its whole title above its model and its clock", async ({ page }) => {
  await setElapsed(page, "Build", 12 * 60 + 5);
  await page.goto("/pipeline-flow?scenario=building");
  const build = node(page, "Build");
  await expect(build).toHaveAttribute("data-flow-state", "running");
  await expect(build.getByLabel("Build runtime and token usage")).toHaveText("12m 5s · 48k tokens");
  const { box, rows, titleTruncated } = await face(page, "Build");
  expect(rows.map((row) => row.name)).toEqual(["title", "detail", "runtime"]);
  expect(rows[0]!.text).toBe("Build");
  expect(titleTruncated).toBe(false);
  expect(rows[1]!.text).toBe("claude · Opus · high");
  expect(rows[2]!.text).toBe("12m 5s · 48k tokensrunning");
  // Three rows, top to bottom, inside the node.
  for (const [index, row] of rows.entries()) {
    expect(row.box.y).toBeGreaterThanOrEqual(box.y);
    expect(row.box.y + row.box.height).toBeLessThanOrEqual(box.y + box.height + 0.5);
    if (index > 0) {
      const above = rows[index - 1]!.box;
      expect(row.box.y).toBeGreaterThanOrEqual(above.y + above.height - 0.5);
    }
  }
  // Steps ahead keep two rows, with their badge beside a whole title.
  const verify = await face(page, "Verify");
  expect(verify.rows.map((row) => [row.name, row.text])).toEqual([
    ["title", "Verifyahead"],
    ["detail", "claude · Provider default"],
  ]);
  expect(verify.titleTruncated).toBe(false);
  expect(verify.box.height).toBeLessThan(box.height);
  // Node widths stay one size, whatever the face holds.
  expect(Math.abs(verify.box.width - box.width)).toBeLessThanOrEqual(1);
  expect(overlapping(await boxes(page))).toBe(0);
  if (isWide(page)) expect(await edgeEndsMeetNodeCentres(page)).toEqual([]);
});

test("a running node whose provider has not reported usage shows a dash", async ({ page }) => {
  // Long enough to read in hours and minutes.
  await setElapsed(page, "Build", 1_043 * 60 + 33);
  await page.goto("/pipeline-flow?scenario=building&usage=none");
  const build = node(page, "Build");
  await expect(build.getByLabel("Build runtime and token usage")).toHaveText("17h 23m · —");
  await expect(page.getByText("Tokens pending")).toHaveCount(0);
});

test("a long-turn stage opens with its running task in view beside the wait status", async ({
  page,
}, testInfo) => {
  await page.goto("/pipeline-flow?scenario=building&stageActivity=long-turn");
  const transcript = page.getByTestId("pipeline-inspector").locator("[data-transcript-scroller]");
  // On phones the graph and inspector stack. Reveal the inspector using the
  // outer scroller so the transcript still opens at its own initial offset.
  if (!isWide(page)) await transcript.scrollIntoViewIfNeeded();
  const launch = transcript.getByText("I'll rewrap the timing guide and check its links.");
  const summary = transcript.getByText("Every link now points at the living docs.", {
    exact: false,
  });
  const task = transcript.getByRole("button", { name: /python3 scripts\/rewrap\.py.*Running/ });
  const waiting = transcript.getByText("Claude is waiting on background work…");

  await expect(task).toBeInViewport();
  await expect(waiting).toBeInViewport();
  await expect(task).toHaveCount(1);
  await expect(launch).not.toBeInViewport();
  await expect(summary).toBeInViewport();
  expect((await summary.boundingBox())!.y).toBeLessThan((await task.boundingBox())!.y);
  expect((await task.boundingBox())!.y).toBeLessThan((await waiting.boundingBox())!.y);
  await page.screenshot({
    path: `output/visual-previews/pipeline-long-turn-${testInfo.project.name}.png`,
  });
});

test("finished and running nodes share one face, and edges meet every node's centre", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=loops");
  const build = await face(page, "Build");
  expect(build.rows.map((row) => [row.name, row.text])).toEqual([
    ["title", "Build"],
    ["detail", "claude · Opus"],
    ["runtime", "10m 0s"],
  ]);
  expect(overlapping(await boxes(page))).toBe(0);
  if (isWide(page)) expect(await edgeEndsMeetNodeCentres(page)).toEqual([]);

  await page.goto("/pipeline-flow?scenario=fanout");
  // Reviewers of mixed heights: running and failed ones have a runtime row,
  // queued ones do not.
  const running = await face(page, "Reviewer 1");
  const queued = await face(page, "Reviewer 3");
  expect(running.rows.map((row) => row.name)).toEqual(["title", "detail", "runtime"]);
  expect(queued.rows.map((row) => row.name)).toEqual(["title", "detail"]);
  expect(running.titleTruncated).toBe(false);
  expect(overlapping(await boxes(page))).toBe(0);
  if (isWide(page)) expect(await edgeEndsMeetNodeCentres(page)).toEqual([]);
});

test("running package validation keeps Prepare and its display clock live", async ({ page }) => {
  await setElapsed(page, "Prepare", 12 * 60 + 5);
  await page.goto("/pipeline-flow?scenario=validation");
  const prepare = node(page, "Prepare");
  await expect(prepare).toHaveAttribute("data-flow-state", "running");
  const runtime = prepare.getByLabel("Prepare runtime and token usage");
  await expect(runtime).toHaveText("12m 5s · —");
  // Only the view's own tick can pick up the new time.
  await setElapsed(page, "Prepare", 12 * 60 + 6);
  await expect(runtime).toHaveText("12m 6s · —");
});

test("the zoom level toggles between 100% and the whole pipeline in view", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=loops");
  const controls = page.getByRole("group", { name: "Zoom" });
  const level = page.getByTestId("pipeline-zoom-level");
  const zoomIn = controls.getByRole("button", { name: "Zoom in" });
  while (await zoomIn.isEnabled()) await zoomIn.click();
  await expect(level).toHaveText("200%");
  await level.click();
  await expect(level).toHaveText("100%");
  await expect(level).toHaveAccessibleName("Zoom 100%, fit to view");
  await level.click();
  // The loops graph overflows at 100% in both viewport layouts, so fitting
  // must reduce the scale and offer the reset action.
  await expect
    .poll(async () => Number.parseInt((await level.textContent()) ?? "", 10))
    .toBeLessThan(100);
  await expect(level).toHaveAccessibleName(/^Zoom \d+%, reset to 100%$/);
  // Every node is in view: inside the graph's viewport, or for the stacked
  // column, inside the page.
  const frame = isWide(page)
    ? await page.locator("[data-flow-viewport]").evaluate((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      })
    : { x: 0, y: 0, ...page.viewportSize()! };
  await expect
    .poll(async () =>
      (await boxes(page)).every(
        (box) =>
          box.x >= frame.x - 1 &&
          box.y >= frame.y - 1 &&
          box.x + box.width <= frame.x + frame.width + 1 &&
          box.y + box.height <= frame.y + frame.height + 1,
      ),
    )
    .toBe(true);
  await level.click();
  await expect(level).toHaveText("100%");
});

test("split pipeline panes give find and shell selection to the focused pane", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/pipeline-flow?scenario=fanout&split");
  const panes = page.locator("[data-pane-leaf]");
  await expect(panes).toHaveCount(2);
  const buildPane = panes.nth(0);
  const reviewPane = panes.nth(1);
  const selectedSession = page.getByRole("status", { name: "Shell selected session" });
  await expect(reviewPane.getByTestId("pipeline-review-header")).toBeVisible();
  await buildPane.getByRole("tab", { name: /^Build,/ }).click();
  await expect(selectedSession).toHaveText("build-session");
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+f`);
  await expect(buildPane.getByRole("textbox", { name: "Find in chat" })).toBeFocused();
  await expect(reviewPane.getByRole("textbox", { name: "Find in chat" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await reviewPane.getByRole("tab", { name: /^Reviewer 1,/ }).click();
  await expect(selectedSession).toHaveText("rev-1-session");
  await page.keyboard.press(`${modifier}+f`);
  await expect(reviewPane.getByRole("textbox", { name: "Find in chat" })).toBeFocused();
  await expect(buildPane.getByRole("textbox", { name: "Find in chat" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  // Focus alone republishes the Build pane's independently pinned selection.
  await buildPane.getByRole("tab", { name: /^Build,/ }).click();
  await expect(selectedSession).toHaveText("build-session");
});

test("nested rewind history retains every transcript and validation across reload", async ({
  page,
}) => {
  await page.goto("/pipeline-flow?scenario=nested-rewinds");
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await expect(graph(page).locator('[data-flow-node="attempt"]')).toHaveCount(2);
    await node(page, "Previous attempt").click();
    for (const label of ["outer-build label", "outer-review label"]) {
      await page.getByRole("button", { name: `${label} · round 1`, exact: true }).click();
      await expect(
        page.getByText(`Transcript of ${label.replace(" label", "")}.`, { exact: true }),
      ).toBeVisible();
      await node(page, "Previous attempt").click();
    }
    await node(page, "Previous attempt 2").click();
    for (const [index, key] of ["review-failed", "review-retry"].entries()) {
      await page
        .getByRole("button", { name: "Review 1 · round 1", exact: true })
        .nth(index)
        .click();
      await expect(page.getByText(`Transcript of ${key}.`, { exact: true })).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Restart from here", exact: true }),
      ).toHaveCount(0);
      await node(page, "Previous attempt 2").click();
    }
    await page.getByRole("button", { name: "Validation", exact: true }).click();
    await expect(page.getByText("Retained validation failure", { exact: true })).toBeVisible();
    expect(overlapping(await boxes(page))).toBe(0);
  }
});

test("retained validation stays read-only beside its live replacement after reload", async ({
  page,
}) => {
  const inspector = page.getByTestId("pipeline-inspector");
  const restartValidation = inspector.getByRole("button", {
    name: "Restart validation",
    exact: true,
  });
  await page.goto("/pipeline-flow?scenario=validation-rewind");
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await node(page, "Previous attempt").click();
    await page.getByRole("button", { name: "Validation", exact: true }).click();
    await expect(inspector.getByText("Retained validation failure", { exact: true })).toBeVisible();
    await expect(restartValidation).toHaveCount(0);
    await node(page, "Validation").click({ button: "right" });
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect(
      menu.getByRole("menuitem", { name: "Restart validation", exact: true }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await node(page, "Prepare").click();
    await restartValidation.click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            window.__pipelineCommands
              ?.filter((entry) => entry.command === "restart_build_pipeline_step")
              .at(-1)?.args,
        ),
      )
      .toEqual({ pipelineId: "flow-pipeline", stageId: "validation:replacement-validation" });
  }
});

test("validation-only history keeps the replacement reviewer panel together", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=review-after-validation-rewind");
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await expect(node(page, "Reviewer 1")).toHaveCount(1);
    await expect(node(page, "Reviewer 2")).toHaveCount(1);
    const titles = await graph(page)
      .getByRole("tab")
      .evaluateAll((nodes) =>
        nodes.map((element) => element.getAttribute("aria-label")!.split(",")[0]),
      );
    expect(titles.indexOf("Previous attempt")).toBeLessThan(titles.indexOf("Reviewer 1"));
    for (const slot of [1, 2]) {
      await node(page, `Reviewer ${slot}`).click();
      await expect(page.getByText(`Transcript of rev-${slot}.`, { exact: true })).toBeVisible();
    }
    expect(overlapping(await boxes(page))).toBe(0);
  }
});

test("a reload keeps the pinned step, its Tests tab and the overview scroll position", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 560 });
  await page.goto("/pipeline-flow?scenario=validation-history");
  const older = node(page, "Prepare");
  const inspector = page.getByTestId("pipeline-inspector");
  const tests = inspector.getByRole("tab", { name: "Tests", exact: true });
  const overview = page.getByTestId("pipeline-flow-scroll");
  await expect(older).toHaveAttribute("aria-selected", "false");
  await older.click();
  await tests.click();
  await expect(tests).toHaveAttribute("aria-selected", "true");
  const range = await overview.evaluate((element) => element.scrollHeight - element.clientHeight);
  expect(range).toBeGreaterThan(100);
  const offset = Math.floor(range / 2);
  await overview.evaluate((element, top) => {
    element.scrollTop = top;
  }, offset);
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(offset);

  await page.reload();
  // Neither the step nor its tab is chosen again after the reload.
  await expect(older).toHaveAttribute("aria-selected", "true");
  await expect(tests).toHaveAttribute("aria-selected", "true");
  await expect(
    inspector
      .getByRole("table", { name: "Validation commands" })
      .getByText("mise run old-test", { exact: true }),
  ).toBeVisible();
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(offset);
});

test("archived Prepare checks and its read-only Tests view survive reload", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=validation-history");
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    const older = node(page, "Prepare");
    await expect(older).toHaveAttribute("data-flow-state", "failed");
    await expect(older.getByTitle("old-test: failed")).toBeVisible();
    await expect(older.getByTitle("old-lint: passed")).toBeVisible();
    await expect(node(page, "Prepare 2").getByTitle("test: passed")).toBeVisible();
    await older.click();
    const inspector = page.getByTestId("pipeline-inspector");
    await inspector.getByRole("tab", { name: "Tests", exact: true }).click();
    const commands = inspector.getByRole("table", { name: "Validation commands" });
    await expect(commands.getByText("mise run old-test", { exact: true })).toBeVisible();
    await expect(commands.getByText("mise run old-lint", { exact: true })).toBeVisible();
    await inspector
      .locator("summary")
      .filter({ hasText: /^Notes$/ })
      .click();
    await expect(
      inspector.getByText(
        "An earlier pass's run: its results are kept, its command output is not.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      inspector.getByRole("button", {
        name: /Stop command|Restart validation|Skip validation|Retry failed step/,
      }),
    ).toHaveCount(0);
    expect(overlapping(await boxes(page))).toBe(0);
    expect(
      await page.evaluate(() =>
        window.__pipelineCommands?.filter((entry) =>
          /retry|restart|skip|stop|get_review_validation_output/.test(entry.command),
        ),
      ),
    ).toEqual([]);
  }
});

// WebKit resets a hidden scroller that holds a container query container (#1805).
test("the overview keeps its scroll position behind another pane", async ({ page }) => {
  // Short enough that the wide layout overflows too.
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 560 });
  await page.goto("/pipeline-flow?scenario=fanout&paneControls");
  const overview = page.getByTestId("pipeline-flow-scroll");
  await expect(graph(page)).toBeVisible();
  const range = await overview.evaluate((element) => element.scrollHeight - element.clientHeight);
  expect(range).toBeGreaterThan(100);
  const offset = Math.floor(range / 2);
  await overview.evaluate((element, top) => {
    element.scrollTop = top;
  }, offset);
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(offset);
  await page.getByRole("button", { name: "Activate other pane" }).click();
  await expect(overview).toBeHidden();
  await page.getByRole("button", { name: "Activate build pane" }).click();
  await expect(overview).toBeVisible();
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(offset);
});

async function expectOnScreen(page: Page, title: string) {
  // The scroller's bounds, and the canvas's when the node pans inside one.
  await expect
    .poll(() =>
      node(page, title).evaluate((element) => {
        const box = element.getBoundingClientRect();
        const bounds = [
          element.closest('[data-testid="pipeline-flow-scroll"]'),
          element.closest("[data-flow-viewport]"),
        ].map((scroller) => scroller!.getBoundingClientRect());
        return bounds.every(
          (bound) =>
            box.top >= bound.top &&
            box.bottom <= bound.bottom &&
            box.left >= bound.left &&
            box.right <= bound.right,
        );
      }),
    )
    .toBe(true);
}

test("a finished run scrolls to Notes, with its contents below it", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=notes");
  await expect(node(page, "Notes")).toHaveAttribute("aria-selected", "true");
  await expectOnScreen(page, "Notes");
  // The node clears the sticky zoom controls, and the follow-ups start on screen.
  const controls = await page.getByRole("group", { name: "Zoom" }).boundingBox();
  const notes = await node(page, "Notes").boundingBox();
  if (!isWide(page)) expect(notes!.y).toBeGreaterThanOrEqual(controls!.y + controls!.height);
  await expect(page.getByRole("group", { name: "At a glance" })).toBeInViewport();
});

test("reopening a finished run lands on Notes over a remembered pan", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=notes&paneControls");
  await expectOnScreen(page, "Notes");
  // Leave the node off screen, in whichever direction this layout scrolls.
  await page.locator("[data-flow-viewport]").evaluate((element) => {
    element.scrollLeft = 0;
  });
  await page.getByTestId("pipeline-flow-scroll").evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect
    .poll(() =>
      node(page, "Notes").evaluate((element) => {
        const box = element.getBoundingClientRect();
        const bound = element
          .closest(
            window.innerWidth >= 960
              ? "[data-flow-viewport]"
              : '[data-testid="pipeline-flow-scroll"]',
          )!
          .getBoundingClientRect();
        return box.left >= bound.right || box.top >= bound.bottom;
      }),
    )
    .toBe(true);
  await page.getByRole("button", { name: "Reopen the tab" }).click();
  await expect(node(page, "Notes")).toHaveAttribute("aria-selected", "true");
  await expectOnScreen(page, "Notes");
});

test("a run finishing in view scrolls to Notes", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=notes&unfinished&paneControls");
  await expect(node(page, "Notes")).toHaveAttribute("aria-selected", "false");
  await page.getByRole("button", { name: "Finish the run" }).click();
  await expect(node(page, "Notes")).toHaveAttribute("aria-selected", "true");
  await expectOnScreen(page, "Notes");
});

test("a run finishing behind another pane lands on Notes when shown, once", async ({ page }) => {
  // Short enough that the wide layout overflows too.
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 560 });
  await page.goto("/pipeline-flow?scenario=notes&unfinished&paneControls");
  const overview = page.getByTestId("pipeline-flow-scroll");
  await expect(graph(page)).toBeVisible();
  await page.getByRole("button", { name: "Activate other pane" }).click();
  await expect(overview).toBeHidden();
  await page.getByRole("button", { name: "Finish the run" }).click();
  await page.getByRole("button", { name: "Activate build pane" }).click();
  await expect(node(page, "Notes")).toHaveAttribute("aria-selected", "true");
  await expectOnScreen(page, "Notes");

  // The landing is spent: the reader's own place survives the next hide.
  await overview.evaluate((element) => {
    element.scrollTop = 40;
  });
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(40);
  await page.getByRole("button", { name: "Activate other pane" }).click();
  await expect(overview).toBeHidden();
  await page.getByRole("button", { name: "Activate build pane" }).click();
  await expect(overview).toBeVisible();
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(40);
});

test("completion before the hide observer waits for a visible pane", async ({ page }) => {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 560 });
  // Hold observer notifications so selection sees the previous measurable state.
  await page.addInitScript(() => {
    const Original = window.ResizeObserver;
    const controls = { hold: false, pending: [] as (() => void)[] };
    Object.assign(window, { __landingResize: controls });
    window.ResizeObserver = class extends Original {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          const notify = () => callback(entries, observer);
          if (controls.hold) controls.pending.push(notify);
          else notify();
        });
      }
    };
  });
  await page.goto("/pipeline-flow?scenario=notes&unfinished&paneControls");
  await expect(graph(page)).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __landingResize: { hold: boolean } }).__landingResize.hold = true;
  });
  await page.getByRole("button", { name: "Activate other pane" }).click();
  await page.getByRole("button", { name: "Finish the run" }).click();
  await page.evaluate(() => {
    const controls = (
      window as unknown as {
        __landingResize: { hold: boolean; pending: (() => void)[] };
      }
    ).__landingResize;
    controls.hold = false;
    controls.pending.splice(0).forEach((notify) => notify());
  });
  await page.getByRole("button", { name: "Activate build pane" }).click();
  await expectOnScreen(page, "Notes");
  await expect(page.getByRole("group", { name: "At a glance" })).toBeInViewport();
  const overview = page.getByTestId("pipeline-flow-scroll");
  await overview.evaluate((element) => {
    element.scrollTop = 40;
  });
  await page.getByRole("button", { name: "Activate other pane" }).click();
  await page.getByRole("button", { name: "Activate build pane" }).click();
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(40);
});

test("collapsing finished Notes preserves the reader's pan and panel position", async ({
  page,
}) => {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 560 });
  await page.goto("/pipeline-flow?scenario=notes");
  await expectOnScreen(page, "Notes");
  const overview = page.getByTestId("pipeline-flow-scroll");
  const viewport = page.locator("[data-flow-viewport]");
  // The graph remembers the reader's pan from its scroll event, which the browser
  // delivers a frame after the assignment. Collapsing before that frame (a loaded
  // page delays it) unmounted the graph with the landing's 2503 px still saved
  // (case 9946), so each pan resolves only once its scroll event has fired.
  const scrollAndWait = (
    element: Element,
    [axis, value]: readonly ["scrollLeft" | "scrollTop", number],
  ) =>
    new Promise<void>((resolve) => {
      if (element[axis] === value) return resolve();
      element.addEventListener("scroll", () => resolve(), { once: true });
      element[axis] = value;
    });
  await viewport.evaluate(scrollAndWait, ["scrollLeft", 0] as const);
  await overview.evaluate(scrollAndWait, ["scrollTop", 40] as const);
  const toggle = page.getByRole("button", { name: "Pipeline", exact: true });
  // Programmatic activation keeps Playwright from scrolling the header into view.
  await toggle.evaluate((element) => (element as HTMLElement).click());
  await expect(graph(page)).toHaveCount(0);
  await toggle.evaluate((element) => (element as HTMLElement).click());
  await expect(graph(page)).toBeVisible();
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(40);
  await expect.poll(() => viewport.evaluate((element) => element.scrollLeft)).toBe(0);
});

test("completion returns a wide graph scrolled above the panel", async ({ page }) => {
  test.skip(!isWide(page), "The stacked layout has its own landing coverage");
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 560 });
  await page.goto("/pipeline-flow?scenario=notes&unfinished&paneControls");
  const overview = page.getByTestId("pipeline-flow-scroll");
  await expect(graph(page)).toBeVisible();
  // Give the unfinished inspector enough content height to scroll fully past
  // the graph; its default PR summary is only a few lines long.
  await page.getByTestId("pipeline-inspector").evaluate((element) => {
    element.style.minHeight = "1000px";
  });
  await overview.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(graph(page)).not.toBeInViewport();
  await page.getByRole("button", { name: "Finish the run" }).click();
  await expectOnScreen(page, "Notes");
  await expect(page.getByRole("group", { name: "At a glance" })).toBeInViewport();
});

test("completion in fullscreen lands in the overlay and then the panel", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=notes&unfinished&paneControls");
  await page.getByRole("button", { name: "Fullscreen", exact: true }).click();
  const overlay = page.locator("[data-flow-fullscreen]");
  await expect(overlay).toBeVisible();
  await page
    .getByRole("button", { name: "Finish the run" })
    .evaluate((element) => (element as HTMLElement).click());
  await expect(node(page, "Notes")).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() =>
      node(page, "Notes").evaluate((element) => {
        const box = element.getBoundingClientRect();
        const bounds = element.closest("[data-flow-fullscreen]")!.getBoundingClientRect();
        return (
          box.top >= bounds.top &&
          box.bottom <= bounds.bottom &&
          box.left >= bounds.left &&
          box.right <= bounds.right
        );
      }),
    )
    .toBe(true);
  if (!isWide(page))
    expect(await overlay.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Exit fullscreen", exact: true }).click();
  await expectOnScreen(page, "Notes");
  await expect(page.getByRole("group", { name: "At a glance" })).toBeInViewport();
  await page.reload();
  // The fixture resets to unfinished on reload; finishing again is a fresh arrival.
  await page.getByRole("button", { name: "Finish the run" }).click();
  await expectOnScreen(page, "Notes");
});

test("a node the user picked is not scrolled away from when the run finishes", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=notes&unfinished&paneControls");
  const overview = page.getByTestId("pipeline-flow-scroll");
  await node(page, "Ticket").click();
  const before = await overview.evaluate((element) => element.scrollTop);
  await page.getByRole("button", { name: "Finish the run" }).click();
  await expect(node(page, "Notes")).toHaveAttribute("data-flow-state", "complete");
  await expect(node(page, "Ticket")).toHaveAttribute("aria-selected", "true");
  expect(await overview.evaluate((element) => element.scrollTop)).toBe(before);
});

test("Notes shows follow-ups and the full brief after reload", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=notes");
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await expect(node(page, "Notes")).toHaveAttribute("aria-selected", "true");
    await expect(node(page, "PR status")).toHaveAttribute("aria-selected", "false");
    const notes = page.getByTestId("pipeline-notes");
    const followUps = notes.getByRole("region", { name: "Needs a look" });
    const header = followUps.getByRole("button", { name: /^Needs a look/ });
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "true");
    await expect(followUps).toContainText("Works on a real phone");
    await expect(followUps).toContainText("Needs a device.");
    await expect(followUps).toContainText("Rich text formatting");
    await expect(followUps).toContainText("mise run test:browser");
    await expect(notes.getByRole("region").nth(0)).toHaveAttribute("aria-label", "Needs a look");
    await expect(notes.getByRole("region").nth(1)).toHaveAttribute("aria-label", "Summary");
    for (const title of [
      "Objective",
      "Context",
      "Solution",
      "What was done",
      "Decisions",
      "Not done or needs further work",
      "Tests",
      "Review issues",
      "Verification",
      "Update history",
    ]) {
      await expect(notes.getByRole("heading", { name: title, exact: true, level: 2 })).toHaveCount(
        1,
      );
    }
    await expect(notes).toContainText("Show the pipeline's status at a glance.");
    await expect(notes).toContainText("On the pipeline record");
  }
});

test("finished Verify shows its result beside the transcript or below it in a narrow inspector", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 870 });
  await page.goto("/pipeline-flow?scenario=verify-report");
  await node(page, "Verify").click();
  const report = page.getByRole("article", { name: "Verification report" });
  const transcript = page.getByText(/The graph flows left/);
  const beside = page.getByTestId("pipeline-report-beside");
  await expect(beside.getByRole("heading", { name: "Verification failed" })).toBeVisible();
  await expect(transcript).toBeVisible();
  expect((await report.boundingBox())!.x).toBeGreaterThan((await transcript.boundingBox())!.x);
  await expect(report).toContainText("1 of 3 passed");
  await expect(report.getByRole("listitem")).toHaveCount(3);
  await expect(report.getByText("Not checked")).toBeVisible();
  await expect(report).toContainText("The controls obscure the last line");
  // The accepted reason left the transcript for the report; Find still reaches it.
  await page.keyboard.press("ControlOrMeta+f");
  const find = page.getByRole("textbox", { name: "Find in chat" });
  await find.fill("390 px");
  await expect(page.getByText("1 of 1", { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      report.evaluate((element) => {
        const current = Array.from(CSS.highlights.entries()).find(([name]) =>
          name.startsWith("agent-chat-find-current"),
        )?.[1];
        const range = Array.from(current ?? [])[0] as Range | undefined;
        return range && element.contains(range.startContainer) ? range.toString() : null;
      }),
    )
    .toBe("390 px");
  await find.press("Escape");
  await beside.focus();
  await expect(beside).toBeFocused();
  await page.getByRole("button", { name: "Pipeline", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 960 });
  await expect(beside).toHaveCount(0);
  await expect(report).toBeVisible();
  expect((await report.boundingBox())!.y).toBeGreaterThan((await transcript.boundingBox())!.y);
  expect(await report.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 870 });
  await expect(beside).toBeVisible();
  await expect(report).toHaveCount(1);
});

test("review report scrolls beside the transcript and returns to its footer on narrow screens", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/pipeline-flow?scenario=fanout&longTranscript=report");
  const beside = page.getByTestId("pipeline-report-beside");
  await expect(beside).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
  // Expand the report to exercise its independent bounded scroller.
  for (const button of await beside
    .getByRole("button", { name: /^(Issues|Test coverage gaps) ·/ })
    .all()) {
    if ((await button.getAttribute("aria-expanded")) === "false") await button.click();
  }
  const bounds = await beside.boundingBox();
  expect(bounds!.height).toBeGreaterThan(200);
  expect(bounds!.height).toBeLessThan(900);
  const range = await beside.evaluate((element) => element.scrollHeight - element.clientHeight);
  expect(range).toBeGreaterThan(0);
  await beside.evaluate((element) => {
    element.scrollTop = 100;
  });
  await expect.poll(() => beside.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.screenshot({ path: "output/visual-previews/pipeline-report-wide.png" });
  await page.setViewportSize({ width: 900, height: 900 });
  await expect(beside).toHaveCount(0);
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.screenshot({ path: "output/visual-previews/pipeline-report-narrow.png" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(beside).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(1);
});
