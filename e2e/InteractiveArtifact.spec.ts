/**
 * Interactive artifacts running in their transcript row: the real card, viewer
 * shell, content server and frame runtime over a fake backend. Only the
 * publication and its authored page are synthetic.
 */
import { expect, test, type FrameLocator, type Page } from "@playwright/test";
import { artifactFrameRuntimeScript } from "@orkestrator/protocol/artifact-frame-channel";
import { artifactDocumentBaseStyle } from "@orkestrator/protocol/artifact-theme-defaults";
import { LoopbackArtifactContentServer } from "../apps/backend/src/core/transcript-artifacts/content-server";
import { sha256Hex } from "../apps/backend/src/core/transcript-artifacts/dependency-manifest";
import {
  buildInteractiveCsp,
  inlineScriptHash,
} from "../apps/backend/src/core/transcript-artifacts/interactive-csp";
import { chooseArtifactView } from "./artifact-menu";

const NONCE = "nonce_interactive_e2e";
const STATE = "[data-artifact-interactive-state]";
const SHELL = "iframe[data-artifact-live-frame]";

const AUTHORED_SCRIPT = `(() => {
  const tasks = document.getElementById("tasks");
  const minutes = document.getElementById("minutes");
  const bars = document.getElementById("bars");
  const draw = () => {
    const values = [1, 1.6, 0.7, 1.3].map((weight) => Math.round(weight * tasks.value * minutes.value));
    const most = Math.max(1, ...values);
    bars.replaceChildren(...values.map((value, index) => {
      const row = document.createElement("div");
      row.className = "row";
      row.innerHTML = "<span>" + ["Build", "Review", "Verify", "Fix"][index] + "</span><i></i><b>" + value + " min</b>";
      row.querySelector("i").style.width = (60 * value) / most + "%";
      return row;
    }));
    document.getElementById("total").textContent = values.reduce((sum, value) => sum + value, 0) + " min";
  };
  tasks.addEventListener("input", draw);
  minutes.addEventListener("input", draw);
  document.getElementById("more").addEventListener("click", () => {
    document.getElementById("extra").hidden = false;
  });
  document.getElementById("docs").addEventListener("click", () => {
    window.orkestratorArtifact.requestLink("https://example.com/docs", "docs");
  });
  document.getElementById("away").addEventListener("click", () => {
    location.href = "https://example.com/away";
  });
  const corner = document.getElementById("corner");
  corner.addEventListener("click", () => {
    corner.textContent = "Reset " + (Number(corner.textContent.slice(6)) + 1);
  });
  draw();
})();`;

function preparedPage(artifactId: string): { bytes: Uint8Array; csp: string } {
  const runtime = artifactFrameRuntimeScript({ artifactId, revision: 1, nonce: NONCE });
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<style>${artifactDocumentBaseStyle()}</style>
<style>
body{margin:0;font:14px/1.5 var(--ork-font-sans,system-ui);color:var(--ork-foreground)}
h1{font-size:16px;margin:0 0 4px}p{margin:0 0 12px;color:var(--ork-muted-foreground)}
.controls{display:flex;flex-wrap:wrap;gap:12px 24px;margin-bottom:12px}
.row{display:flex;align-items:center;gap:8px;margin:6px 0}.row span{width:56px;color:var(--ork-muted-foreground)}
.row i{height:16px;border-radius:0 4px 4px 0;background:var(--ork-chart-1,#4f7fe0)}
#extra{height:320px}
#corner{position:absolute;top:0;right:0;height:24px}
</style></head><body>
<button id="corner">Reset 0</button>
<h1>How long will the queue take?</h1><p>Drag a slider to change the estimate.</p>
<div class="controls"><label>Tasks <input id="tasks" type="range" min="1" max="20" value="8"></label>
<label>Minutes each <input id="minutes" type="range" min="1" max="60" value="12"></label></div>
<div id="bars"></div><p>Total <output id="total"></output></p>
<button id="more">More</button> <button id="docs">Docs</button> <button id="away">Away</button>
<div id="extra" hidden>Extra detail</div>
<script>${runtime}</script><script>${AUTHORED_SCRIPT}</script></body></html>`;
  return {
    bytes: new TextEncoder().encode(html),
    csp: buildInteractiveCsp([inlineScriptHash(runtime), inlineScriptHash(AUTHORED_SCRIPT)], []),
  };
}

let server: LoopbackArtifactContentServer;

test.beforeAll(async ({ baseURL }) => {
  const application = new URL(baseURL!).origin;
  server = await LoopbackArtifactContentServer.start({
    frameAncestors: [application],
    applicationOrigins: [application],
  });
});

test.afterAll(async () => {
  await server?.close();
});

interface Sessions {
  opened: number;
  closed: string[];
}

async function open(page: Page, interactive = 1, count = 0): Promise<Sessions> {
  const sessions: Sessions = { opened: 0, closed: [] };
  await page.exposeFunction("__openLiveSession", ({ artifactId }: { artifactId: string }) => {
    sessions.opened++;
    const document = preparedPage(artifactId);
    const live = server.mint({
      artifactId,
      revision: 1,
      preparedSha256: sha256Hex(document.bytes),
      contentSecurityPolicy: document.csp,
      load: async () => document.bytes,
      authorize: async () => true,
    });
    return {
      contentUrl: live.url,
      shellUrl: live.shellUrl,
      expiresAt: live.expiresAt,
      preparedSha256: sha256Hex(document.bytes),
      artifactId,
      revision: 1,
      generation: live.generation,
      readinessNonce: NONCE,
    };
  });
  await page.exposeFunction("__closeLiveSession", ({ generation }: { generation: string }) => {
    sessions.closed.push(generation);
  });
  await page.goto(
    `/static-html-artifact?count=${count}&interactive=${interactive}&live=${encodeURIComponent(server.status().origin!)}`,
  );
  return sessions;
}

async function running(page: Page, index = 0): Promise<FrameLocator> {
  const row = page.locator('[data-artifact-interactive-state="running"]').nth(index);
  await expect(row).toBeVisible({ timeout: 30_000 });
  return row.frameLocator(SHELL).frameLocator("iframe");
}

const heightOf = (page: Page) =>
  page
    .locator(SHELL)
    .first()
    .evaluate((element) => element.getBoundingClientRect().height);

test.describe("interactive HTML in its row", () => {
  test("runs without a click, in the theme and at its own height", async ({ page }, testInfo) => {
    const sessions = await open(page);
    const content = await running(page);
    await expect(content.locator("#total")).toHaveText("442 min");
    await expect(page.locator('[data-artifact-capture="true"]')).toHaveCount(0);
    await page.screenshot({
      path: `output/visual-previews/interactive-inline-${testInfo.project.name}.png`,
    });

    await content.locator("#tasks").fill("16");
    await expect(content.locator("#total")).toHaveText("883 min");

    // Nothing behind the page: the transcript shows through in the app's colours.
    const look = await content.locator("body").evaluate((body) => ({
      canvas: getComputedStyle(document.documentElement).backgroundColor,
      page: getComputedStyle(body).backgroundColor,
      scheme: getComputedStyle(document.documentElement).colorScheme,
      overflow: document.documentElement.scrollHeight - document.documentElement.clientHeight,
    }));
    expect(look).toMatchObject({ canvas: "rgba(0, 0, 0, 0)", page: "rgba(0, 0, 0, 0)" });
    expect(look.scheme).toBe("dark");
    await expect
      .poll(() => content.locator("html").evaluate((root) => root.scrollHeight - root.clientHeight))
      .toBeLessThanOrEqual(1);

    const before = await heightOf(page);
    const { opened, closed } = { ...sessions, closed: [...sessions.closed] };
    await content.locator("#more").click();
    await expect.poll(() => heightOf(page)).toBeGreaterThan(before + 300);
    expect(sessions).toEqual({ opened, closed });
  });

  test("keeps the sandbox and the shell between the page and the application", async ({ page }) => {
    await open(page);
    const content = await running(page);
    const shell = page.locator(SHELL);
    await expect(shell).toHaveAttribute("sandbox", "allow-scripts allow-same-origin");
    await expect(page.frameLocator(SHELL).locator("iframe")).toHaveAttribute(
      "sandbox",
      "allow-scripts",
    );
    expect(await content.locator("body").evaluate(() => window.origin)).toBe("null");
    expect(
      await content.locator("body").evaluate(async () => {
        try {
          await fetch("https://example.com/");
          return "reached";
        } catch {
          return "blocked";
        }
      }),
    ).toBe("blocked");
  });

  test("Stop shows the saved preview and Run starts it again", async ({ page }) => {
    const sessions = await open(page);
    await running(page);
    // The fixture runs in StrictMode, whose first mount closes a session of its own.
    const live = () => sessions.opened - sessions.closed.length;
    await expect.poll(live).toBe(1);
    await page.getByRole("button", { name: "Stop interactive" }).click();
    await expect(page.locator('[data-artifact-capture="true"]')).toBeVisible();
    await expect(page.locator(SHELL)).toHaveCount(0);
    await expect.poll(live).toBe(0);
    await page.getByRole("button", { name: "Run interactive" }).click();
    await running(page);
    await chooseArtifactView(page, "Source");
    await expect(page.locator(SHELL)).toHaveCount(0);
    await expect.poll(live).toBe(0);
  });

  test("a control in the page's top right corner and the actions above it both work", async ({
    page,
  }) => {
    await open(page);
    const content = await running(page);
    const corner = content.locator("#corner");
    const toolbar = page.getByRole("toolbar", { name: "Artifact actions" });
    const box = (await corner.boundingBox())!;
    const frame = (await page.locator(SHELL).boundingBox())!;
    // Flush with the corner, where the actions used to be drawn.
    expect(Math.round(box.y - frame.y)).toBe(0);
    expect(Math.round(frame.x + frame.width - box.x - box.width)).toBe(0);
    const actions = (await toolbar.boundingBox())!;
    expect(actions.y + actions.height).toBeLessThanOrEqual(frame.y);

    // Raw input at the point, not `click()`: whatever is on top receives it.
    const touch = await page.evaluate(() => navigator.maxTouchPoints > 0);
    const press = (x: number, y: number) =>
      touch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
    const x = box.x + box.width / 2;
    for (const y of [box.y + 3, box.y + box.height / 2, box.y + box.height - 3]) await press(x, y);
    await expect(corner).toHaveText("Reset 3");

    const stop = page.getByRole("button", { name: "Stop interactive" });
    const target = (await stop.boundingBox())!;
    await press(target.x + target.width / 2, target.y + target.height / 2);
    await expect(page.locator(SHELL)).toHaveCount(0);
    await expect(page.locator('[data-artifact-capture="true"]')).toBeVisible();
  });

  test("a page that tries to leave is stopped, and Retry starts it afresh", async ({ page }) => {
    await open(page);
    const content = await running(page);
    await content.locator("#away").click();
    await expect(page.getByText("tried to navigate or reload and was stopped")).toBeVisible();
    await expect(page.locator(SHELL)).toHaveCount(0);
    await expect(page.locator('[data-artifact-capture="true"]')).toBeVisible();
    await page.getByRole("button", { name: "Retry" }).click();
    await running(page);
  });

  test("a link asks the reader first", async ({ page }) => {
    await open(page);
    const content = await running(page);
    await content.locator("#docs").click();
    await expect(page.locator('[data-artifact-link-request="true"]')).toContainText(
      "Open example.com",
    );
  });

  test("a few run at once; the others say so and can take a turn", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1100, height: 3200 });
    const sessions = await open(page, 5);
    await expect(page.locator('[data-artifact-interactive-state="running"]')).toHaveCount(3);
    const deferred = page.locator('[data-artifact-interactive-state="deferred"]');
    await expect(deferred).toHaveCount(2);
    await expect(deferred.first().locator('[data-artifact-capture="true"]')).toBeVisible();
    await deferred.first().screenshot({
      path: `output/visual-previews/interactive-deferred-${testInfo.project.name}.png`,
    });
    await deferred.first().getByRole("button", { name: "Run this one" }).click();
    await expect(page.locator(STATE).nth(3)).toHaveAttribute(
      "data-artifact-interactive-state",
      "running",
    );
    await expect(page.locator('[data-artifact-interactive-state="running"]')).toHaveCount(3);
    await expect.poll(() => sessions.opened - sessions.closed.length).toBe(3);
    // The latest request wins however many rows were asked for before it.
    for (let press = 0; press < 5; press++) {
      const states = await page
        .locator(STATE)
        .evaluateAll((rows) =>
          rows.map((row) => row.getAttribute("data-artifact-interactive-state")),
        );
      const row = page.locator(STATE).nth(states.indexOf("deferred"));
      await row.getByRole("button", { name: "Run this one" }).click();
      await expect(row).toHaveAttribute("data-artifact-interactive-state", "running");
      await expect(page.locator('[data-artifact-interactive-state="running"]')).toHaveCount(3);
    }
  });
});
