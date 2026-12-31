import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * A window can cross the 768px breakpoint at any time: narrowed, rotated, or
 * put into split screen. These cases cross it both ways with live pane state and
 * check that nothing remounts or forgets where it was.
 */

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1024, height: 900 };

const TERMINAL_ROWS = 200;
const TERMINAL_TOP_LINE = 50;

/** A pane in the phone's switcher; each pane's own strip holds tabs too. */
function paneSwitcherTab(page: Page, name: RegExp) {
  return page.getByRole("tablist", { name: "Split panes" }).getByRole("tab", { name });
}

function panes(page: Page) {
  const terminalPane = page.locator("[data-pane-leaf]").filter({ has: page.locator(".xterm") });
  const agentPane = page
    .locator("[data-pane-leaf]")
    .filter({ has: page.getByRole("textbox", { name: "Message Codex" }) });
  return {
    terminalPane,
    agentPane,
    terminal: terminalPane.locator(".xterm"),
    terminalRows: terminalPane.locator(".xterm-rows"),
    transcript: agentPane.getByTestId("virtuoso-scroller"),
    composer: agentPane.getByRole("textbox", { name: "Message Codex" }),
  };
}

async function firstVisibleMessage(transcript: Locator): Promise<string | null> {
  return transcript.evaluate((scroller) => {
    const top = scroller.getBoundingClientRect().top;
    for (const element of Array.from(scroller.querySelectorAll("[data-item-index]"))) {
      if (element.getBoundingClientRect().bottom > top + 1) {
        return element.textContent?.match(/Transcript message \d+\./)?.[0] ?? null;
      }
    }
    return null;
  });
}

/**
 * Scrolls the transcript away from its end the way a user does, and returns the
 * message it settles on at the top. A transcript that remounted or lost its
 * offset would show its first or its last messages instead.
 */
async function scrollTranscriptUp(page: Page, transcript: Locator): Promise<string> {
  // Opening a transcript follows it to the end; scroll only once it got there.
  await expect(transcript.getByText("Transcript message 59.")).toBeVisible();
  const box = await transcript.boundingBox();
  if (!box) throw new Error("Expected the transcript on screen");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const scrolledBack = /^Transcript message ([1-9]|[1-4]\d)\.$/;
  let settled: string | null = null;
  // Under load a wheel can land late, after a retry already wheeled again, and
  // overshoot to the first message; wheel back down then rather than failing.
  await expect(async () => {
    const before = await firstVisibleMessage(transcript);
    if (!before?.match(scrolledBack)) {
      await page.mouse.wheel(0, before === "Transcript message 0." ? 600 : -1500);
    }
    // Settled: the same message on top across two reads a moment apart.
    const current = await firstVisibleMessage(transcript);
    await page.waitForTimeout(250);
    settled = await firstVisibleMessage(transcript);
    expect(settled).toBe(current);
    expect(settled).toMatch(scrolledBack);
  }).toPass();
  return settled!;
}

/** The same element as before, so React kept the component that owns it. */
async function remember(locator: Locator, name: string) {
  await locator.evaluate((element, key) => {
    (window as unknown as Record<string, Element>)[key] = element;
  }, name);
}

async function isSameElement(locator: Locator, name: string): Promise<boolean> {
  return locator.evaluate(
    (element, key) => (window as unknown as Record<string, Element>)[key] === element,
    name,
  );
}

/**
 * Makes the terminal font come from its download alone. The app's stylesheet
 * prefers an installed copy (`local()`), which needs no request, so on a
 * machine that has one a test could not hold the font back.
 */
async function ignoreInstalledTerminalFont(page: Page) {
  await page.route(/\.css(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    const css = await response.text();
    // The dev server sends the stylesheet as a JavaScript string, so its line
    // breaks can be escaped.
    const body = css.replace(/local\([^)]*FiraCode[^)]*\)(?:\s|\\n)*,/g, "");
    await route.fulfill({
      status: response.status(),
      contentType: response.headers()["content-type"],
      body,
    });
  });
}

/** The `src` of each terminal font face the page declares. */
function terminalFontSources(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.styleSheets)
      .flatMap((sheet) => Array.from(sheet.cssRules))
      .filter((rule) => rule instanceof CSSFontFaceRule)
      .map((rule) => rule.style.getPropertyValue("src"))
      .filter((src) => src.includes("FiraCodeNerdFont")),
  );
}

/**
 * The pane tree alone, and inside the real `AppShell`, which moves its own
 * content host between layouts at the same breakpoint the pane tree moves its
 * pane hosts at.
 */
const SHELLS = [
  { name: "pane tree", path: "/pane-breakpoint" },
  { name: "in the app shell", path: "/pane-breakpoint?shell=app" },
] as const;

for (const shell of SHELLS)
  for (const mode of ["moveBefore", "appendChild fallback"] as const) {
    test(`split panes keep terminal output, scroll positions and the draft across the breakpoint (${shell.name}, ${mode})`, async ({
      page,
    }, testInfo) => {
      if (mode === "appendChild fallback") {
        // Safari and older engines have no state-preserving move.
        await page.addInitScript(() => {
          delete (Element.prototype as { moveBefore?: unknown }).moveBefore;
        });
      }
      // Each project starts on its own side of the breakpoint and crosses both ways.
      const startsOnPhone = testInfo.project.name === "mobile-chromium";
      const [start, other] = startsOnPhone ? [PHONE, DESKTOP] : [DESKTOP, PHONE];
      await page.setViewportSize(start);
      await page.goto(shell.path);
      const view = panes(page);
      if (shell.path !== "/pane-breakpoint" && start === PHONE) {
        // A phone-sized first load opens the projects drawer over the workspace.
        const drawer = page.getByRole("dialog", { name: "Projects and environments" });
        await expect(drawer).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(drawer).toHaveCount(0);
      }

      await expect(view.terminal).toHaveCount(1);
      await page.evaluate(
        (count) =>
          window.writeBreakpointTerminal!(
            Array.from({ length: count }, (_, index) => `Breakpoint row ${index}\r\n`).join(""),
          ),
        TERMINAL_ROWS,
      );
      await page.evaluate((line) => window.scrollBreakpointTerminal!(line), TERMINAL_TOP_LINE);
      const transcriptTop = await scrollTranscriptUp(page, view.transcript);
      await view.composer.click();
      await page.keyboard.type("keep this draft");
      await remember(view.terminalPane, "terminalPane");
      await remember(view.agentPane, "agentPane");
      await remember(view.terminal, "terminal");

      const expectAgentPaneKept = async (typed: string) => {
        expect(await isSameElement(view.agentPane, "agentPane")).toBe(true);
        await expect(view.composer).toHaveText(typed);
        expect(await firstVisibleMessage(view.transcript)).toBe(transcriptTop);
      };
      // xterm re-anchors its viewport by a few lines on every resize, crossing or
      // not, so the terminal is checked for still being scrolled back into its
      // history and showing it, rather than for one exact line.
      const expectTerminalPaneKept = async () => {
        expect(await isSameElement(view.terminalPane, "terminalPane")).toBe(true);
        expect(await isSameElement(view.terminal, "terminal")).toBe(true);
        // A pane that was hidden renders its rows on the frame after it shows.
        await expect(async () => {
          const terminal = (await page.evaluate(() => window.breakpointTerminalState!()))!;
          expect(terminal.firstLine).toBe("Breakpoint row 0");
          expect(terminal.lastLine).toBe(`Breakpoint row ${TERMINAL_ROWS - 1}`);
          expect(terminal.viewportY).toBeGreaterThan(0);
          expect(terminal.viewportY).toBeLessThan(terminal.baseY);
          expect(await view.terminalRows.locator(":scope > div").first().textContent()).toBe(
            `Breakpoint row ${terminal.viewportY}`,
          );
        }).toPass();
      };

      // Cross once. The composer still has focus and its caret: typing continues the draft.
      await page.setViewportSize(other);
      await expect(view.composer).toBeFocused();
      await page.keyboard.type(" and more");
      await expectAgentPaneKept("keep this draft and more");
      await expect(page.getByRole("tablist", { name: "Split panes" })).toHaveCount(
        other === PHONE ? 1 : 0,
      );
      if (other === DESKTOP) await expectTerminalPaneKept();

      // And back. The phone shows one pane at a time, so the shell pane is checked last.
      await page.setViewportSize(start);
      await expect(view.composer).toBeFocused();
      await page.keyboard.type("!");
      await expectAgentPaneKept("keep this draft and more!");
      if (start === PHONE) await paneSwitcherTab(page, /Shell/).click();
      await expectTerminalPaneKept();
    });
  }

test("switching panes on a phone keeps each pane's scroll position and the terminal's size", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile-chromium", "the pane switcher is phone-only");
  // The bundled font can arrive after the terminal opened, which then refits
  // from the fallback font's cells to the font's own (flake 10931). Hold it
  // back so that every run goes through that order.
  const regular = /FiraCodeNerdFont-Regular[^/]*\.woff2(?:\?|$)/;
  const bold = /FiraCodeNerdFont-Bold[^/]*\.woff2(?:\?|$)/;
  const releaseFont = Promise.withResolvers<void>();
  await ignoreInstalledTerminalFont(page);
  for (const font of [regular, bold]) {
    await page.route(font, async (route) => {
      await releaseFont.promise;
      await route.fallback();
    });
  }
  const transcript = page.locator('[data-pane-host="agent-pane"]').getByTestId("virtuoso-scroller");
  const terminalRows = page.locator('[data-pane-host="terminal-pane"] .xterm-rows');
  const terminalState = async () => (await page.evaluate(() => window.breakpointTerminalState!()))!;
  const terminalSize = async () => {
    const { cols, rows } = await terminalState();
    return { cols, rows };
  };
  const selectPane = async (name: RegExp) => {
    await paneSwitcherTab(page, name).click();
    await expect(paneSwitcherTab(page, name)).toHaveAttribute("aria-selected", "true");
    // A terminal refits on the frame after its pane changed. Let that pass, so
    // that a size read next is not the one from before a wrong refit.
    await page.evaluate(async () => {
      for (let frame = 0; frame < 3; frame += 1) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    });
  };

  try {
    // Both fonts are asked for, and held, before the first fit is checked. A
    // held font can hold back the load event too, so wait for the document only.
    await Promise.all([
      page.waitForRequest(regular),
      page.waitForRequest(bold),
      page.goto("/pane-breakpoint", { waitUntil: "domcontentloaded" }),
    ]);
    const sources = await terminalFontSources(page);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.filter((src) => src.includes("local("))).toEqual([]);
    // The shell pane starts hidden behind the Codex pane, yet its terminal is
    // already fitted to the pane: hidden panes stay laid out at full size.
    await expect(page.locator('[data-pane-host="terminal-pane"] .xterm')).toHaveCount(1);
    // Fitted to the phone-width pane, not left at xterm's default 80 columns.
    await expect.poll(async () => (await terminalState()).cols).toBeLessThan(80);
  } finally {
    releaseFont.resolve();
  }
  // The font's refit happens while the pane is still hidden. Only the size after
  // it is the terminal's settled one, which switching panes must not change.
  const settledSize = await page.evaluate(() => window.fittedBreakpointTerminalSize!());
  expect(settledSize.cols).toBeGreaterThan(30);
  await expect.poll(terminalSize).toEqual(settledSize);
  // From here on any resize is wrong, also one that is undone before the size
  // is next read.
  await page.evaluate(() => window.recordBreakpointTerminalResizes!());
  const terminalResizes = () => page.evaluate(() => window.breakpointTerminalResizes);
  await page.evaluate(
    (count) =>
      window.writeBreakpointTerminal!(
        Array.from({ length: count }, (_, index) => `Breakpoint row ${index}\r\n`).join(""),
      ),
    TERMINAL_ROWS,
  );
  await page.evaluate((line) => window.scrollBreakpointTerminal!(line), TERMINAL_TOP_LINE);
  const transcriptTop = await scrollTranscriptUp(page, transcript);

  for (let round = 0; round < 2; round += 1) {
    await selectPane(/Shell/);
    expect(await terminalSize()).toEqual(settledSize);
    expect(await terminalResizes()).toEqual([]);
    await expect(async () => {
      const shown = await terminalState();
      expect(shown.viewportY).toBe(TERMINAL_TOP_LINE);
      expect(await terminalRows.locator(":scope > div").first().textContent()).toBe(
        `Breakpoint row ${TERMINAL_TOP_LINE}`,
      );
    }).toPass();

    await selectPane(/Codex/);
    // Hidden again, the terminal keeps the size it has on screen.
    expect(await terminalSize()).toEqual(settledSize);
    expect(await terminalResizes()).toEqual([]);
    expect((await terminalState()).viewportY).toBe(TERMINAL_TOP_LINE);
    await expect.poll(() => firstVisibleMessage(transcript)).toBe(transcriptTop);
  }
});

test("keyboard selection and close let the real terminal retain focus", async ({
  page,
}, testInfo) => {
  await page.goto("/pane-breakpoint?keyboard");
  if (testInfo.project.name === "mobile-chromium") {
    await paneSwitcherTab(page, /Shell/).click();
  }
  const strip = page
    .locator('[data-pane-host="terminal-pane"]')
    .getByRole("tablist", { name: "Environment tabs" });
  const shell = strip.getByRole("tab", { name: /^Shell \d+$/ });
  await expect(
    page.locator('[data-pane-host="terminal-pane"] .xterm-helper-textarea').first(),
  ).toHaveCount(1);
  await shell.focus();
  await page.screenshot({
    path: `output/visual-previews/tab-focus-before-${testInfo.project.name}.png`,
  });
  await shell.press("Enter");
  await expect(shell).toHaveAttribute("aria-selected", "true");
  // The next terminal can take focus before asynchronous tab removal settles.
  // Exercise this race with TerminalContainer's real xterm input, not a stub.
  await shell.evaluate((element) => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    const inputs = document.querySelectorAll<HTMLTextAreaElement>(
      '[data-pane-host="terminal-pane"] .xterm-helper-textarea',
    );
    inputs[inputs.length - 1]?.focus();
  });
  await expect(shell).toHaveCount(0);
  await expect(strip.getByRole("tab", { name: /^Spare shell \d+$/ })).toBeVisible();
  await expect(
    page.locator('[data-pane-host="terminal-pane"] .xterm-helper-textarea'),
  ).toBeFocused();
  await page.screenshot({
    path: `output/visual-previews/tab-focus-after-${testInfo.project.name}.png`,
  });
});

test("Find from the shell menu owns paste and restores the query across environments", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto("/pane-breakpoint");
  const shell = page.locator('[data-terminal-tab-id="breakpoint-terminal"] .xterm');
  await expect(shell).toBeVisible();
  await page.evaluate(() => window.writeBreakpointTerminal!("warning"));
  await shell.click();
  await shell.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Find", exact: true }).click();
  const input = page.getByRole("textbox", { name: "Find in terminal" });
  await expect(input).toBeFocused();
  await input.fill("warning");
  const bar = page.getByRole("search", { name: "Find in terminal" });
  await expect(bar).toContainText("1 of 1");

  const accepted = await input.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(["image"], "shot.png", { type: "image/png" }));
    return element.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  });
  expect(accepted).toBe(true);
  await expect(input).toBeFocused();

  await page.evaluate(() => window.setBreakpointEnvironmentVisible!(false));
  await expect(bar).toHaveCount(0);
  await page.evaluate(() => window.writeBreakpointTerminal!("\r\nwarning"));
  await page.evaluate(() => window.setBreakpointEnvironmentVisible!(true));
  await expect(input).toHaveValue("warning");
  await expect(bar).toContainText("of 2");
  await expect(page.getByRole("search", { name: "Find in agent chat" })).toHaveCount(0);
});
