import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { loadAppWithDevRetry } from "./agent-testing/dev-startup-retry";
import { dismissDockerDialogs, watchDockerCheck } from "./agent-testing/docker-startup-dialog";

/**
 * The browser agent suite's dismissal of the Docker startup dialog
 * (`agent-testing/docker-startup-dialog.ts`) in Chromium, against a stand-in
 * for the app: a page that asks the gateway whether Docker is available and
 * opens the dialog when it is not: over the page, hiding the workspace from
 * role queries and taking the focus, as the app's does. Also the wait for that
 * dialog in the suite's app loader (`agent-testing/dev-startup-retry.ts`).
 */
const APP_URL = "http://127.0.0.1:9/";

const APP = `
  <main id="workspace"><button onclick="this.textContent = 'Opened'">Workspace</button><button>Expand project Demo</button></main>
  <input aria-label="Typed" autofocus>
  <script>
    addEventListener("DOMContentLoaded", async () => {
      const response = await fetch("/__orkestrator/invoke", {
        method: "POST",
        body: JSON.stringify({ command: "check_docker", args: {} }),
      });
      const { result } = await response.json();
      if (result.available) return;
      const dialog = document.createElement("div");
      dialog.style.cssText = "position: fixed; inset: 0; background: white";
      dialog.setAttribute("role", "alertdialog");
      dialog.innerHTML = "<h2>Docker permission required</h2><button>Check again</button>";
      const go = document.createElement("button");
      go.textContent = "Continue without Docker";
      go.onclick = () => {
        if (result.stuck) return;
        dialog.remove();
        document.getElementById("workspace").removeAttribute("aria-hidden");
        document.body.dataset.dismissed = String(Number(document.body.dataset.dismissed ?? 0) + 1);
        document.querySelector("input").focus();
      };
      dialog.append(go);
      document.body.append(dialog);
      document.getElementById("workspace").setAttribute("aria-hidden", "true");
      go.focus();
    });
  </script>`;

/** The page the app shows when the dev server loses its entry module (flake 0167). */
const FAILED_APP = `
  <h1></h1>
  <script>
    console.error("[DesktopStartup] TypeError: Failed to fetch dynamically imported module: /entry.tsx");
    document.querySelector("h1").textContent = "Orkestrator couldn’t connect";
  </script>`;

interface StandIn {
  available: boolean;
  /** How long the Docker answer takes. */
  delayMs?: number;
  /** The dialog ignores its dismiss button. */
  stuck?: boolean;
  /** The first load fails to start, as in flake 0167. */
  failFirstLoad?: boolean;
}

async function serveApp(page: Page, docker: StandIn) {
  let failNextLoad = docker.failFirstLoad ?? false;
  await page.route(`${APP_URL}**`, async (route) => {
    if (!route.request().url().endsWith("/invoke")) {
      const body = failNextLoad ? FAILED_APP : APP;
      failNextLoad = false;
      return route.fulfill({ contentType: "text/html; charset=utf-8", body });
    }
    if (docker.delayMs) await new Promise((resolve) => setTimeout(resolve, docker.delayMs));
    const { available, stuck } = docker;
    return route.fulfill({ json: { result: { available, reason: null, stuck } } });
  });
}

test("the dialog is dismissed on every page and after a reload", async ({ context }) => {
  dismissDockerDialogs(context);
  for (let opened = 0; opened < 2; opened += 1) {
    const page = await context.newPage();
    await serveApp(page, { available: false });
    await page.goto(APP_URL);
    for (const load of ["first", "reloaded"]) {
      if (load === "reloaded") await page.reload();
      // The dialog may still be on its way; the count shows it opened and went.
      await expect(page.locator("body")).toHaveAttribute("data-dismissed", "1");
      await page.getByRole("button", { name: "Workspace" }).click();
      await expect(page.getByRole("button", { name: "Opened" })).toBeVisible();
    }
  }
});

test("raw keyboard input is safe once a late Docker answer has settled", async ({ page }) => {
  await serveApp(page, { available: false, delayMs: 1_000 });
  const docker = watchDockerCheck(page);
  await page.goto(APP_URL);
  await expect(page.getByRole("button", { name: "Workspace" })).toBeVisible();
  await docker.settle();
  docker.stop();
  // `keyboard` runs no locator handler, so an open dialog would take this.
  await page.keyboard.type("typed");
  expect(await page.getByLabel("Typed").inputValue()).toBe("typed");
  expect(await page.locator("body").getAttribute("data-dismissed")).toBe("1");
});

for (const failFirstLoad of [false, true]) {
  const load = failFirstLoad ? "its retry of a failed load" : "a normal load";
  test(`the app loader waits for a late Docker answer after ${load}`, async ({ page }) => {
    await serveApp(page, { available: false, delayMs: 1_000, failFirstLoad });
    const annotations: TestInfo["annotations"] = [];
    await loadAppWithDevRetry(page, { annotations }, () => page.goto(APP_URL));
    await page.keyboard.type("typed");
    expect(await page.getByLabel("Typed").inputValue()).toBe("typed");
    expect(await page.locator("body").getAttribute("data-dismissed")).toBe("1");
    expect(annotations.map(({ type }) => type)).toEqual(failFirstLoad ? ["retry"] : []);
  });
}

test("a dialog that stays open fails the wait and is named", async ({ page }) => {
  await serveApp(page, { available: false, stuck: true });
  const docker = watchDockerCheck(page);
  await page.goto(APP_URL);
  await expect(docker.settle()).rejects.toThrow("The Docker startup dialog is still open");
  docker.stop();
});

test("a host with Docker is left as it is", async ({ page }) => {
  await serveApp(page, { available: true });
  const docker = watchDockerCheck(page);
  await page.goto(APP_URL);
  await docker.settle();
  docker.stop();
  await expect(page.getByRole("button", { name: "Workspace" })).toBeVisible();
  expect(await page.locator("body").getAttribute("data-dismissed")).toBeNull();
});

test("other startup dialogs stay open", async ({ context }) => {
  dismissDockerDialogs(context);
  const page = await context.newPage();
  await page.setContent(`
    <div role="alertdialog"><button onclick="this.parentElement.remove()">Continue without GitHub CLI</button></div>
    <button>Workspace</button>`);
  await page.getByRole("button", { name: "Workspace" }).click();
  await expect(page.getByRole("button", { name: "Continue without GitHub CLI" })).toBeVisible();
});
