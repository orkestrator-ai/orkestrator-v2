/**
 * Lane 4 of 4 of the executable-document policy qualification: the network block
 * (`Connection-Allowlist`) against WebRTC, which the Content Security Policy does not govern.
 * Each `content-server.engines-<engine>-4.test.ts` file calls
 * {@link defineEngineLane4} for its own engine, so the test bodies exist once
 * while `bun test --parallel` still runs every engine and lane in its own
 * worker. The qualification itself is described in
 * `content-server.engines-test-support.ts`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  ARTIFACT_NETWORK_PROBE_PATH,
  ARTIFACT_NETWORK_PROBE_REQUEST_ONLY,
  ARTIFACT_SHELL_ALIVE,
} from "@orkestrator/protocol/artifact-frame-channel";
import type { Page } from "playwright-core";
import {
  SANDBOX,
  SHELL_SANDBOX,
  allowed,
  artifactFrame,
  doc,
  enginesNamed,
  fixture,
  messages,
  pause,
  registerEngineFixtures,
  useEngineBrowser,
  waitForMessages,
  waitUntil,
  type EngineSpec,
} from "./content-server.engines-test-support.js";
import {
  ESCAPE_FRAMES,
  ESCAPE_ROUTES,
  EscapeListeners,
  escapeScript,
  type EscapeFrame,
  type EscapeHits,
  type EscapeRoute,
} from "./webrtc-escape-test-support.js";

/** Routes an engine is known to open without the block. Firefox opens no TURN-over-TLS connection to a loopback listener. */
const OPEN_WITHOUT_BLOCK: Record<EngineSpec["name"], readonly EscapeRoute[]> = {
  chromium: ESCAPE_ROUTES,
  firefox: ["stunUdp", "turnTcp"],
  webkit: ESCAPE_ROUTES,
};

async function waitUntilAsync(condition: () => Promise<boolean>, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await pause(100);
  }
}

/** Registers lane 4's fixtures and tests for one engine. Call once, at a test file's top level. */
export function defineEngineLane4(engineName: EngineSpec["name"]): void {
  const listeners = new EscapeListeners();
  registerEngineFixtures(
    engineName,
    () => undefined,
    async () => {
      await listeners.start();
      return Object.fromEntries(
        ESCAPE_FRAMES.map((frame) => [
          `escape-${frame}`,
          { html: doc("<p>escape</p>", escapeScript(frame, listeners.ports)) },
        ]),
      );
    },
  );
  afterAll(() => listeners.close());

  for (const engine of enginesNamed(engineName)) {
    const engineTest = engine.executablePath ? test : test.skip;

    describe(`network block in ${engine.name}`, () => {
      const { resetObservations, openIsolated, closeIsolated, results } = useEngineBrowser(
        engine,
        () => listeners.reset(),
        {
          // Firefox leaves loopback out of ICE by default, which would make a
          // loopback listener blind to a leak that reaches real hosts.
          "media.peerconnection.ice.loopback": true,
          "media.peerconnection.ice.obfuscate_host_addresses": false,
        },
      );

      /** Whether the attacking frame ran its attempt (the frame may be gone where the engine kills it). */
      const attempted = async (page: Page) => {
        for (const frame of page.frames()) {
          const ran = await frame
            .evaluate(() => document.documentElement.hasAttribute("data-attempted"))
            .catch(() => false);
          if (ran) return true;
        }
        return false;
      };

      /** Opens the three attacking pages at once and returns what reached each listener. */
      const observe = async (
        url: (frame: EscapeFrame) => string,
        done: (hits: EscapeHits) => boolean,
      ) => {
        try {
          await resetObservations();
          const pages = await Promise.all(
            ESCAPE_FRAMES.map(async (frame) => {
              const { page } = await openIsolated(url(frame));
              await waitForMessages(page, `m.verdict === "ready"`);
              const deadline = Date.now() + 10_000;
              let ran = false;
              while (!ran && Date.now() < deadline) {
                ran = await attempted(page);
                if (!ran) await pause(50);
              }
              return { frame, ran };
            }),
          );
          // One window after the last attempt; a control ends as soon as it has what it needs.
          await waitUntil(() => done(listeners.hits()), 5_000).catch(() => undefined);
          return { hits: listeners.hits(), pages };
        } finally {
          await closeIsolated();
        }
      };

      engineTest(
        "WebRTC from the page, a child frame and a nested frame: reach the listeners without the block, never with it where the engine enforces it",
        async () => {
          // Control: the same bytes and the same Content Security Policy, without the header.
          const open = OPEN_WITHOUT_BLOCK[engine.name];
          const control = await observe(
            (frame) => {
              const target = fixture(`escape-${frame}`);
              return allowed.page(
                allowed.controlWithoutNetworkBlock(`escape-${frame}-${engine.name}`, target),
                target,
                SANDBOX,
              );
            },
            (hits) => ESCAPE_FRAMES.every((frame) => open.every((route) => hits[frame][route] > 0)),
          );
          results.escapeWithoutBlock = control.hits;
          for (const { frame, ran } of control.pages)
            expect({ frame, ran }).toEqual({ frame, ran: true });
          for (const frame of ESCAPE_FRAMES)
            for (const route of open)
              expect({ frame, route, reached: control.hits[frame][route] > 0 }).toEqual({
                frame,
                route,
                reached: true,
              });

          // The page as the application shows it: through the shell, from the content server.
          const served = await observe(
            (frame) => {
              const target = fixture(`escape-${frame}`);
              return allowed.page(target.shellUrl, target, SHELL_SANDBOX, {
                generation: target.generation,
              });
            },
            () => false,
          );
          results.escapeAsServed = served.hits;
          if (engine.name === "chromium") {
            for (const { frame, ran } of served.pages)
              expect({ frame, ran }).toEqual({ frame, ran: true });
            for (const frame of ESCAPE_FRAMES)
              for (const route of ESCAPE_ROUTES)
                expect({ frame, route, hits: served.hits[frame][route] }).toEqual({
                  frame,
                  route,
                  hits: 0,
                });
          }
        },
        90_000,
      );

      engineTest(
        "the probe says the block is enforced only where nothing got out",
        async () => {
          const probe = new URL(ARTIFACT_NETWORK_PROBE_PATH, fixture("escape-document").url).href;
          const verdict = async (url: string) => {
            const { page } = await openIsolated(allowed.page(url, null, SANDBOX));
            await waitForMessages(page, `m.data && m.data.type === "network-block"`);
            const answers = (await messages(page))
              .filter((message) => message.fromFrame)
              .map((message) => message.data as { enforced?: unknown });
            return answers.map((answer) => answer.enforced);
          };
          try {
            const [reported, requestOnly] = await Promise.all([
              verdict(probe),
              verdict(`${probe}${ARTIFACT_NETWORK_PROBE_REQUEST_ONLY}`),
            ]);
            results.networkBlockProbe = { reported, requestOnly };
            const reached = Object.values(results.escapeAsServed as EscapeHits).some((routes) =>
              Object.values(routes).some((hits) => hits > 0),
            );
            // The engine's own answer must agree with what its pages did above.
            expect(reported).toEqual([!reached]);
            expect(requestOnly).toEqual([!reached]);
            expect(reached).toBe(engine.name !== "chromium");
          } finally {
            await closeIsolated();
          }
        },
        60_000,
      );

      engineTest(
        "the shell reports a running page alive, and falls silent when the page hangs in its own process",
        async () => {
          const target = fixture("shellNavigation");
          try {
            const { page } = await openIsolated(
              allowed.page(target.shellUrl, target, SHELL_SANDBOX, {
                generation: target.generation,
              }),
            );
            const alive = async () =>
              (await messages(page)).filter(
                (message) =>
                  message.fromFrame &&
                  (message.data as { type?: string }).type === ARTIFACT_SHELL_ALIVE,
              ).length;
            await waitForMessages(page, `m.data && m.data.type === "${ARTIFACT_SHELL_ALIVE}"`);
            const frame = artifactFrame(page);
            // The application's own script left nothing for the page to find.
            expect(
              await frame.evaluate(() =>
                Array.from(document.scripts).some((script) =>
                  script.textContent?.includes('"liveness"'),
                ),
              ),
            ).toBe(false);
            const first = await alive();
            await waitUntilAsync(async () => (await alive()) > first, 10_000);
            // Playwright's Firefox and WebKit run the frame on the embedding
            // page's own thread, so a hang there stops the observer as well.
            if (engine.name !== "chromium") return;
            // Hangs the page for good, from a timer so that this call returns.
            await frame.evaluate(() => {
              setTimeout(() => {
                for (;;);
              }, 0);
            });
            await pause(500);
            const hung = await alive();
            await pause(4_500);
            expect(await alive()).toBe(hung);
          } finally {
            await closeIsolated();
          }
        },
        60_000,
      );
    });
  }
}
