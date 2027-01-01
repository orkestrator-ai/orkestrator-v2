import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "./browser-test";
import { waitForGatewayRenderer } from "./gateway-renderer-ready";
import { invokeRequestBody } from "./invoke-request";
import {
  authenticatedInvoke,
  profileStatus,
  type Environment,
  type Project,
} from "./slash-command-live-support";

const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";

/** A repository with one commit and its own bare origin. */
function createCheckout(root: string): { bare: string; checkout: string } {
  // The sidebar row is found by the project's name, which comes from the origin.
  const name = path.basename(root);
  const bare = path.join(root, `${name}.git`);
  const checkout = path.join(root, name);
  const git = (...args: string[]) => {
    const result = spawnSync(
      "git",
      ["-c", "user.name=QA", "-c", "user.email=qa@example.com", ...args],
      { encoding: "utf8" },
    );
    if (result.status !== 0) throw new Error(result.stderr || "fixture git command failed");
  };
  git("init", "-q", "--bare", "-b", "main", bare);
  git("init", "-q", "-b", "main", checkout);
  git("-C", checkout, "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", checkout, "remote", "add", "origin", bare);
  git("-C", checkout, "push", "-q", "-u", "origin", "main");
  return { bare, checkout };
}

/**
 * Flake 0224: a project's first opening creates its Home, and the answer can come
 * after the user has opened the phone drawer again. The gate makes that order
 * certain; on a fast machine the answer wins and the fault stays hidden.
 */
test("a phone drawer reopened before the project's Home is ready stays open", async ({
  page,
  cleanup,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const status = profileStatus(profile);
  const invoke = await authenticatedInvoke(page, status, profile);
  const root = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-drawer-home-"));
  cleanup(() => fs.rm(root, { recursive: true, force: true }));
  const { bare, checkout } = createCheckout(root);
  const project = await invoke<Project>("add_project", { gitUrl: bare, localPath: checkout });
  const projectId = project.id;
  cleanup(async () => {
    for (const { id } of await invoke<Environment[]>("get_environments", { projectId }))
      await invoke("delete_environment", { environmentId: id });
    await invoke("remove_project", { projectId });
  });
  const homeAnswer = Promise.withResolvers<void>();
  cleanup(async () => {
    homeAnswer.resolve();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });
  let homeReady = false;
  await page.route("**/__orkestrator/invoke", async (route) => {
    const request = invokeRequestBody(route.request());
    if (
      request?.command === "ensure_project_home_environment" &&
      request.args?.projectId === projectId
    ) {
      const response = await route.fetch();
      homeReady = true;
      await homeAnswer.promise;
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForGatewayRenderer(page);

  const drawer = page.getByRole("dialog", { name: "Projects and environments", exact: true });
  const openDrawer = page.getByRole("button", {
    name: "Open projects and environments",
    exact: true,
  });
  await expect(drawer.or(openDrawer).first()).toBeVisible();
  if (!(await drawer.isVisible())) await openDrawer.click();
  await drawer.getByText(project.name, { exact: true }).first().click();
  await expect(drawer).toBeHidden();
  await expect.poll(() => homeReady, { message: "the app asks for the project's Home" }).toBe(true);
  await openDrawer.click();
  await expect(drawer).toBeVisible();

  homeAnswer.resolve();
  // The header names the environment on show; the open drawer hides it from
  // the accessibility tree.
  const home = (await invoke<Environment[]>("get_environments", { projectId }))[0]!;
  await expect(
    page.getByRole("button", {
      name: new RegExp(`- ${project.name} - ${home.name}$`),
      includeHidden: true,
    }),
  ).toBeAttached();
  await expect(drawer).toBeVisible();
  await drawer.getByRole("button", { name: "Repository settings", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Repository settings", exact: true }),
  ).toBeVisible();
});
