import { acknowledgeDockerReachabilityWarning } from "../docker-reachability-warning";
import { expect, test } from "./browser-test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { invokeRequestBody } from "./invoke-request";

const root = path.resolve(import.meta.dirname, "../..");
const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";
function profileCommand(command: string) {
  const result = spawnSync("mise", ["run", command, "--profile", profile, "--json"], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`${command} failed`);
  return JSON.parse(result.stdout);
}

test.beforeEach(async ({ page }) => acknowledgeDockerReachabilityWarning(page));

for (const width of [1440, 820]) {
  test(`ticket PR links preserve the board at ${width}px`, async ({ page }) => {
    const status = profileCommand("dev:status");
    expect(status.flavor).toBe("agent-test");
    expect(status.status).toBe("ready");
    await page.setViewportSize({ width, height: 900 });
    await page.goto(profileCommand("dev:login").loginUrl);
    const invoke = async (command: string, args: Record<string, unknown> = {}) => {
      const response = await page.request.post(
        new URL("/__orkestrator/invoke", status.browserUrl).href,
        { data: { command, args } },
      );
      expect(response.ok()).toBe(true);
      return (await response.json()).result;
    };
    const projects = await invoke("get_projects");
    const project = projects.find((p: { localPath: string }) => p.localPath === status.testProject);
    expect(project).toBeTruthy();
    const title = `PR pane regression ${width}`;
    // Enough tickets on both sides of this one that its column scrolls.
    const tickets: string[] = [];
    const addTicket = async (name: string, description: string) => {
      const { id } = await invoke("add_kanban_task", {
        projectId: project.id,
        title: name,
        description,
      });
      tickets.push(id);
      return id as string;
    };
    const addFillers = async (side: string) => {
      for (let index = 0; index < 8; index += 1)
        await addTicket(`Filler ${side} ${index} at ${width}px`, "Holds the board open");
    };
    const removeTickets = async () => {
      for (const taskId of tickets) await invoke("delete_kanban_task", { taskId });
    };
    const nativeOpen = await page.evaluateHandle(() => window.open);
    await page.route("**/__orkestrator/invoke", async (route) => {
      if (invokeRequestBody(route.request())?.command !== "get_github_pull_request")
        return route.continue();
      await new Promise((resolve) => setTimeout(resolve, 6000));
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Fixture repository unavailable" }),
      });
    });
    await page.evaluate(() => {
      window.open = ((url: string) => {
        document.documentElement.dataset.externalPr = url;
        return null;
      }) as typeof window.open;
    });
    try {
      await addFillers("above");
      await invoke("add_kanban_comment", {
        taskId: await addTicket(title, "[Review PR](https://github.com/acme/widget/pull/42)"),
        text: "https://github.com/acme/widget/pull/42",
      });
      await addFillers("below");
      await page
        .getByRole("button", { name: new RegExp(`^${project.name}`) })
        .first()
        .click();
      await page.getByRole("tab", { name: "Kanban", exact: true }).click();
      const closePanel = page.getByRole("button", { name: "Close panel", exact: true });
      if (await closePanel.isVisible()) await closePanel.click();
      const card = page.getByText(title, { exact: true }).first();
      // The board stays mounted, so opening the pane must not move the user to
      // another part of a long board. Hold on to the ticket's own column: text
      // clipped to two lines also overflows, and comes and goes with the width.
      const column = await card.evaluateHandle((element) => {
        let node = element.parentElement;
        while (node && !["auto", "scroll"].includes(getComputedStyle(node).overflowY))
          node = node.parentElement;
        if (!node) throw new Error("The ticket is in no scrolling column");
        return node;
      });
      const scrollTop = () =>
        column.evaluate((node) => (node.isConnected ? node.scrollTop : "replaced"));
      const cardElement = await card.elementHandle();
      await column.evaluate((node, element) => {
        const offset = element!.getBoundingClientRect().top - node.getBoundingClientRect().top;
        node.scrollTop += offset - node.clientHeight / 2;
      }, cardElement);
      const scrolled = await scrollTop();
      expect(scrolled).toBeGreaterThan(0);
      await card.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      const previewDir = path.join(root, "output/visual-previews");
      await page.screenshot({ path: path.join(previewDir, `ticket-pr-before-${width}.png`) });
      await dialog.getByRole("link", { name: "Review PR" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(closePanel).toBeVisible();
      await expect(page.getByRole("tab", { name: "Kanban", exact: true })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      // The narrower column re-wraps its tickets, so its offset may change; the
      // ticket the user was on stays in view.
      expect(await scrollTop()).toBeGreaterThan(0);
      await expect
        .poll(() =>
          column.evaluate((node, element) => {
            const view = node.getBoundingClientRect();
            const row = element!.getBoundingClientRect();
            return row.top >= view.top && row.top < view.bottom;
          }, cardElement),
        )
        .toBe(true);
      await page.screenshot({ path: path.join(previewDir, `ticket-pr-after-${width}.png`) });
      const fallback = page.getByRole("button", { name: "Open on GitHub", exact: true });
      await expect(fallback).toBeVisible({ timeout: 15000 });
      await page.evaluate((original) => {
        window.open = original;
      }, nativeOpen);
      const popup = page.waitForEvent("popup");
      await fallback.click();
      await (await popup).close();
      // Editing fallback below records the URL without opening another browser.
      await page.evaluate(() => {
        window.open = ((url: string) => {
          document.documentElement.dataset.externalPr = url;
          return null;
        }) as typeof window.open;
      });
      await closePanel.click();
      // At the original width the board is exactly where the user left it.
      await expect.poll(scrollTop).toBe(scrolled);
      await page.getByRole("tab", { name: "Kanban", exact: true }).focus();
      await expect(page.getByRole("tab", { name: "Kanban", exact: true })).toBeFocused();
      // The original card remains interactive after the modal focus trap closes.
      await card.click();
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Edit", exact: true }).click();
      await dialog.getByLabel("Ticket text").fill("Unsaved review draft");
      await dialog
        .getByRole("button", { name: "https://github.com/acme/widget/pull/42", exact: true })
        .click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-external-pr",
        "https://github.com/acme/widget/pull/42",
      );
      await expect(dialog.getByLabel("Ticket text")).toHaveValue("Unsaved review draft");
      await expect(closePanel).toHaveCount(0);
      await page.keyboard.press("Escape");
      await page.reload();
      // Window and board selection are transient on a fresh browser mount.
      // Return to the board and verify the backend-owned ticket rehydrates.
      await page
        .getByRole("button", { name: new RegExp(`^${project.name}`) })
        .first()
        .click();
      await page.getByRole("tab", { name: "Kanban", exact: true }).click();
      await expect(page.getByRole("tab", { name: "Kanban", exact: true })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(card).toBeVisible();
    } finally {
      await removeTickets();
    }
  });
}
