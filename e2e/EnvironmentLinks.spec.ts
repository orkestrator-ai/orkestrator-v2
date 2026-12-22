import { expect, test, type Page } from "@playwright/test";

const shown = (page: Page) => page.getByLabel("Shown environment");
const transcript = (page: Page) => page.getByRole("region", { name: "Transcript" });
const link = (page: Page, name: string) => transcript(page).getByRole("link", { name });

/** Everything the page asked a machine to do, other than read. */
const writes = async (page: Page) =>
  JSON.parse((await page.getByTestId("sidebar-writes").textContent()) ?? "[]") as Array<{
    command: string;
    args?: { command?: string };
  }>;

test.beforeEach(async ({ page }) => {
  await page.goto("/environment-links?cross-machine");
  await expect(shown(page)).toHaveText("none");
  // The machines are known once the sidebar lists their rows.
  await expect(page.locator('[data-testid="federated-environment-row"]').first()).toBeAttached();
});

test("table links open their environments on two machines, by click", async ({ page }, info) => {
  const table = transcript(page).getByRole("table");
  await page.screenshot({
    path: `output/visual-previews/environment-links-${info.project.name}.png`,
  });
  await table.getByRole("link", { name: "remote-feature" }).click();
  await expect(shown(page)).toHaveText("bk_remote / r-env / agent");

  // The same environment ID on another machine, linked through inline code.
  await table.getByRole("link", { name: "spare-feature" }).click();
  await expect(shown(page)).toHaveText("bk_spare / r-env");
  const selected = page.locator('[data-testid="federated-environment-row"][data-selected]');
  await expect(selected).toHaveCount(1);
  await expect(selected).toContainText("spare-feature");
  await page.screenshot({
    path: `output/visual-previews/environment-links-opened-${info.project.name}.png`,
  });

  // From another machine back to this one.
  await link(page, "local-parser").click();
  await expect(shown(page)).toHaveText("this machine / p-env-1 / agent");
  await expect(selected).toHaveCount(0);
});

test("a tab link opens on its tab; a closed tab still opens its environment", async ({ page }) => {
  await link(page, "the review tab").click();
  await expect(shown(page)).toHaveText("this machine / p-env-1 / review");
  await link(page, "remote review").click();
  await expect(shown(page)).toHaveText("bk_remote / r-env / review");
  await link(page, "closed tab").click();
  await expect(shown(page)).toHaveText("this machine / p-env-1 / review");
  await expect(page.getByText("That tab is no longer open")).toBeVisible();
});

test("another machine's closed tab still opens its environment, and says so once", async ({
  page,
}, info) => {
  await link(page, "remote draft").click();
  await expect(page.getByText("That tab is no longer open")).toHaveCount(1);
  await expect(page.getByText("Showing remote-feature without it.")).toBeVisible();
  await expect(shown(page)).toHaveText("bk_remote / r-env / agent");
  await page.screenshot({
    path: `output/visual-previews/environment-links-remote-tab-${info.project.name}.png`,
    animations: "disabled",
  });
});

test("an environment deleted since its machine was listed returns to what was shown", async ({
  page,
}) => {
  await link(page, "the review tab").click();
  await link(page, "remote-fix").click();
  await expect(page.getByText("That environment is not available")).toBeVisible();
  await expect(shown(page)).toHaveText("this machine / p-env-1 / review");
});

test("an offline machine and a deleted environment open nothing and say why", async ({
  page,
}, info) => {
  await link(page, "remote-feature").click();
  await link(page, "down-feature").click();
  await expect(page.getByText("Down is unavailable")).toBeVisible();
  await page.screenshot({
    path: `output/visual-previews/environment-links-offline-${info.project.name}.png`,
    // Past the message's entry transition.
    animations: "disabled",
  });
  await expect(shown(page)).toHaveText("bk_remote / r-env / agent");
  await link(page, "retired").click();
  await expect(page.getByText("That environment is not available on Remote")).toBeVisible();
  await expect(shown(page)).toHaveText("bk_remote / r-env / agent");
});

test("Tab moves between table links and Enter opens the focused one", async ({ page }) => {
  await link(page, "remote-feature").focus();
  await page.keyboard.press("Tab");
  await expect(link(page, "spare-feature")).toBeFocused();
  await expect(shown(page)).toHaveText("none");
  await page.keyboard.press("Enter");
  await expect(shown(page)).toHaveText("bk_spare / r-env");
});

test("no gesture leaves the page or starts work, and a hostile link is only text", async ({
  page,
  context,
}) => {
  const url = page.url();
  let opened = 0;
  context.on("page", () => (opened += 1));
  const remote = link(page, "remote-feature");
  await expect(remote).not.toHaveAttribute("href", /.*/);
  await remote.click({ button: "middle" });
  await remote.click({ modifiers: ["ControlOrMeta"] });
  await remote.click({ modifiers: ["Shift"] });
  await expect(shown(page)).toHaveText("bk_remote / r-env / agent");

  await expect(link(page, "hostile")).toHaveCount(0);
  await transcript(page).getByText("hostile", { exact: true }).click();
  // The rest of the reply renders, with its ordinary web link.
  await expect(link(page, "Release notes")).toHaveAttribute("href", "https://example.com/notes");
  expect(page.url()).toBe(url);
  expect(opened).toBe(0);
  expect(
    (await writes(page)).filter(({ command, args }) =>
      /start|stop|lifecycle|approve|send/.test(`${command} ${args?.command ?? ""}`),
    ),
  ).toEqual([]);
});
