import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  encodePublicSessionId,
  nativeTabLogicalSessionKey,
} from "@orkestrator/protocol/public-api-resources";
import { nativeAgentSessionStorageKey } from "../native-agent/service.js";
import { isRecord, paneLayoutLeaves } from "../storage/index.js";
import { cleanupSessionHarnesses, setActivity, setup } from "./test-provider.js";

/**
 * `session.resume` and the tab that already holds a conversation
 * (docs/architecture/native-agent-service.md, "Resume and the tab that holds a
 * conversation"). Real storage, the real native-agent service and a
 * controlled provider; nothing spends tokens.
 */

afterEach(cleanupSessionHarnesses);

const AGENT = "claude" as const;
const HOLDER_TAB = "tab-holder";
const SECOND_TAB = "tab-second";

async function twoTabs() {
  const context = await setup(AGENT);
  const { harness, service, stub } = context;
  const entries = [
    { sessionId: "conv-held", title: "Held" },
    { sessionId: "conv-free", title: "Free" },
    { sessionId: "conv-race", title: "Race" },
  ];
  let beforeList: () => Promise<void> = async () => undefined;
  const resumeSession = mock(async (id: string) => id);
  Object.assign(stub.provider, {
    listResumableSessions: async () => {
      await beforeList();
      return entries;
    },
    resumeSession,
  });
  stub.setStatus(async () => "idle");
  for (const [tabId, providerSessionId] of [
    [HOLDER_TAB, "conv-held"],
    [SECOND_TAB, "provider-second"],
  ] as const) {
    await harness.storage.ensureNativeAgentJobTab({
      environmentId: "env-1",
      tabId,
      agent: AGENT,
      providerSessionId,
      activate: false,
    });
    await service.adoptSession({
      environmentId: "env-1",
      agent: AGENT,
      logicalSessionKey: nativeTabLogicalSessionKey("env-1", tabId),
      providerSessionId,
    });
  }
  const mapped = async (tabId: string) =>
    (
      await harness.storage.getNativeAgentSession(
        nativeAgentSessionStorageKey("env-1", AGENT, nativeTabLogicalSessionKey("env-1", tabId)),
      )
    )?.providerSessionId;
  const paneSessionId = async (tabId: string) => {
    const layout = await harness.storage.getPaneLayout("env-1");
    const tab = paneLayoutLeaves(layout?.root)
      .flatMap((leaf) => leaf.tabs)
      .find((candidate) => candidate.id === tabId);
    return isRecord(tab?.nativeAgentData) ? tab.nativeAgentData.sessionId : undefined;
  };
  return {
    ...context,
    resumeSession,
    mapped,
    paneSessionId,
    setBeforeList(next: () => Promise<void>) {
      beforeList = next;
    },
    holder: encodePublicSessionId("env-1", HOLDER_TAB),
    second: encodePublicSessionId("env-1", SECOND_TAB),
  };
}

describe("session.resume", () => {
  test("a conversation another open tab holds answers with that tab and rebinds nothing", async () => {
    const { harness, resumeSession, mapped, paneSessionId, holder, second } = await twoTabs();

    const response = await harness.call(
      "session.resume",
      { sessionId: second, historyId: "conv-held" },
      { requestId: "resume-held" },
    );

    if (!response.ok) throw new Error(`resume failed: ${response.error.message}`);
    expect(response.result).toEqual({
      sessionId: holder,
      resumed: "conv-held",
      alreadyOpen: true,
      requestedSessionId: second,
    });
    expect(response.warnings?.[0]).toContain(holder);
    expect(response.receipt?.state).toBe("succeeded");
    expect(resumeSession).not.toHaveBeenCalled();
    // No two tabs share the conversation, and neither tab moved.
    expect(await mapped(HOLDER_TAB)).toBe("conv-held");
    expect(await mapped(SECOND_TAB)).toBe("provider-second");
    expect(await paneSessionId(SECOND_TAB)).toBe("provider-second");
  });

  test("a conversation no tab holds resumes into the session and its saved tab", async () => {
    const { harness, resumeSession, mapped, paneSessionId, second } = await twoTabs();

    const response = await harness.call(
      "session.resume",
      { sessionId: second, historyId: "conv-free" },
      { requestId: "resume-free" },
    );

    if (!response.ok) throw new Error(`resume failed: ${response.error.message}`);
    expect(response.result).toEqual({ sessionId: second, resumed: "conv-free" });
    expect(response.warnings).toBeUndefined();
    expect(resumeSession.mock.calls.map(([id]) => id)).toEqual(["conv-free"]);
    expect(await mapped(SECOND_TAB)).toBe("conv-free");
    // The saved tab names the conversation it now holds, so a reload adopts
    // the same session its mapping holds instead of the one it left.
    expect(await paneSessionId(SECOND_TAB)).toBe("conv-free");
    expect(await mapped(HOLDER_TAB)).toBe("conv-held");
  });

  test("the session's own conversation is already open in it", async () => {
    const { harness, resumeSession, mapped, second } = await twoTabs();

    const response = await harness.call(
      "session.resume",
      { sessionId: second, historyId: "provider-second" },
      { requestId: "resume-own" },
    );

    if (!response.ok) throw new Error(`resume failed: ${response.error.message}`);
    expect(response.result).toEqual({
      sessionId: second,
      resumed: "provider-second",
      alreadyOpen: true,
    });
    expect(response.warnings).toBeUndefined();
    expect(resumeSession).not.toHaveBeenCalled();
    expect(await mapped(SECOND_TAB)).toBe("provider-second");
  });

  test("a tab that takes the conversation after the check still leaves one owner", async () => {
    const { harness, service, resumeSession, mapped, setBeforeList, holder, second } =
      await twoTabs();
    // Another tab resumes the conversation while this request is being admitted.
    setBeforeList(async () => {
      setBeforeList(async () => undefined);
      await service.resumeProjectionSession({
        environmentId: "env-1",
        agent: AGENT,
        logicalSessionKey: nativeTabLogicalSessionKey("env-1", HOLDER_TAB),
        providerSessionId: "conv-race",
      });
    });

    const response = await harness.call(
      "session.resume",
      { sessionId: second, historyId: "conv-race" },
      { requestId: "resume-race" },
    );

    if (!response.ok) throw new Error(`resume failed: ${response.error.message}`);
    expect(response.result).toMatchObject({ sessionId: holder, alreadyOpen: true });
    // Only the other tab's resume reached the provider.
    expect(resumeSession.mock.calls.map(([id]) => id)).toEqual(["conv-race"]);
    expect(await mapped(HOLDER_TAB)).toBe("conv-race");
    expect(await mapped(SECOND_TAB)).toBe("provider-second");
  });

  /*
   * The 2026-11-28 container run saw the first prompt after a resume end
   * `ok: false` with no error and no transcript row, once. Not reproduced;
   * with a controlled provider the first prompt reaches the resumed
   * conversation, and a refused send answers with an error.
   */
  test("the first prompt after a resume goes to the resumed conversation", async () => {
    const { harness, service, stub, second } = await twoTabs();
    const resumed = await harness.call(
      "session.resume",
      { sessionId: second, historyId: "conv-free" },
      { requestId: "resume-then-prompt" },
    );
    expect(resumed.ok).toBe(true);
    setActivity(service, AGENT, SECOND_TAB, "conv-free", "idle");

    const prompt = await harness.call<{ runId: string }>(
      "session.prompt",
      { sessionId: second, prompt: "after resume" },
      { requestId: "first-after-resume" },
    );

    if (!prompt.ok) throw new Error(`prompt failed: ${prompt.error.message}`);
    expect(stub.sends.map((send) => send.sessionId)).toEqual(["conv-free"]);
    expect(stub.sends[0]!.requestId).toBe(prompt.result.runId);
  });

  test("a refused first prompt after a resume reports its error", async () => {
    const { harness, service, stub, second } = await twoTabs();
    await harness.call(
      "session.resume",
      { sessionId: second, historyId: "conv-free" },
      { requestId: "resume-then-refused" },
    );
    setActivity(service, AGENT, SECOND_TAB, "conv-free", "idle");
    stub.setSend(async () => {
      throw new Error("Bridge refused the prompt");
    });

    const prompt = await harness.call(
      "session.prompt",
      { sessionId: second, prompt: "after resume" },
      { requestId: "refused-after-resume" },
    );

    const error = prompt.ok ? prompt.receipt?.error : prompt.error;
    expect(error?.message).toBeTruthy();
  });
});
