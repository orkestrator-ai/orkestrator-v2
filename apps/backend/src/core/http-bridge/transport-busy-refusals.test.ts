/**
 * The busy refusals that let a native send wait in the queue instead of failing.
 *
 * Queue-on-busy keys on each bridge's exact words, so a bridge that rewords
 * its refusal would silently turn the fallback off for that platform. These
 * tests pin every bridge's wording to the backend's set, and check that the
 * Codex config route's running-session refusal (the update a send needs before
 * its prompt) is busy too, while every other refusal keeps its meaning.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  AmbiguousPromptDispatchError,
  ProviderUnavailableError,
} from "../agent-provider-contract.js";
import {
  claudeConnection,
  codexConnection,
  cursorConnection,
  grokConnection,
  httpProvider,
  piConnection,
} from "../agent-provider-test-support.js";
import { CODEX_CONFIG_RUNNING_REFUSAL } from "./codex-config.js";
import { promptDispatchUnavailableError, SESSION_BUSY_PROMPT_REFUSALS } from "./transport.js";

function bridgeSource(path: string): string {
  return readFileSync(new URL(`../../../../../bridges/${path}`, import.meta.url), "utf8");
}

const BRIDGE_PROMPT_BUSY_REFUSALS = [
  ["claude", "claude-bridge/src/routes/session.ts", "Session is already processing a prompt"],
  ["codex", "codex-bridge/src/app-server-runtime-prompt.ts", "Session is already running"],
  ["cursor", "cursor-bridge/src/http.ts", "Session is already running"],
  ["grok (ACP)", "acp-bridge/src/acp-session.ts", "Session is already running"],
  ["pi", "pi-bridge/src/agent-session.ts", "The Pi session is already running"],
] as const;

describe("bridge busy refusals", () => {
  test.each(BRIDGE_PROMPT_BUSY_REFUSALS)(
    "%s answers a busy prompt with wording the backend recognises",
    async (_bridge, path, refusal) => {
      expect(bridgeSource(path)).toContain(`"${refusal}"`);
      expect(SESSION_BUSY_PROMPT_REFUSALS.has(refusal)).toBe(true);
      const error = await promptDispatchUnavailableError(
        "claude",
        Response.json({ error: refusal }, { status: 409 }),
      );
      expect(error.sessionBusy).toBe(true);
      expect(error.transientPromptRefusal).toBeUndefined();
      expect(error.message).toBe(refusal);
    },
  );

  test("the Codex config route's running refusal is pinned to the bridge", () => {
    expect(bridgeSource("codex-bridge/src/index.ts")).toContain(
      `"${CODEX_CONFIG_RUNNING_REFUSAL}"`,
    );
  });

  test.each([
    [409, "Session is closing"],
    [409, "Cannot update settings while session is running"],
    [503, "Session is already running"],
    [409, ""],
  ])("HTTP %i %p is not a busy refusal", async (status, detail) => {
    const error = await promptDispatchUnavailableError(
      "claude",
      Response.json(detail ? { error: detail } : {}, { status }),
    );
    expect(error.sessionBusy).toBeUndefined();
  });

  test.each([
    ["claude", claudeConnection, "Session is already processing a prompt"],
    ["codex", codexConnection, "Session is already running"],
    ["cursor", cursorConnection, "Session is already running"],
    ["grok", grokConnection, "Session is already running"],
    ["pi", piConnection, "The Pi session is already running"],
  ] as const)(
    "a %s prompt route busy answer reaches dispatch as sessionBusy",
    async (_agent, connection, refusal) => {
      const { provider } = httpProvider(
        () => Response.json({ error: refusal }, { status: 409 }),
        connection,
      );
      const error = await provider
        .send("session-1", "synthetic prompt", { requestId: "request-1" })
        .then(() => undefined)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ProviderUnavailableError);
      expect(error).not.toBeInstanceOf(AmbiguousPromptDispatchError);
      expect((error as ProviderUnavailableError).sessionBusy).toBe(true);
    },
  );
});

describe("Codex config refusals before a send", () => {
  const config = { model: "gpt-5", modelReasoningEffort: "high", mode: "build", fastMode: false };

  function codexWithConfigAnswer(answer: () => Response) {
    return httpProvider((url, init) => {
      if (url.endsWith("/config") && (init.method ?? "GET") === "GET") {
        return Response.json({ ...config, durable: true });
      }
      if (url.endsWith("/config")) return answer();
      return Response.json({ ok: true });
    }, codexConnection);
  }

  test("a mode change refused because a turn is running is a busy refusal, and nothing is sent", async () => {
    const { provider, requests } = codexWithConfigAnswer(() =>
      Response.json({ error: CODEX_CONFIG_RUNNING_REFUSAL }, { status: 409 }),
    );
    const error = await provider
      .send("session-1", "synthetic prompt", { requestId: "request-1", mode: "plan" })
      .then(() => undefined)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect((error as ProviderUnavailableError).sessionBusy).toBe(true);
    expect(requests.some((request) => request.url.endsWith("/prompt"))).toBe(false);
  });

  test("a model update refused because a turn is running is a busy refusal", async () => {
    const { provider } = codexWithConfigAnswer(() =>
      Response.json({ error: CODEX_CONFIG_RUNNING_REFUSAL }, { status: 409 }),
    );
    const error = await provider
      .updateInteractiveControls?.("session-1", { modelId: "gpt-5-mini" })
      .then(() => undefined)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect((error as ProviderUnavailableError).sessionBusy).toBe(true);
    // The wording the user sees is unchanged.
    expect((error as Error).message).toBe(
      "Codex session config update is temporarily unavailable (HTTP 409)",
    );
  });

  test.each([
    [409, "Session not ready"],
    [404, "Session not found"],
    [503, "Codex is temporarily unavailable"],
  ])("HTTP %i %p keeps its existing meaning", async (status, detail) => {
    const { provider } = codexWithConfigAnswer(() => Response.json({ error: detail }, { status }));
    const error = await provider
      .send("session-1", "synthetic prompt", { requestId: "request-1", mode: "plan" })
      .then(() => undefined)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect((error as ProviderUnavailableError).sessionBusy).toBeUndefined();
  });
});
