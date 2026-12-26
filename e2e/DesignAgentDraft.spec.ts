import { expect, test } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDesignServiceHost } from "./design-service-client";
import { DESIGN_FIXTURE_ENVIRONMENT } from "./design-service-protocol";

const DRAFT = "Unsent design follow-up";

/**
 * Moving a design's agent between the panel and a tab of its own mounts a new
 * composer. The canvas, dock, panes and composer here are the app's own; the
 * agent's backend is a fake that counts what it is asked to send.
 */
test("an unsent follow-up survives hiding the agent panel, its own tab and Show here", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "one layout is enough");
  const dir = await mkdtemp(join(tmpdir(), "ork-design-draft-"));
  const worktree = join(dir, "worktree");
  await mkdir(worktree);
  const service = startDesignServiceHost(dir, worktree);
  try {
    const canvas = await service.create(DESIGN_FIXTURE_ENVIRONMENT, "Draft design");
    // Show here offers the open conversations that are linked to the design.
    expect(
      await service.invoke("design_session_link", {
        environmentId: DESIGN_FIXTURE_ENVIRONMENT,
        canvasId: canvas.id,
        link: {
          tabId: "design-draft-agent",
          platform: "codex",
          role: "design",
          label: "Design chat",
        },
      }),
    ).toMatchObject({ ok: true });
    await page.exposeFunction("designInvoke", service.invoke);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/design-agent-draft?canvasId=${canvas.id}`);

    const sent = () => page.evaluate(() => sessionStorage.getItem("held-send-count"));
    const panel = page.getByRole("region", { name: "Agent panel" });
    const panelComposer = panel.getByRole("textbox", { name: "Message Codex" });
    const designTab = page.getByRole("tab", { name: /^Draft design/ });
    await expect(designTab).toHaveAttribute("aria-selected", "true");
    await panelComposer.fill(DRAFT);

    await panel.getByRole("button", { name: "Hide agent panel" }).click();
    await expect(panel).toBeHidden();
    await page.getByRole("button", { name: "Show agent panel", exact: true }).click();
    await expect(panelComposer).toHaveText(DRAFT);

    // Its own tab is selected at once, and the design's panel goes with its tab.
    await panel.getByRole("button", { name: "Open agent in its own tab" }).click();
    await expect(designTab).toHaveAttribute("aria-selected", "false");
    await expect(panel).toBeHidden();
    await expect(page.getByRole("textbox", { name: "Message Codex" })).toHaveText(DRAFT);

    await designTab.click();
    await panel.getByRole("button", { name: "Show here", exact: true }).click();
    await expect(panelComposer).toHaveText(DRAFT);
    expect(await sent()).toBeNull();

    // The one send is the user's, so the count above was not blind to a send.
    await expect(panel.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    await panelComposer.press("Enter");
    await expect.poll(sent).toBe("1");
    expect(await page.evaluate(() => sessionStorage.getItem("held-send-prompt"))).toContain(DRAFT);
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});
