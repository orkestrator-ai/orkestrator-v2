import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { describeWaterfall, recordRequests, waterfallSince } from "./environment-switch-timing";
import { installInteractionProbe, timeInteraction } from "./interaction-timing-probe";
import { submittedUserRow, terminalMarker, terminalShown } from "./interaction-timing-samples";

const require = createRequire(import.meta.url);

async function openFixture(page: Page, html: string) {
  await page.goto(`data:text/html,${encodeURIComponent(html)}`);
}

test("uses trusted input and records only a result that survives its frame", async ({
  context,
  page,
}) => {
  await installInteractionProbe(context);
  await openFixture(page, '<button>Go</button><div id="result" hidden>Result</div>');
  await page.evaluate(() => {
    document.querySelector("button")!.addEventListener("keydown", (event) => {
      if (!event.isTrusted || event.key !== "Enter") return;
      const result = document.querySelector<HTMLElement>("#result")!;
      result.hidden = false;
      requestAnimationFrame(() => {
        result.hidden = true;
        setTimeout(() => {
          result.hidden = false;
        }, 100);
      });
    });
  });
  await expect(
    timeInteraction(
      page,
      [{ selector: "#result" }],
      () => page.getByRole("button").dispatchEvent("keydown", { key: "Enter" }),
      30,
    ),
  ).rejects.toThrow("input never reached the page");
  const result = await timeInteraction(
    page,
    [{ selector: "#result" }],
    async () => {
      const button = page.getByRole("button");
      await button.focus();
      await button.dispatchEvent("keydown", { key: "Enter" });
      await button.press("Control+Enter");
    },
    2_000,
  );
  expect(result.durationsMs[0]).toBeGreaterThanOrEqual(100);
  await expect(
    timeInteraction(page, [{ selector: "#result" }], () => page.keyboard.press("Enter"), 500),
  ).rejects.toThrow("already showed");
});

test("pre-click network traffic stays outside the waterfall even when dispatch is delayed", async ({
  context,
  page,
}) => {
  await installInteractionProbe(context);
  const origin = "http://timing-fixture.test";
  await page.route(`${origin}/**`, (route) => {
    if (route.request().method() === "POST") return route.fulfill({ json: { result: null } });
    return route.fulfill({
      contentType: "text/html",
      body: '<button>Open</button><p id="terminal" hidden>Output</p>',
    });
  });
  const cdp = await context.newCDPSession(page);
  const requests = await recordRequests(cdp, {
    a: { id: "env-a" },
    b: { id: "env-b" },
    c: { id: "env-c" },
  });
  for (const delayMs of [0, 300]) {
    await page.goto(origin);
    await page.evaluate(() => {
      document.querySelector("button")!.addEventListener("click", async () => {
        const response = await fetch("/__orkestrator/invoke", {
          method: "POST",
          body: JSON.stringify({ command: "open_environment", args: { environmentId: "env-b" } }),
        });
        await response.text();
        document.querySelector<HTMLElement>("#terminal")!.hidden = false;
      });
    });
    const timed = await timeInteraction(
      page,
      [{ selector: "#terminal" }],
      async () => {
        await page.evaluate(async (delay) => {
          const response = await fetch("/__orkestrator/invoke", {
            method: "POST",
            body: JSON.stringify({ command: "get_projects" }),
          });
          await response.text();
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
        }, delayMs);
        await page.getByRole("button").click();
      },
      2_000,
    );
    const entries = waterfallSince(requests, timed.inputEpochMs);
    expect(entries.map(({ command }) => command)).toEqual(["open_environment"]);
    const waterfall = describeWaterfall(entries, "b", [null, null, ...timed.durationsMs]);
    expect(waterfall.parts.find(({ part }) => part === "terminal")?.tabChain).toMatchObject({
      roundTrips: 1,
      requests: [{ command: "open_environment", subject: "switch-b-t1" }],
    });
  }
});

test("uses the trusted input deadline even if the input action finishes late", async ({
  context,
  page,
}) => {
  await installInteractionProbe(context);
  await openFixture(page, '<button>Go</button><div id="result" hidden>Result</div>');
  const timed = await timeInteraction(
    page,
    [{ selector: "#result" }],
    async () => {
      await page.getByRole("button").press("Enter");
      await page.evaluate(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        document.querySelector<HTMLElement>("#result")!.hidden = false;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
    },
    50,
  );
  expect(timed.durationsMs).toEqual([null]);
});

for (const delayed of [false, true]) {
  test(`records a result shown by an animation callback for exactly one frame${delayed ? " with a delayed confirmation task" : ""}`, async ({
    context,
    page,
  }) => {
    await installInteractionProbe(context);
    await openFixture(page, '<button>Go</button><p id="result" hidden>Result</p>');
    await page.evaluate((delayConfirmation) => {
      if (delayConfirmation) {
        const post = MessagePort.prototype.postMessage;
        MessagePort.prototype.postMessage = function (message: unknown) {
          requestAnimationFrame(() => requestAnimationFrame(() => post.call(this, message, {})));
        };
      }
      const result = document.querySelector<HTMLElement>("#result")!;
      document.querySelector("button")!.addEventListener("keydown", (event) => {
        requestAnimationFrame(() => {
          result.hidden = false;
          result.dataset.shownAfter = String(performance.now() - event.timeStamp);
          requestAnimationFrame(() => {
            result.hidden = true;
            result.dataset.hiddenAfter = String(performance.now() - event.timeStamp);
          });
        });
      });
    }, delayed);
    const timed = await timeInteraction(
      page,
      [{ selector: "#result" }],
      () => page.getByRole("button").press("Enter"),
      2_000,
    );
    const result = page.locator("#result");
    await expect(result).toBeHidden();
    const { shownAfter, hiddenAfter } = await result.evaluate((element) => element.dataset);
    expect(timed.durationsMs[0]).toBeGreaterThanOrEqual(Number(shownAfter));
    expect(timed.durationsMs[0]).toBeLessThan(Number(hiddenAfter));
  });
}

test("rejects a result that appeared after arming and before trusted input", async ({
  context,
  page,
}) => {
  await installInteractionProbe(context);
  await openFixture(page, '<button>Go</button><p id="result" hidden>Result</p>');
  await expect(
    timeInteraction(
      page,
      [{ selector: "#result" }],
      async () => {
        await page.evaluate(() => {
          document.querySelector<HTMLElement>("#result")!.hidden = false;
        });
        await page.getByRole("button").press("Enter");
      },
      2_000,
    ),
  ).rejects.toThrow("already showed before its input");
});

test("waits for a fully transparent ancestor to become visible", async ({ context, page }) => {
  await installInteractionProbe(context);
  await openFixture(
    page,
    '<button>Go</button><div style="opacity: 0"><p id="result" hidden>Result</p></div>',
  );
  await page.evaluate(() => {
    const result = document.querySelector<HTMLElement>("#result")!;
    document.querySelector("button")!.addEventListener("keydown", (event) => {
      result.hidden = false;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          result.parentElement!.style.opacity = "1";
          result.dataset.revealedAfter = String(performance.now() - event.timeStamp);
        });
      });
    });
  });
  const timed = await timeInteraction(
    page,
    [{ selector: "#result" }],
    () => page.getByRole("button").press("Enter"),
    2_000,
  );
  const result = page.locator("#result");
  await expect(result).toHaveAttribute("data-revealed-after", /\d/);
  expect(timed.durationsMs[0]).toBeGreaterThanOrEqual(
    Number(await result.getAttribute("data-revealed-after")),
  );
});

test("uses the earliest visible acknowledgement and retains late Event Timing", async ({
  context,
  page,
}) => {
  await installInteractionProbe(context, () => {
    class DelayedObserver {
      constructor(private readonly callback: PerformanceObserverCallback) {}
      observe() {
        addEventListener(
          "keydown",
          (event) => {
            setTimeout(
              () =>
                this.callback(
                  {
                    getEntries: () => [
                      {
                        name: "keydown",
                        startTime: event.timeStamp,
                        processingStart: event.timeStamp + 4,
                        duration: 24,
                      },
                    ],
                  } as unknown as PerformanceObserverEntryList,
                  {} as PerformanceObserver,
                ),
              48,
            );
          },
          { once: true },
        );
      }
    }
    Object.defineProperty(window, "PerformanceObserver", { value: DelayedObserver });
  });
  await openFixture(
    page,
    '<button>Go</button><p id="later" hidden>Later</p><p id="first" hidden>First</p>',
  );
  await page.evaluate(() => {
    document.querySelector("button")!.addEventListener("keydown", () => {
      document.querySelector<HTMLElement>("#first")!.hidden = false;
      setTimeout(() => {
        document.querySelector<HTMLElement>("#later")!.hidden = false;
      }, 150);
    });
  });
  const timed = await timeInteraction(
    page,
    [{ selector: "#later" }, { selector: "#first" }],
    () => page.getByRole("button").press("Enter"),
    2_000,
    { first: true },
  );
  expect(timed.durationsMs[0]).toBeNull();
  expect(timed.durationsMs[1]).toBeGreaterThanOrEqual(0);
  expect(timed.eventDurationMs).toBe(24);
  expect(timed.inputDelayMs).toBe(4);
});

test("waits for xterm output and the user-authored row", async ({ context, page }) => {
  await installInteractionProbe(context);
  await openFixture(
    page,
    `
    <button>Go</button>
    <section data-terminal-tab-id="target"><div class="xterm-screen"><div class="xterm-rows"><div></div></div></div></section>
    <section data-testid="transcript-region"><div data-transcript-item="message" class="justify-start">MARKER</div></section>
  `,
  );
  const timed = await timeInteraction(
    page,
    [terminalShown("target"), submittedUserRow("MARKER")],
    async () => {
      await page.getByRole("button").press("Enter");
      await page.evaluate((marker) => {
        setTimeout(() => {
          document.querySelector(".xterm-rows > div")!.textContent = marker;
          const row = document.createElement("div");
          row.dataset.transcriptItem = "message";
          row.className = "rounded-xl";
          row.textContent = "MARKER";
          document.querySelector('[data-testid="transcript-region"]')!.append(row);
        }, 100);
      }, terminalMarker("target"));
    },
    2_000,
  );
  for (const duration of timed.durationsMs) expect(duration).toBeGreaterThanOrEqual(100);
});

test("timing reporter omits authenticated failure details and worker output", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "timing-reporter-"));
  const output = path.join(directory, "results.json");
  const sentinel = "fixture-session-cookie-never-publish";
  const server = createServer((request, response) => {
    if (request.url === "/login") {
      response.writeHead(200, { "set-cookie": `session=${sentinel}; Path=/` }).end();
      return;
    }
    if (request.headers.cookie !== `session=${sentinel}`) {
      response.writeHead(401).end();
      return;
    }
    response.destroy();
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    const play = require.resolve("@playwright/test");
    const reporter = path.join(import.meta.dirname, "interaction-timing-reporter.ts");
    const config = path.join(directory, "playwright.config.ts");
    await writeFile(
      config,
      `export default {
      testDir: ${JSON.stringify(directory)},
      outputDir: ${JSON.stringify(path.join(directory, "artifacts"))},
      reporter: [[${JSON.stringify(reporter)}, { outputFile: ${JSON.stringify(output)} }]],
    };`,
    );
    await writeFile(
      path.join(directory, "authenticated.spec.ts"),
      `
      import { expect, test, type Page } from ${JSON.stringify(play)};
      test("authenticated transport failure", async ({ request }) => {
        await request.get(${JSON.stringify(origin + "/login")});
        expect((await request.storageState()).cookies[0].name).toBe("session");
        try {
          await request.post(${JSON.stringify(origin + "/fail")});
        } catch (error) {
          if (!String(error).includes(${JSON.stringify(sentinel)})) return;
          console.error(String(error));
          throw error;
        }
      });
    `,
    );
    const { stdout, stderr, code } = await new Promise<{
      stdout: string;
      stderr: string;
      code: number | null;
    }>((resolve, reject) => {
      execFile(
        "bun",
        [require.resolve("@playwright/test/cli"), "test", "--config", config],
        { env: { ...process.env, FORCE_COLOR: "0" }, timeout: 20_000 },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== "number")
            reject(new Error("Reporter subprocess did not exit normally"));
          else resolve({ stdout, stderr, code: error ? Number(error.code) : 0 });
        },
      );
    });
    expect(code).toBe(1);
    expect(stdout.includes(sentinel)).toBe(false);
    expect(stderr.includes(sentinel)).toBe(false);
    expect(stdout.includes("Playwright:")).toBe(true);
    const json = await readFile(output, "utf8");
    expect(json.includes(sentinel)).toBe(false);
    expect(JSON.parse(json)).toMatchObject({ status: "failed", counts: { failed: 1 } });
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
