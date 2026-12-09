import type { TestInfo } from "@playwright/test";

type Attachment = Pick<TestInfo, "attach">;

export type TerminalFrames = { reconciles: number; text: string };

interface TerminalProbes {
  firstTerminal: string;
  secondTerminal: string;
  marker: string;
  terminalStreams(): number;
  readTerminal(sessionId: string): Promise<TerminalFrames | undefined>;
  readLeafOutput(sessionId: string, signal: AbortSignal): Promise<string>;
}

/** A renderer read cannot be cancelled, but we can stop waiting for it. */
async function bestEffort<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
  const controller = new AbortController();
  const { promise, resolve } = Promise.withResolvers<null>();
  const timer = setTimeout(() => {
    resolve(null);
    controller.abort();
  }, 1_000);
  try {
    const result = Promise.resolve()
      .then(() => read(controller.signal))
      .catch(() => null);
    return await Promise.race([result, promise]);
  } finally {
    clearTimeout(timer);
  }
}

export async function withTerminalRouteDiagnostics(
  assertion: () => Promise<void>,
  probes: TerminalProbes,
  report: Attachment,
): Promise<void> {
  try {
    await assertion();
  } catch (error) {
    await attachTerminalRoutes(probes, report).catch(() => undefined);
    throw error;
  }
}

async function attachTerminalRoutes(probes: TerminalProbes, report: Attachment): Promise<void> {
  const route = async (sessionId: string, marker?: string) => {
    const [frames, leafOutput] = await Promise.all([
      bestEffort(() => probes.readTerminal(sessionId)),
      bestEffort((signal) => probes.readLeafOutput(sessionId, signal)),
    ]);
    return {
      reconciles: frames?.reconciles ?? null,
      windowTextLength: frames?.text.length ?? null,
      leafOutputLength: leafOutput?.length ?? null,
      ...(marker === undefined ? {} : { leafHasMarker: leafOutput?.includes(marker) ?? null }),
    };
  };
  const [first, second] = await Promise.all([
    route(probes.firstTerminal),
    route(probes.secondTerminal, probes.marker),
  ]);
  await bestEffort(() =>
    report.attach("leaf-terminal-routes", {
      body: JSON.stringify({ terminalStreams: probes.terminalStreams(), first, second }),
      contentType: "application/json",
    }),
  );
}

/** A failed cleanup should fail a passing test and annotate a failing one. */
export async function finishRelayedEventsCleanup(
  cleanup: Promise<void>,
  bodyFailed: boolean,
  report: Attachment,
): Promise<void> {
  try {
    await cleanup;
  } catch (error) {
    if (!bodyFailed) throw error;
    await bestEffort(() =>
      report.attach("cleanup-failed", {
        body: error instanceof Error ? error.message : String(error),
        contentType: "text/plain",
      }),
    );
  }
}
