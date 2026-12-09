import { expect, test, type Locator, type Page } from "@playwright/test";

const installCommand =
  "curl -fsSL https://orkestrator.dev/install.sh | bash -s -- --tailscale-serve --allowed-origins https://orkestrator.dev,https://www.orkestrator.dev";

const cliCommand = "bunx orkestrator --help";
const releaseApi = "https://api.github.com/repos/orkestrator-ai/orkestrator-v2/releases/latest";
const releaseDownloads =
  "https://github.com/orkestrator-ai/orkestrator-v2/releases/download/v2.40.0";
const macDmg = "orkestrator-v2-mac-arm64.dmg";
const armAppImage = "orkestrator-v2-linux-arm64.AppImage";
const x64AppImage = "orkestrator-v2-linux-x86_64.AppImage";
const pacmanPackage = "orkestrator-v2-linux-x64.pacman";

function mockRelease(page: Page, assets: string[]) {
  return page.route(releaseApi, (route) =>
    route.fulfill({
      headers: { "access-control-allow-origin": "*" },
      json: { tag_name: "v2.40.0", assets: assets.map((name) => ({ name, state: "uploaded" })) },
    }),
  );
}

function setBrowserPlatform(page: Page, platform: string, userAgent: string) {
  return page.addInitScript(
    ({ platform, userAgent }) => {
      Object.defineProperty(navigator, "platform", { value: platform });
      Object.defineProperty(navigator, "userAgent", { value: userAgent });
      Object.defineProperty(navigator, "userAgentData", { value: undefined });
    },
    { platform, userAgent },
  );
}

test.beforeEach(async ({ page }) => {
  await mockRelease(page, [macDmg, x64AppImage, armAppImage, pacmanPackage]);
});

test("landing loads the connection screen only after keyboard login", async ({ page }) => {
  const connectionChunks: string[] = [];
  page.on("request", (request) => {
    if (/\/PublicApp-[^/]+\.js$/.test(request.url())) connectionChunks.push(request.url());
  });
  let releaseChunk = () => {};
  const chunkGate = new Promise<void>((resolve) => {
    releaseChunk = resolve;
  });
  await page.route(/\/PublicApp-[^/]+\.js$/, async (route) => {
    await chunkGate;
    await route.continue();
  });

  try {
    await page.goto("/");
    await expect(
      page.getByRole("heading", { name: "Docker containers provide isolation." }),
    ).toBeVisible();
    await expect(page.getByLabel("Backend address")).toHaveCount(0);
    expect(connectionChunks).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );

    const login = page.getByRole("link", { name: "Log in", exact: true });
    await login.focus();
    await expect(login).toBeFocused();
    await login.press("Enter");
    await expect(page).toHaveURL(/\/connect$/);
    await expect(page.locator(".public-app-loading")).toBeVisible();
    releaseChunk();
    await expect(page.getByLabel("Backend address")).toBeVisible();
    await expect(page.getByLabel("Gateway token", { exact: true })).toBeVisible();
    await expect(page).toHaveTitle("Orkestrator · Connect");
    expect(connectionChunks).toHaveLength(1);

    await page.getByRole("link", { name: "Orkestrator home" }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("button", { name: "Copy install command" })).toBeVisible();
    await expect(page).toHaveTitle("Orkestrator · Contained, graph-based agentic development");
  } finally {
    releaseChunk();
    await page.unrouteAll({ behavior: "wait" });
  }
});

for (const pathname of ["/connect", "/connect/"]) {
  test(`direct load and reload of ${pathname} shows the connection form`, async ({ page }) => {
    await page.goto(pathname);
    await expect(page.getByLabel("Backend address")).toBeVisible();
    await expect(page).toHaveTitle("Orkestrator · Connect");
    await page.reload();
    await expect(page.getByLabel("Backend address")).toBeVisible();
    await expect(page.getByLabel("Gateway token", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Connect directly" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Orkestrator home" })).toHaveAttribute("href", "/");
    await expect(page).toHaveTitle("Orkestrator · Connect");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}

for (const pathname of ["/releases", "/releases/"]) {
  test(`direct load and reload of ${pathname} shows the Releases page`, async ({ page }) => {
    await page.goto(pathname);
    await expect(
      page.getByRole("heading", { level: 1, name: /What.s new in Orkestrator/ }),
    ).toBeVisible();
    await expect(page).toHaveTitle("Orkestrator · Releases");
    await expect(
      page.getByRole("list", { name: "Recent releases, newest first" }).getByRole("article"),
    ).toHaveCount(5);
    await page.reload();
    await expect(
      page.getByRole("heading", { level: 1, name: /What.s new in Orkestrator/ }),
    ).toBeVisible();
    await expect(page).toHaveTitle("Orkestrator · Releases");
    await expect(page.getByLabel("Backend address")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}

test("the footer Releases link opens the Releases page and the brand returns home", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Footer" })
    .getByRole("link", { name: "Releases" })
    .click();
  await expect(page).toHaveURL(/\/releases$/);
  await expect(
    page.getByRole("heading", { level: 1, name: /What.s new in Orkestrator/ }),
  ).toBeVisible();
  await expect(page).toHaveTitle("Orkestrator · Releases");

  await page.getByRole("banner").getByRole("link", { name: "Orkestrator home" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("button", { name: "Copy install command" })).toBeVisible();
  await expect(page).toHaveTitle("Orkestrator · Contained, graph-based agentic development");
});

test("copies the displayed commands with independent confirmations", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  const headless = page.getByRole("region", { name: "Headless backend" });
  const cli = page.getByRole("region", { name: "Command line" });
  const copyInstall = headless.getByRole("button", { name: "Copy install command" });
  const copyCli = cli.getByRole("button", { name: "Copy CLI command" });
  await expect(headless.locator(".install-command code")).toHaveText(`$ ${installCommand}`);
  await expect(cli.locator(".install-command code")).toHaveText(`$ ${cliCommand}`);

  await copyInstall.click();
  await expect(headless.getByRole("button", { name: "Install command copied" })).toBeVisible();
  await expect(copyCli).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(installCommand);
  await expect(copyInstall).toBeVisible();

  await copyCli.click();
  await expect(cli.getByRole("button", { name: "CLI command copied" })).toBeVisible();
  await expect(copyInstall).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(cliCommand);
  await expect(copyCli).toBeVisible();
});

test("uses the ARM64 download when it is the only published installer", async ({ page }) => {
  await setBrowserPlatform(page, "Linux aarch64", "Mozilla/5.0 (X11; Linux aarch64)");
  await mockRelease(page, [armAppImage]);
  await page.goto("/");
  const primary = page.getByRole("link", { name: "Download for Linux", exact: true });
  await expect(primary).toHaveCount(2);
  for (const link of await primary.all()) {
    await expect(link).toHaveAttribute("href", `${releaseDownloads}/${armAppImage}`);
  }
  await expect(page.locator("#download .download-grid a")).toHaveCount(1);
  await expect(page.getByText("Matches your Linux architecture")).toBeVisible();
  await expect(page.locator(`a[href$="${x64AppImage}"], a[href$="${pacmanPackage}"]`)).toHaveCount(
    0,
  );
});

test("offers the list when Stable lacks a visitor's Linux architecture", async ({ page }) => {
  await setBrowserPlatform(page, "Linux x86_64", "Mozilla/5.0 (X11; Linux x86_64)");
  await mockRelease(page, [armAppImage]);
  await page.goto("/");
  await expect(
    page.getByText("The latest Stable release has no AppImage", { exact: false }),
  ).toBeVisible();
  const primary = page.getByRole("link", { name: "Download Orkestrator" });
  await expect(primary).toHaveCount(2);
  await expect(primary.first()).toHaveAttribute("href", "#download");
  await expect(page.locator("#download .download-grid a")).toHaveAttribute(
    "href",
    `${releaseDownloads}/${armAppImage}`,
  );
  await expect(page.locator(`a[href$="${x64AppImage}"], a[href$="${pacmanPackage}"]`)).toHaveCount(
    0,
  );
});

for (const { label, platform, userAgent } of [
  {
    label: "Intel Mac",
    platform: "MacIntel",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  },
  {
    label: "Mac with no architecture hint",
    platform: "macOS",
    userAgent: "Mozilla/5.0 (Macintosh)",
  },
  {
    label: "Linux with no architecture hint",
    platform: "Linux",
    userAgent: "Mozilla/5.0 (X11; Linux)",
  },
]) {
  test(`offers explicit installer requirements on ${label}`, async ({ page }) => {
    await setBrowserPlatform(page, platform, userAgent);
    await page.goto("/");
    await expect(page.getByRole("link", { name: "See all downloads" })).toHaveAttribute(
      "href",
      "#download",
    );
    await expect(page.getByRole("link", { name: "Download Orkestrator" }).first()).toHaveAttribute(
      "href",
      "#download",
    );
    const mac = page.getByRole("link", {
      name: /Download for macOS, Apple Silicon · macOS 13 or later/,
    });
    await expect(mac).toHaveAttribute("href", `${releaseDownloads}/${macDmg}`);
    await expect(page.locator("#download [data-recommended]")).toHaveCount(0);
  });
}

test("keeps the GitHub release fallback when availability cannot be checked", async ({ page }) => {
  await page.route(releaseApi, (route) =>
    route.fulfill({ status: 503, headers: { "access-control-allow-origin": "*" } }),
  );
  await page.goto("/");
  await expect(page.getByRole("status")).toHaveText(/Could not check desktop downloads/);
  await expect(
    page.getByRole("link", { name: "View the latest Stable release on GitHub" }),
  ).toHaveAttribute("href", "https://github.com/orkestrator-ai/orkestrator-v2/releases/latest");
  await expect(page.locator("#download .download-grid a")).toHaveCount(0);
});

test("keeps release links out of the list while loading and when Stable has no installers", async ({
  page,
}) => {
  let finishLookup = () => {};
  const pendingLookup = new Promise<void>((resolve) => {
    finishLookup = resolve;
  });
  await page.route(releaseApi, async (route) => {
    await pendingLookup;
    await route.fulfill({
      headers: { "access-control-allow-origin": "*" },
      json: { tag_name: "v2.40.0", assets: [] },
    });
  });
  try {
    await page.goto("/#download");
    await expect(page.getByRole("status")).toHaveText("Checking the latest Stable release…");
    await expect(page.locator("#download .download-grid a")).toHaveCount(0);
  } finally {
    finishLookup();
  }
  await expect(page.getByRole("status")).toHaveText(/no desktop installers listed/);
  await expect(page.locator("#download .download-grid a")).toHaveCount(0);
});

test("keeps both header actions inside a 320px viewport on both pages", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  for (const path of ["/", "/releases"]) {
    await page.goto(path);
    const header = page.getByRole("banner");
    for (const name of ["Orkestrator home", "Log in", "Download"]) {
      const link = header.getByRole("link", { name, exact: true });
      await expect(link).toBeInViewport({ ratio: 1 });
      const box = (await link.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(320);
    }
    const login = header.getByRole("link", { name: "Log in" });
    await login.focus();
    await page.keyboard.press("Tab");
    const download = header.getByRole("link", { name: "Download" });
    await expect(download).toBeFocused();
    await expect(download).toHaveCSS("outline-style", "solid");
  }
  await page.getByRole("banner").getByRole("link", { name: "Download" }).click();
  await expect(page).toHaveURL(/\/#download$/);
  await expect(page.getByRole("heading", { name: "Get the desktop app." })).toBeInViewport();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Get the desktop app." })).toBeInViewport();
});

function textContrast(link: Locator) {
  return link.evaluate((element) => {
    const style = getComputedStyle(element);
    const luminance = (color: string) => {
      const channels = color.match(/\d+/g)!.map((value) => {
        const srgb = Number(value) / 255;
        return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      });
      const [red, green, blue] = channels;
      return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
    };
    const [dark, light] = [luminance(style.color), luminance(style.backgroundColor)].sort(
      (first, second) => first - second,
    );
    return (light! + 0.05) / (dark! + 0.05);
  });
}

test("keeps the header Download text above 4.5:1 at rest and on hover", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const download = page.getByRole("banner").getByRole("link", { name: "Download" });
  expect(await textContrast(download)).toBeGreaterThanOrEqual(4.5);
  await download.hover();
  expect(await textContrast(download)).toBeGreaterThanOrEqual(4.5);
});

for (const [fragment, name] of [
  ["graphs", "Build pipelines"],
  ["multi-review", "Multi Review"],
]) {
  test(`opens the correct tour tab from /#${fragment}`, async ({ page }) => {
    await page.goto(`/#${fragment}`);
    await expect(
      page.getByRole("heading", { name: /Work moves through a graph/ }),
    ).toBeInViewport();
    await expect(page.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tabpanel", { name })).toBeVisible();
  });
}

test("wraps tour tabs, resolves every panel, and skips decorative scrollers", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/#tour");
  const pipeline = page.getByRole("tab", { name: "Build pipelines" });
  const kanban = page.getByRole("tab", { name: /Kanban/ });
  await pipeline.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(kanban).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(pipeline).toBeFocused();

  for (const tab of await page
    .getByRole("tablist", { name: "Product tour" })
    .getByRole("tab")
    .all()) {
    await expect(tab).toBeFocused();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    const relations = await page.getByRole("tab").evaluateAll((tabs) =>
      tabs.map((tab) => {
        const panel = document.getElementById(tab.getAttribute("aria-controls") ?? "");
        return {
          labelled: panel?.getAttribute("aria-labelledby") === tab.id,
          hidden: panel?.hidden,
          selected: tab.getAttribute("aria-selected") === "true",
        };
      }),
    );
    for (const { labelled, hidden, selected } of relations) {
      expect(labelled).toBe(true);
      expect(hidden).toBe(!selected);
    }
    const panel = page.getByRole("tabpanel");
    const scroller = panel.locator(".app-canvas, .app-board");
    if (await scroller.count()) {
      expect(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      await scroller.hover();
      await page.mouse.wheel(180, 0);
      await expect.poll(() => scroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    }
    await page.keyboard.press("Tab");
    await expect(panel).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(panel.locator(".app-body :focus")).toHaveCount(0);
    await expect(panel).not.toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(panel).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(tab).toBeFocused();
    await page.keyboard.press("ArrowRight");
  }
});
