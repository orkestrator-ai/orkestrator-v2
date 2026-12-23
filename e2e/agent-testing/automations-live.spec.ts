/**
 * Automations on a real backend, live and without a provider turn. Opt-in
 * (`ORKESTRATOR_AGENT_TEST_LIVE_AUTOMATIONS=1`) against a running
 * credential-free agent-test profile:
 *
 *   env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_HOST_REACHABILITY_CHECK=off \
 *     mise run dev:test --profile ork-automations --fixture --no-agent-credentials \
 *     --no-host-seed --headless --agent-platforms pi
 *   ORKESTRATOR_AGENT_TEST_PROFILE=ork-automations ORKESTRATOR_AGENT_TEST_LIVE_AUTOMATIONS=1 \
 *     mise run test:logged -- --name automations -- bunx playwright test \
 *     --config e2e/agent-testing/playwright.browser.config.ts automations-live.spec.ts
 *   mise run dev:stop --profile ork-automations && mise run dev:reset --profile ork-automations
 *
 * It turns automations on in Settings, makes one on an event of the real
 * catalogue through the dialog in Settings and one in a project's tab, lets a
 * one-minute deadline pass with nothing happening, and reads the result in
 * the alerts pane, the history and at a phone's width. It opens each
 * ready-made automation and turns on the one a project needs no answer for. The deadline is the one
 * way an event automation fires here without an agent or GitHub. What it made
 * is deleted and the switch restored. Screenshots go to
 * `output/visual-previews/automations-*.png`.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "./browser-test";
import {
  authenticatedInvoke,
  profileStatus,
  repositoryRoot,
  type Environment,
  type Invoke,
  type Project,
} from "./slash-command-live-support";

const LIVE = process.env.ORKESTRATOR_AGENT_TEST_LIVE_AUTOMATIONS === "1";
const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "ork-automations";

test.use({ trace: "off", screenshot: "off" });

type Listed = { schedules: Array<{ id: string; name: string }> };

async function shot(page: Page, name: string) {
  const file = path.join(repositoryRoot, "output", "visual-previews", `automations-${name}.png`);
  mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file });
}

async function choose(page: Page, name: string, option: string | RegExp) {
  await page.getByRole("dialog").last().getByRole("combobox", { name, exact: true }).click();
  await page.getByRole("option", { name: option }).first().click();
}

async function dismissStartup(page: Page) {
  for (const name of ["Continue without Docker", "Continue without Claude", "Hide"]) {
    const button = page.getByRole("button", { name, exact: true });
    if (await button.isVisible().catch(() => false)) await button.click().catch(() => undefined);
  }
}

test.describe("automations on a real backend", () => {
  test.skip(!LIVE, "opt-in live check against a running profile");

  test("an event is chosen from the catalogue, times out and reports in the alerts pane", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    page.setDefaultTimeout(30_000);
    await page.setViewportSize({ width: 1440, height: 1000 });
    const status = profileStatus(profile);
    expect(status.flavor).toBe("agent-test");
    const invoke: Invoke = await authenticatedInvoke(page, status, profile);
    const config = await invoke<{ global?: Record<string, unknown> }>("get_config");
    const before = config.global?.experimentalScheduling === true;
    let environmentId: string | undefined;
    // The profile is disposable, so an interrupted run's leftovers go too.
    const clear = async () => {
      await invoke("patch_global_config", { patch: { experimentalScheduling: true } });
      const { schedules } = await invoke<Listed>("list_scheduled_jobs");
      for (const { id } of schedules) await invoke("delete_scheduled_job", { scheduleId: id });
    };
    try {
      await clear();
      await invoke("patch_global_config", { patch: { experimentalScheduling: false } });
      const project = (await invoke<Project[]>("get_projects")).find(
        (item) => item.localPath === status.testProject,
      )!;
      const environment = await invoke<Environment>("create_environment", {
        projectId: project.id,
        name: `automations-${Date.now()}`,
        environmentType: "local",
        networkAccessMode: "restricted",
      });
      environmentId = environment.id;

      await page.goto(status.browserUrl!);
      await dismissStartup(page);
      await page.getByRole("button", { name: "Global settings", exact: true }).click();
      const sections = page.getByRole("navigation", { name: "Settings sections" });
      await sections.getByRole("button", { name: "Experimental", exact: true }).click();
      const toggle = page.getByRole("switch", { name: "Enable automations" });
      await toggle.scrollIntoViewIfNeeded();
      await shot(page, "switch");
      await toggle.click();
      await sections.getByRole("button", { name: "Automations", exact: true }).click();
      await expect(page.getByText(/No automations yet/)).toBeVisible();

      // One of the real events, filtered to this environment, with a deadline.
      await page.getByRole("button", { name: "New automation" }).click();
      const dialog = page.getByRole("dialog").last();
      await dialog.getByLabel("Name", { exact: true }).fill("Agent finished in time");
      await choose(page, "When", "When something happens");
      const { events } = await invoke<{ events: Array<{ label: string; fields: Field[] }> }>(
        "list_automation_events",
      );
      const event = events.find((item) => item.fields.some(isEnvironmentLookup))!;
      const field = event.fields.find(isEnvironmentLookup)!;
      await choose(page, "Event", event.label);
      await choose(page, field.label, new RegExp(environment.name));
      await dialog.getByLabel("Act anyway after (minutes)").fill("1");
      await dialog.getByLabel("Message").fill("Check whether the work is done.");
      await expect(dialog.getByTestId("automation-summary")).toContainText("or after 1m");
      await shot(page, "dialog");
      await dialog.getByRole("button", { name: "Create" }).click();
      const row = page.getByTestId("schedule-row").filter({ hasText: "Agent finished in time" });
      await expect(row.getByTestId("schedule-next")).toHaveText("When it happens");
      await expect(row.getByTestId("schedule-owner")).toHaveText(/.+/);
      await shot(page, "list");

      // The same dialog in a project: the project is filled in, not asked for.
      await page.keyboard.press("Escape");
      await page.goto(status.browserUrl!);
      await dismissStartup(page);
      await page.getByText(project.name, { exact: true }).first().click();
      await page.getByRole("tab", { name: "Automations", exact: true }).click();
      await expect(page.getByRole("tabpanel", { name: "Automations" })).toBeVisible();
      await shot(page, "project");

      // The ready-made ones. Watching the project needs nothing filled in.
      const { templates } = await invoke<{ templates: Array<{ label: string }> }>(
        "list_automation_events",
      );
      await page.getByRole("button", { name: "New automation" }).click();
      const start = page.getByRole("dialog").last();
      for (const [index, { label }] of templates.entries()) {
        await choose(page, "Start from", label);
        await expect(start.getByTestId("automation-template")).toBeVisible();
        await shot(page, `template-${index + 1}`);
      }
      await choose(page, "Start from", templates[0]!.label);
      await expect(start.getByTestId("automation-summary")).toContainText("Acts whenever");
      await start.getByRole("button", { name: "Create" }).click();
      const watching = page.getByTestId("schedule-row").filter({ hasText: project.name });
      await expect(watching.getByTestId("schedule-next")).toHaveText("When it happens");
      await shot(page, "project-watched");

      // A phone's width: the dialog and its fields stay inside the screen.
      await page.setViewportSize({ width: 390, height: 844 });
      const add = page.getByRole("button", { name: "New automation" });
      await add.click();
      await choose(page, "When", "When something happens");
      await choose(page, "Event", event.label);
      const box = (await page.getByRole("dialog").last().boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      await shot(page, "phone");
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1440, height: 1000 });

      // Nothing happens, so the deadline fires it and it says what was missing.
      // The count may already be up for something else (a profile without
      // logins asks for one), so the row itself is what is waited for: the
      // deadline is a minute and the sources are read about once a minute.
      const alertsButton = page.getByRole("button", { name: /^Alerts, \d+ needs? you$/ });
      await expect(alertsButton).toBeVisible({ timeout: 180_000 });
      await alertsButton.click();
      const alerts = page.getByRole("region", { name: /^Alerts/ });
      await expect(alerts.getByText("Agent finished in time")).toBeVisible({ timeout: 180_000 });
      await shot(page, "alerts");
      await alerts.getByText("Agent finished in time").click();
      const notice = page.getByRole("dialog").last();
      await expect(notice.getByText(/Check whether the work is done/)).toBeVisible();
      await expect(notice.getByRole("button", { name: "Open environment" })).toHaveCount(0);
      await shot(page, "notice");
      await notice.getByRole("button", { name: "Dismiss" }).click();
      await expect(alerts.getByText("Agent finished in time")).toHaveCount(0);

      await page
        .getByRole("tabpanel", { name: "Automations" })
        .getByTestId("schedule-row")
        .filter({ hasText: "Agent finished in time" })
        .getByRole("button", { name: "History" })
        .click();
      await expect(page.getByTestId("schedule-history")).toContainText("Time ran out");
      await shot(page, "history");
    } finally {
      await clear();
      await invoke("patch_global_config", { patch: { experimentalScheduling: before } });
      if (environmentId) await invoke("delete_environment", { environmentId });
    }
  });
});

interface Field {
  name: string;
  label: string;
  lookup?: true;
}

const isEnvironmentLookup = (field: Field) => field.lookup === true && field.name === "environment";
