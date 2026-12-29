import { describe, expect, spyOn, test } from "bun:test";
import { claudeConnection, codexConnection, httpProvider } from "../agent-provider-test-support.js";
import { TURN_STOPPED_BY_USER_MESSAGE } from "../agent-provider-contract.js";
import {
  plannedStopCovers,
  readTurnFailure,
  TURN_LOST,
  turnEndFromTerminalError,
  turnFailureReason,
} from "./turn-end.js";

const SECRET = "sk-secret in /home/someone/project while asked to rename the parser";

/** What the bridge's session read answers for a turn that ended on an error. */
const failed = (
  body: Record<string, unknown>,
  connection: typeof claudeConnection | typeof codexConnection = codexConnection,
) =>
  readTurnFailure(
    httpProvider(async () => Response.json({ status: "error", ...body }), connection).provider,
    "provider-1",
  );

describe("the cause of a turn its bridge calls failed", () => {
  test("the bridge's structured reason wins, whatever the text says", async () => {
    for (const connection of [claudeConnection, codexConnection]) {
      expect(
        await failed({ error: `Refused: ${SECRET}`, failureReason: "authentication" }, connection),
      ).toEqual({ cause: "authentication" });
    }
    expect(await failed({ error: "Stopped", errorCode: "usage-limit" })).toEqual({
      cause: "usage-limit",
    });
  });

  test("an older bridge's text still names it", async () => {
    expect(await failed({ error: "fetch failed" })).toEqual({ cause: "network-problem" });
    expect(await failed({ error: "x", interruption: "restart" })).toEqual({
      cause: "connection-lost",
    });
  });

  test("text that proves nothing, and a read that fails, name none", async () => {
    expect(await failed({ error: SECRET })).toEqual({});
    const { provider } = httpProvider(
      async () => new Response("gone", { status: 500 }),
      codexConnection,
    );
    expect(await readTurnFailure(provider, "provider-1")).toEqual({});
  });

  test("a read that never answers holds the mark back three seconds at most", async () => {
    let expire: (() => void) | undefined;
    const setTimer = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: () => void,
      delay: number,
    ) => {
      expect(delay).toBe(3_000);
      expire = callback;
      return 0;
    }) as unknown as typeof setTimeout);
    try {
      let settled = false;
      const read = readTurnFailure(
        {
          status: () => new Promise(() => {}),
          observeSession: () => new Promise(() => {}),
        },
        "provider-1",
      ).finally(() => (settled = true));
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
      expect(settled).toBe(false);
      expire!();
      expect(await read).toEqual({});
    } finally {
      setTimer.mockRestore();
    }
  });
});

test("a finished request's error is its end", () => {
  expect(turnEndFromTerminalError(null)).toBe("finished");
  expect(turnEndFromTerminalError(TURN_STOPPED_BY_USER_MESSAGE)).toBe("unproven");
  expect(turnEndFromTerminalError(SECRET)).toEqual({});
});

test("a planned stop explains only what stopping causes", () => {
  const stop = { reason: "interrupted-restart", at: 0, until: 1_000 } as const;
  expect(turnFailureReason(TURN_LOST, stop)).toBe("interrupted-restart");
  for (const cause of ["usage-limit", "network-problem", "provider-unavailable"] as const)
    expect(turnFailureReason({ cause }, stop)).toBe(cause);
  // An error nothing names is still the turn's own.
  expect(turnFailureReason({}, stop)).toBeUndefined();
  expect(turnFailureReason(TURN_LOST, undefined)).toBe("connection-lost");
  expect(turnFailureReason({}, undefined)).toBeUndefined();
  expect(plannedStopCovers(stop, new Date(1_000).toISOString())).toBe(true);
  expect(plannedStopCovers(stop, new Date(1_001).toISOString())).toBe(false);
  expect(plannedStopCovers(stop, undefined)).toBe(false);
  expect(plannedStopCovers(undefined, new Date(0).toISOString())).toBe(false);
});
