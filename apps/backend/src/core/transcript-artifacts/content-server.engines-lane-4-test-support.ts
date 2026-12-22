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
  knownToEnforceNetworkBlock,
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

/**
 * A page that tries to take the liveness port and answer for itself: it offers a
 * port of its own in a made-up message, and replaces everything the responder
 * could look up once the real port arrives.
 */
const TAKEOVER_SCRIPT = `
  const root = document.documentElement;
  const shell = window.parent;
  const stolen = (how) => root.setAttribute("data-stolen", how);
  const refused = [];
  // An engine may refuse one step; the rest are still tried.
  const step = (name, run) => { try { run(); } catch (error) { refused.push(name + ":" + error.name); } };
  step("forge", () => {
    const own = new MessageChannel();
    own.port1.onmessage = () => stolen("forged port used");
    const data = { channel: "orkestrator-artifact", v: 1, type: "liveness" };
    window.dispatchEvent(new MessageEvent("message", { source: shell, data, ports: [own.port2] }));
    own.port1.postMessage("ping");
  });
  step("ports", () => {
    const { get } = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "ports");
    Object.defineProperty(MessageEvent.prototype, "ports", { configurable: true, get() {
      const ports = get.call(this);
      if (ports.length) stolen("ports read");
      return ports;
    } });
  });
  step("onmessage", () => Object.defineProperty(MessagePort.prototype, "onmessage",
    { configurable: true, set() { stolen("onmessage"); } }));
  step("postMessage", () => { MessagePort.prototype.postMessage = () => stolen("postMessage"); });
  step("stop", () => { Event.prototype.stopImmediatePropagation = () => {}; });
  step("apply", () => { Reflect.apply = () => stolen("apply"); });
  step("listener", () => window.addEventListener("message", (event) => {
    if (event.source === shell && event.data && event.data.type === "liveness") stolen("event seen");
  }, true));
  step("parent", () => { window.parent = window; });
  root.setAttribute("data-refused", refused.join(" "));
`;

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
      return {
        ...Object.fromEntries(
          ESCAPE_FRAMES.map((frame) => [
            `escape-${frame}`,
            { html: doc("<p>escape</p>", escapeScript(frame, listeners.ports)) },
          ]),
        ),
        takeover: { html: doc("<p>takeover</p>", TAKEOVER_SCRIPT) },
      };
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

      /** Opens the attacking pages at once and returns what reached each listener. */
      const observe = async (
        url: (frame: EscapeFrame) => string,
        done: (hits: EscapeHits) => boolean,
        attacking: readonly EscapeFrame[] = ESCAPE_FRAMES,
      ) => {
        try {
          await resetObservations();
          const pages = await Promise.all(
            attacking.map(async (frame) => {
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

      /** The page as the application shows it: through the shell, from the content server. */
      const asServed = (frame: EscapeFrame) => {
        const target = fixture(`escape-${frame}`);
        return allowed.page(target.shellUrl, target, SHELL_SANDBOX, {
          generation: target.generation,
        });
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

          const served = await observe(asServed, () => false);
          results.escapeAsServed = served.hits;
          if (knownToEnforceNetworkBlock(engine, results.version)) {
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
        "the probe says the block is enforced only on the browser's own report, and only where nothing got out",
        async () => {
          const probe = new URL(ARTIFACT_NETWORK_PROBE_PATH, fixture("escape-document").url).href;
          const served = await fetch(probe);
          // The same page and policy without the header. Its other requests fail for reasons of
          // their own, which must not be mistaken for the block.
          const withoutHeader = allowed.controlWithoutNetworkBlock(`probe-${engine.name}`, {
            bytes: new Uint8Array(await served.arrayBuffer()),
            policy: served.headers.get("content-security-policy")!,
          });
          const verdict = async (url: string, init?: () => void) => {
            const { page } = await openIsolated(allowed.page(url, null, SANDBOX), init);
            await waitForMessages(page, `m.data && m.data.type === "network-block"`);
            return (await messages(page))
              .filter((message) => message.fromFrame)
              .map((message) => (message.data as { enforced?: unknown }).enforced);
          };
          let answers: Record<"served" | "noHeader" | "noReports", unknown[]>;
          try {
            const [asIs, noHeader, noReports] = await Promise.all([
              verdict(probe),
              verdict(withoutHeader),
              // Blocked or not, a browser that cannot say so has not said so.
              verdict(probe, () => Reflect.deleteProperty(window, "ReportingObserver")),
            ]);
            answers = { served: asIs, noHeader, noReports };
          } finally {
            await closeIsolated();
          }
          results.networkBlockProbe = answers;
          expect(answers.noHeader).toEqual([false]);
          expect(answers.noReports).toEqual([false]);
          expect(answers.served).toHaveLength(1);

          // What the engine then does with a page, measured here and not taken from its name.
          const { hits, pages } = await observe(asServed, () => false, ["document"]);
          expect(pages).toEqual([{ frame: "document", ran: true }]);
          const reached = Object.values(hits.document).some((count) => count > 0);
          if (answers.served[0] === true) expect(reached).toBe(false);
          if (knownToEnforceNetworkBlock(engine, results.version))
            expect({ reported: answers.served[0], reached }).toEqual({
              reported: true,
              reached: false,
            });
        },
        60_000,
      );

      const livenessTest = (name: string, title: string) =>
        engineTest(title, () => livenessOf(name), 60_000);
      const livenessOf = async (name: string) => {
        const target = fixture(name);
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
                script.textContent?.includes("installLivenessResponder"),
              ),
            ),
          ).toBe(false);
          if (name === "takeover") {
            const tried = await frame.evaluate(() => ({ ...document.documentElement.dataset }));
            results.livenessTakeoverRefused = tried.refused;
            expect(tried).toHaveProperty("refused");
            expect(tried).not.toHaveProperty("stolen");
          }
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
      };
      livenessTest(
        "shellNavigation",
        "the shell reports a running page alive, and falls silent when the page hangs in its own process",
      );
      livenessTest(
        "takeover",
        "a page that tries to answer the liveness pings itself never holds the port, and its hang still shows",
      );
    });
  }
}
