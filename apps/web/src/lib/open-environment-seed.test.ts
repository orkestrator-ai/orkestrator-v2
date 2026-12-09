import { afterEach, describe, expect, test } from "bun:test";
import type { NegotiatedDomains } from "@orkestrator/protocol/node-client";
import type { TerminalStateSnapshot } from "@orkestrator/protocol/terminal-history";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import {
  OPEN_ENVIRONMENT_SEED_TTL_MS,
  OPEN_ENVIRONMENT_UNSUPPORTED_RETRY_MS,
  setOpenEnvironmentSeedClockForTests,
  startOpenEnvironmentSeed,
  takeTerminalSeed,
} from "./open-environment-seed";

const windowScopes: WindowScope[] = [];
afterEach(() => {
  for (const windowScope of windowScopes.splice(0)) windowScope.dispose();
});

const SNAPSHOT: TerminalStateSnapshot = {
  formatVersion: 1,
  mode: "state",
  output: "$ ls\r\n",
  pendingOutput: "",
  generation: 2,
  revision: 41,
  historyId: "h1",
  incarnation: "i1",
  cols: 80,
  rows: 24,
  earliestSequence: 0,
  latestSequence: 5,
  historyTruncated: false,
  historyGap: false,
  completed: false,
};

function answer(environmentId: string, focusedTabId = "t1", kind = "terminal") {
  return {
    layout: null,
    focusedTabId,
    focused:
      kind === "terminal"
        ? { kind, terminal: { sessionId: `${environmentId}:s1`, snapshot: SNAPSHOT } }
        : { kind },
  };
}

function nodeScope(
  response: (args: Readonly<Record<string, unknown>>) => unknown,
  domains: NegotiatedDomains | null = null,
) {
  const client = new FakeNodeClient({ invoke: { open_environment: response }, domains });
  const windowScope = new WindowScope();
  windowScopes.push(windowScope);
  const scope = windowScope.open({ role: "command", client });
  let now = 1_000;
  setOpenEnvironmentSeedClockForTests(scope, () => now);
  return {
    client,
    scope,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("open-environment seed", () => {
  test("the focused terminal takes its seed once; one read per first open", async () => {
    const { client, scope } = nodeScope((args) => answer(String(args.environmentId)));
    expect(startOpenEnvironmentSeed("env-1", scope)).toBe(true);
    expect(startOpenEnvironmentSeed("env-1", scope)).toBe(false);
    expect(client.calls("open_environment")).toEqual([
      expect.objectContaining({ args: { environmentId: "env-1", omitLayout: true } }),
    ]);

    // Another terminal of the environment gets nothing and leaves the seed.
    expect(await takeTerminalSeed("env-1", "t2", scope)).toBeNull();
    expect(await takeTerminalSeed("env-1", "t1", scope)).toEqual({
      environmentId: "env-1",
      tabId: "t1",
      sessionId: "env-1:s1",
      snapshot: SNAPSHOT,
    });
    expect(takeTerminalSeed("env-1", "t1", scope)).toBeUndefined();
  });

  test("an answer without a terminal seed, or a kind this window does not know, is none", async () => {
    for (const kind of ["none", "agent"]) {
      const { scope } = nodeScope((args) => answer(String(args.environmentId), "t1", kind));
      startOpenEnvironmentSeed("env-1", scope);
      expect(await takeTerminalSeed("env-1", "t1", scope)).toBeNull();
    }
  });

  test("nothing is held for an environment never read, or for an old read", async () => {
    const { scope, advance } = nodeScope((args) => answer(String(args.environmentId)));
    expect(takeTerminalSeed("env-1", "t1", scope)).toBeUndefined();
    startOpenEnvironmentSeed("env-1", scope);
    advance(OPEN_ENVIRONMENT_SEED_TTL_MS);
    expect(takeTerminalSeed("env-1", "t1", scope)).toBeUndefined();
  });

  test.each([false, true])(
    "rejects a pending seed past its TTL (replaced: %s)",
    async (replace) => {
      const stale = Promise.withResolvers<ReturnType<typeof answer>>();
      let current = stale.promise;
      const { scope, advance } = nodeScope(() => current);
      startOpenEnvironmentSeed("env-1", scope);
      const pending = takeTerminalSeed("env-1", "t1", scope);
      advance(OPEN_ENVIRONMENT_SEED_TTL_MS);
      if (replace) {
        current = Promise.resolve(answer("new"));
        expect(startOpenEnvironmentSeed("env-1", scope)).toBe(true);
      }
      stale.resolve(answer("old"));
      expect(await pending).toBeNull();
      if (replace)
        expect(await takeTerminalSeed("env-1", "t1", scope)).toMatchObject({ sessionId: "new:s1" });
    },
  );

  test("one active taker claims a pending seed even with overlapping subscriptions", async () => {
    const response = Promise.withResolvers<ReturnType<typeof answer>>();
    const { scope } = nodeScope(() => response.promise);
    startOpenEnvironmentSeed("env-1", scope);
    const abandoned = new AbortController();
    const old = takeTerminalSeed("env-1", "t1", scope, abandoned.signal);
    const first = takeTerminalSeed("env-1", "t1", scope);
    const second = takeTerminalSeed("env-1", "t1", scope);
    abandoned.abort();
    response.resolve(answer("env-1"));
    expect(await old).toBeNull();
    expect(await first).toMatchObject({ sessionId: "env-1:s1" });
    expect(await second).toBeNull();
  });

  test("a node without the command answers unknown-command and is not asked again", async () => {
    const { client, scope, advance } = nodeScope(() => {
      throw new Error(unknownBackendCommandMessage("open_environment"));
    });
    expect(startOpenEnvironmentSeed("env-1", scope)).toBe(true);
    expect(await takeTerminalSeed("env-1", "t1", scope)).toBeNull();
    expect(startOpenEnvironmentSeed("env-2", scope)).toBe(false);
    expect(client.calls("open_environment")).toHaveLength(1);
    advance(OPEN_ENVIRONMENT_UNSUPPORTED_RETRY_MS);
    expect(startOpenEnvironmentSeed("env-2", scope)).toBe(true);
  });

  test("a node on an older native-sessions version is never sent the command", async () => {
    const { client, scope } = nodeScope((args) => answer(String(args.environmentId)), {
      "native-sessions": { min: 1, max: 5 },
    });
    startOpenEnvironmentSeed("env-1", scope);
    expect(await takeTerminalSeed("env-1", "t1", scope)).toBeNull();
    expect(client.calls("open_environment")).toHaveLength(0);
    expect(startOpenEnvironmentSeed("env-2", scope)).toBe(false);
  });

  test("a transient failure drops the read and the next first open asks again", async () => {
    let fail = true;
    const { client, scope } = nodeScope((args) => {
      if (fail) throw new Error("socket hang up");
      return answer(String(args.environmentId));
    });
    startOpenEnvironmentSeed("env-1", scope);
    expect(await takeTerminalSeed("env-1", "t1", scope)).toBeNull();
    fail = false;
    expect(startOpenEnvironmentSeed("env-1", scope)).toBe(true);
    expect((await takeTerminalSeed("env-1", "t1", scope))?.sessionId).toBe("env-1:s1");
    expect(client.calls("open_environment")).toHaveLength(2);
  });
});
