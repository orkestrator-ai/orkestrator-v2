import { describe, expect, mock, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NativeAgentRuntimeProvider } from "../agent-provider-contract.js";
import {
  latestExchangeIsLoginRefusal,
  loginRefusalExchange,
  NativeAgentSignInResends,
  SIGN_IN_CONTINUE_PROMPT,
  signInResendRequestId,
} from "./sign-in-resend.js";
import type { DispatchNativeAgentPromptInput } from "./service-shared.js";
import { nativeAgentSessionStorageKey } from "./service-shared.js";
import type { PersistedNativeAgentSession } from "../models.js";
import { StorageService } from "../storage/service.js";

const NOTICE = "Not logged in · Please run /login";
const ENVIRONMENT = "env-1";
const LOGICAL = `env-${ENVIRONMENT}:tab-1`;
const KEY = nativeAgentSessionStorageKey(ENVIRONMENT, "claude", LOGICAL);
const DRAFT_KEY = `claude:${ENVIRONMENT}:${encodeURIComponent(LOGICAL)}`;
const PROVIDER_SESSION = "claude-session";

const refusedRows = [
  { id: "user-1", role: "user", content: "Fix the build" },
  { id: "assistant-1", role: "assistant", content: NOTICE },
];

const API_401 =
  'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error"}}';

/** A turn that ran tools before its login failed part-way. */
const interruptedRows = [
  { id: "user-1", role: "user", content: "Fix the build" },
  { id: "assistant-1", role: "assistant", content: "Reading the failing test." },
  { id: "assistant-2", role: "assistant", content: "Editing the config." },
  { id: "assistant-3", role: "assistant", content: API_401 },
];

const INPUT: DispatchNativeAgentPromptInput = {
  environmentId: ENVIRONMENT,
  agent: "claude",
  logicalSessionKey: LOGICAL,
  prompt: "Fix the build",
  requestId: "request-1",
  attachments: [{ type: "image", path: "/workspace/screen.png", filename: "screen.png" }],
  model: "claude-sonnet",
  mode: "build",
  preventPlanMode: true,
};

async function withResends(
  run: (context: {
    resends: NativeAgentSignInResends;
    storage: StorageService;
    dispatch: ReturnType<typeof mock<(input: DispatchNativeAgentPromptInput) => Promise<void>>>;
    setRows: (rows: unknown[]) => void;
    setMessageReader: (reader: () => Promise<unknown[]>) => void;
    session: () => Promise<PersistedNativeAgentSession>;
    settle: () => Promise<void>;
    /** Moves the resends' clock (not the focus clock) forward. */
    advance: (ms: number) => void;
    /** A fresh instance on the same storage, as after a backend restart. */
    restart: () => NativeAgentSignInResends;
  }) => Promise<void>,
  options: { environment?: Record<string, unknown>; hostCredentials?: boolean } = {},
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-sign-in-resend-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  await storage.addEnvironment({
    id: ENVIRONMENT,
    projectId: "project-1",
    name: "Environment",
    branch: "main",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    ...options.environment,
  } as never);
  if (options.hostCredentials === false) {
    const config = await storage.loadConfig();
    await storage.saveConfig({
      ...config,
      global: { ...config.global, useHostClaudeCredentials: false },
    });
  }
  await storage.getOrCreateNativeAgentSession(
    {
      key: KEY,
      environmentId: ENVIRONMENT,
      agent: "claude",
      logicalSessionKey: LOGICAL,
      origin: "interactive-native",
    },
    async () => PROVIDER_SESSION,
  );
  await storage.dispatchNativeAgentPromptOnce(KEY, "request-1", async () => undefined);
  let rows: unknown[] = refusedRows;
  let messageReader = async () => rows;
  const provider = {
    messages: () => messageReader(),
  } as unknown as NativeAgentRuntimeProvider;
  const dispatch = mock(async (_input: DispatchNativeAgentPromptInput) => undefined);
  const tracked: Promise<void>[] = [];
  let nowMs = Date.parse("2026-11-01T00:00:00.000Z");
  const create = () =>
    new NativeAgentSignInResends({
      storage,
      now: () => nowMs,
      provider: async () => provider,
      observeProvider: async () => provider,
      dispatch: (input) => dispatch(input),
      trackScan: (task) => tracked.push(task),
    });
  const resends = create();
  const session = async () => (await storage.getNativeAgentSession(KEY))!;
  try {
    await run({
      resends,
      storage,
      dispatch: dispatch as never,
      setRows: (next) => {
        rows = next;
      },
      setMessageReader: (reader) => {
        messageReader = reader;
      },
      session,
      settle: async () => {
        await Promise.all(tracked);
      },
      advance: (ms) => {
        nowMs += ms;
      },
      restart: create,
    });
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

describe("latestExchangeIsLoginRefusal", () => {
  test("the notice answering the newest user message", () => {
    expect(latestExchangeIsLoginRefusal(refusedRows)).toBe(true);
  });

  test("text parts count, and punctuation variants match", () => {
    expect(
      latestExchangeIsLoginRefusal([
        { role: "user", content: "x" },
        {
          role: "assistant",
          content: "",
          parts: [{ type: "text", content: "Not logged in - please run /login." }],
        },
      ]),
    ).toBe(true);
  });

  test("a login that expired or reached its time limit is a refusal too", () => {
    expect(
      latestExchangeIsLoginRefusal([
        { role: "user", content: "x" },
        {
          role: "assistant",
          content:
            "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs",
        },
      ]),
    ).toBe(true);
  });

  test("not when anything follows it, it merely mentions logging in, or there is no prompt", () => {
    expect(latestExchangeIsLoginRefusal([...refusedRows, { role: "user", content: "again" }])).toBe(
      false,
    );
    expect(
      latestExchangeIsLoginRefusal([
        { role: "user", content: "x" },
        { role: "assistant", content: `The tool said: ${NOTICE}` },
      ]),
    ).toBe(false);
    expect(latestExchangeIsLoginRefusal([{ role: "assistant", content: NOTICE }])).toBe(false);
  });
});

describe("loginRefusalExchange", () => {
  test("a refusal answering the prompt directly means the turn never ran", () => {
    expect(loginRefusalExchange(refusedRows)).toBe("refused");
    expect(
      loginRefusalExchange([
        { role: "user", content: "x" },
        { role: "system", content: "Model changed" },
        { role: "assistant", content: NOTICE },
      ]),
    ).toBe("refused");
  });

  test("work before the refusal means the turn was interrupted part-way", () => {
    expect(loginRefusalExchange(interruptedRows)).toBe("interrupted");
    // A long turn's prompt is older than the rows read: still interrupted.
    expect(loginRefusalExchange(interruptedRows.slice(1))).toBe("interrupted");
  });

  test("nothing when the user spoke since, the reply is not a refusal, or nothing precedes it", () => {
    expect(loginRefusalExchange([...interruptedRows, { role: "user", content: "stop" }])).toBe(
      null,
    );
    expect(loginRefusalExchange(interruptedRows.slice(0, 3))).toBe(null);
    expect(loginRefusalExchange([{ role: "assistant", content: API_401 }])).toBe(null);
    expect(loginRefusalExchange([])).toBe(null);
  });
});

describe("holding a refused prompt", () => {
  test("records it durably when the turn ends in the notice", async () => {
    await withResends(async ({ resends, session, settle }) => {
      resends.remember(await session(), INPUT, "Fix the build", { literalPrompt: true });
      resends.noteTurnEnded(await session());
      await settle();

      expect((await session()).signInResend).toMatchObject({
        requestId: "request-1",
        providerSessionId: PROVIDER_SESSION,
        prompt: "Fix the build",
        attachments: INPUT.attachments,
        model: "claude-sonnet",
        mode: "build",
        preventPlanMode: true,
      });
    });
  });

  test("records nothing for a turn Claude answered", async () => {
    await withResends(async ({ resends, setRows, session, settle }) => {
      setRows([refusedRows[0], { id: "a", role: "assistant", content: "Fixed." }]);
      resends.remember(await session(), INPUT, "Fix the build", { literalPrompt: true });
      resends.noteTurnEnded(await session());
      await settle();
      expect((await session()).signInResend).toBeUndefined();
      await expect(
        resends.status({ environmentId: ENVIRONMENT, agent: "claude", logicalSessionKey: LOGICAL }),
      ).resolves.toEqual({ pending: false });
    });
  });

  test("a client asking first still gets the honest answer, and records it", async () => {
    await withResends(async ({ resends, session }) => {
      resends.remember(await session(), INPUT, "Fix the build", { literalPrompt: true });
      await expect(
        resends.status({ environmentId: ENVIRONMENT, agent: "claude", logicalSessionKey: LOGICAL }),
      ).resolves.toEqual({ pending: true });
      expect((await session()).signInResend?.requestId).toBe("request-1");
      await expect(
        resends.status({ environmentId: ENVIRONMENT, agent: "claude", logicalSessionKey: LOGICAL }),
      ).resolves.toEqual({ pending: true });
    });
  });

  test("a client asking while the turn-end edge records it still hears it is held", async () => {
    await withResends(async ({ resends, storage, session, settle, setMessageReader }) => {
      resends.remember(await session(), INPUT, "Fix the build", { literalPrompt: true });
      const release = Promise.withResolvers<void>();
      setMessageReader(async () => {
        await release.promise;
        return refusedRows;
      });
      resends.noteTurnEnded(await session());
      // The client reads the session before the edge records the hold, and
      // the edge finishes (taking the candidate) before the client settles.
      const read = storage.getNativeAgentSession.bind(storage);
      const getSession = spyOn(storage, "getNativeAgentSession").mockImplementationOnce(
        async (key) => {
          const before = await read(key);
          release.resolve();
          await settle();
          return before;
        },
      );
      try {
        await expect(
          resends.status({
            environmentId: ENVIRONMENT,
            agent: "claude",
            logicalSessionKey: LOGICAL,
          }),
        ).resolves.toEqual({ pending: true });
        expect((await session()).signInResend?.requestId).toBe("request-1");
      } finally {
        release.resolve();
        getSession.mockRestore();
      }
    });
  });

  test("a client asking during the turn-end edge's own check joins it", async () => {
    await withResends(async ({ resends, session, settle, setMessageReader }) => {
      resends.remember(await session(), INPUT, "Fix the build", { literalPrompt: true });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let probes = 0;
      setMessageReader(async () => {
        probes += 1;
        entered.resolve();
        await release.promise;
        return refusedRows;
      });
      try {
        resends.noteTurnEnded(await session());
        await entered.promise;
        const answer = resends.status({
          environmentId: ENVIRONMENT,
          agent: "claude",
          logicalSessionKey: LOGICAL,
        });
        release.resolve();
        await expect(answer).resolves.toEqual({ pending: true });
        await settle();
        expect(probes).toBe(1);
      } finally {
        release.resolve();
      }
    });
  });

  test("holds a turn whose login failed part-way through it", async () => {
    await withResends(async ({ resends, session, settle, setRows }) => {
      setRows(interruptedRows.slice(1));
      resends.remember(await session(), INPUT, "Fix the build", { literalPrompt: true });
      resends.noteTurnEnded(await session());
      await settle();
      expect((await session()).signInResend?.requestId).toBe("request-1");
    });
  });

  test.each([
    { olderRefused: true, overlap: true },
    { olderRefused: true, overlap: false },
    { olderRefused: false, overlap: false },
  ])(
    "an older check returning refusal=$olderRefused cannot consume the next request (overlap=$overlap)",
    async ({ olderRefused, overlap }) => {
      await withResends(
        async ({ resends, storage, session, settle, dispatch, setMessageReader }) => {
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const newer = { ...INPUT, requestId: "request-2", prompt: "Fix the lint errors" };
          const read = mock(async () => [
            { role: "user", content: newer.prompt },
            { role: "assistant", content: NOTICE },
          ]).mockImplementationOnce(async () => {
            entered.resolve();
            await release.promise;
            return olderRefused ? refusedRows : [];
          });
          setMessageReader(read);
          try {
            resends.remember(await session(), INPUT, INPUT.prompt, { literalPrompt: true });
            resends.noteTurnEnded(await session());
            await entered.promise;
            const olderCheck = settle();
            await storage.dispatchNativeAgentPromptOnce(
              KEY,
              newer.requestId,
              async () => undefined,
            );
            const newerSession = await session();
            resends.remember(newerSession, newer, newer.prompt, { literalPrompt: true });
            if (overlap) resends.noteTurnEnded(newerSession);
            release.resolve();
            await olderCheck;
            if (!overlap) resends.noteTurnEnded(newerSession);
            await settle();
            expect(read).toHaveBeenCalledTimes(2);
            expect((await session()).signInResend?.requestId).toBe(newer.requestId);
            await expect(resends.resendHeldPrompts()).resolves.toBe(1);
            await expect(resends.resendHeldPrompts()).resolves.toBe(0);
            expect(dispatch).toHaveBeenCalledTimes(1);
            expect(dispatch).toHaveBeenCalledWith(
              expect.objectContaining({ prompt: newer.prompt, signInResendOf: newer.requestId }),
            );
          } finally {
            release.resolve();
            await settle();
          }
        },
      );
    },
  );

  test("never holds a command, a non-Claude or non-interactive session, or an image", async () => {
    await withResends(async ({ resends, session, settle }) => {
      const base = await session();
      const notHeld = async (
        target: PersistedNativeAgentSession,
        input: DispatchNativeAgentPromptInput,
        literalPrompt: boolean,
      ) => {
        resends.remember(target, input, input.prompt, { literalPrompt });
        resends.noteTurnEnded(await session());
        await settle();
        expect((await session()).signInResend).toBeUndefined();
      };
      await notHeld(base, INPUT, false);
      await notHeld({ ...base, agent: "codex" }, INPUT, true);
      await notHeld({ ...base, origin: "build-pipeline" }, INPUT, true);
      await notHeld(
        base,
        { ...INPUT, images: [{ filename: "a.png", data: "aGk=", mimeType: "image/png" }] as never },
        true,
      );
      await notHeld(base, { ...INPUT, prompt: "x".repeat(1_000_001) }, true);
      await notHeld(
        base,
        {
          ...INPUT,
          attachments: [
            {
              type: "image",
              path: "/workspace/a.png",
              dataUrl: `data:image/png;base64,${"x".repeat(1_000_001)}`,
            },
          ],
        },
        true,
      );
    });
  });

  test("a container with its own login is not held: this sign-in cannot reach it", async () => {
    await withResends(
      async ({ resends, session, settle }) => {
        resends.remember(await session(), INPUT, "Fix the build", { literalPrompt: true });
        resends.noteTurnEnded(await session());
        await settle();
        expect((await session()).signInResend).toBeUndefined();
      },
      { environment: { environmentType: "container", containerId: "c1" }, hostCredentials: false },
    );
  });

  test("an accepted later dispatch clears the hold in the journal's own write", async () => {
    await withResends(async ({ resends, storage, session, settle }) => {
      resends.remember(await session(), INPUT, "Fix the build", { literalPrompt: true });
      resends.noteTurnEnded(await session());
      await settle();
      await storage.dispatchNativeAgentPromptOnce(KEY, "request-2", async () => undefined);
      const updated = await session();
      expect(updated.signInResend).toBeUndefined();
      expect(updated.dispatchedRequestIds?.at(-1)).toBe("request-2");
    });
  });
});

describe("sending it again after a sign-in", () => {
  async function hold(
    resends: NativeAgentSignInResends,
    session: () => Promise<PersistedNativeAgentSession>,
    settle: () => Promise<void>,
  ) {
    resends.remember(await session(), INPUT, "Fix the build", { literalPrompt: true });
    resends.noteTurnEnded(await session());
    await settle();
  }

  test("dispatches the same prompt once, under an id derived from the refused one", async () => {
    await withResends(async ({ resends, dispatch, session, settle }) => {
      await hold(resends, session, settle);
      await expect(resends.resendHeldPrompts()).resolves.toBe(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0]![0]).toMatchObject({
        environmentId: ENVIRONMENT,
        agent: "claude",
        logicalSessionKey: LOGICAL,
        prompt: "Fix the build",
        requestId: signInResendRequestId("request-1"),
        attachments: INPUT.attachments,
        model: "claude-sonnet",
        mode: "build",
        preventPlanMode: true,
      });
      expect((await session()).signInResend).toBeUndefined();

      // A second sign-in finds nothing, so one refusal is sent at most once.
      await expect(resends.resendHeldPrompts()).resolves.toBe(0);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });

  test("a person's refused prompt is still theirs when it is sent again", async () => {
    for (const mark of [{ userInteraction: true }, { queuedByPerson: true }]) {
      await withResends(async ({ resends, dispatch, session, settle }) => {
        const { preventPlanMode: _guard, ...typed } = INPUT;
        resends.remember(await session(), { ...typed, ...mark }, "Fix the build", {
          literalPrompt: true,
        });
        resends.noteTurnEnded(await session());
        await settle();
        expect((await session()).signInResend).toMatchObject({ userInteraction: true });
        await expect(resends.resendHeldPrompts()).resolves.toBe(1);
        const sent = dispatch.mock.calls[0]![0];
        expect(sent).toMatchObject({ queuedByPerson: true });
        expect(sent).not.toHaveProperty("preventPlanMode");
      });
    }
  });

  test("an interrupted turn is continued, not repeated", async () => {
    await withResends(async ({ resends, dispatch, session, settle, setRows }) => {
      setRows(interruptedRows);
      await hold(resends, session, settle);
      await expect(resends.resendHeldPrompts()).resolves.toBe(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
      const sent = dispatch.mock.calls[0]![0];
      expect(sent).toMatchObject({
        prompt: SIGN_IN_CONTINUE_PROMPT,
        requestId: signInResendRequestId("request-1"),
        signInResendOf: "request-1",
        model: "claude-sonnet",
        mode: "build",
        preventPlanMode: true,
      });
      // The attachments already reached the conversation with the first send.
      expect(sent.attachments).toBeUndefined();
      expect((await session()).signInResend).toBeUndefined();
    });
  });

  test("overlapping resend scans take the held prompt exactly once", async () => {
    await withResends(async ({ resends, storage, dispatch, session, settle, setMessageReader }) => {
      await hold(resends, session, settle);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let probes = 0;
      setMessageReader(async () => {
        if (++probes === 2) entered.resolve();
        await release.promise;
        return refusedRows;
      });
      const take = spyOn(storage, "takeNativeAgentSignInResend");
      try {
        const scans = Promise.all([resends.resendHeldPrompts(), resends.resendHeldPrompts()]);
        await entered.promise;
        release.resolve();
        expect((await scans).sort()).toEqual([0, 1]);
        expect(take).toHaveBeenCalledTimes(2);
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect((await session()).signInResend).toBeUndefined();
      } finally {
        release.resolve();
        take.mockRestore();
      }
    });
  });

  test("a newer dispatch during refusal probing prevents taking or sending the old hold", async () => {
    await withResends(async ({ resends, storage, dispatch, session, settle, setMessageReader }) => {
      await hold(resends, session, settle);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      setMessageReader(async () => {
        entered.resolve();
        await release.promise;
        return refusedRows;
      });
      const take = spyOn(storage, "takeNativeAgentSignInResend");
      try {
        const scan = resends.resendHeldPrompts();
        await entered.promise;
        await storage.dispatchNativeAgentPromptOnce(KEY, "request-new", async () => undefined);
        release.resolve();
        expect(await scan).toBe(0);
        expect(take).toHaveBeenCalledTimes(1);
        expect(await take.mock.results[0]!.value).toBeNull();
        expect(dispatch).not.toHaveBeenCalled();
        expect((await session()).signInResend).toBeUndefined();
      } finally {
        release.resolve();
        take.mockRestore();
      }
    });
  });

  test("the identity is stable, so two attempts can never be two turns", () => {
    expect(signInResendRequestId("request-1")).toBe(signInResendRequestId("request-1"));
    expect(signInResendRequestId("request-1")).not.toBe("request-1");
  });

  test("a failed resend is not retried; the user sees the card and resends", async () => {
    await withResends(async ({ resends, dispatch, session, settle }) => {
      await hold(resends, session, settle);
      dispatch.mockRejectedValueOnce(new Error("Response was lost"));
      const warn = console.warn;
      console.warn = () => {};
      try {
        await expect(resends.resendHeldPrompts()).resolves.toBe(0);
      } finally {
        console.warn = warn;
      }
      expect((await session()).signInResend).toBeUndefined();
      await expect(resends.resendHeldPrompts()).resolves.toBe(0);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });

  test("drops the hold when the refusal is no longer the session's last word", async () => {
    await withResends(async ({ resends, dispatch, setRows, session, settle }) => {
      await hold(resends, session, settle);
      setRows([...refusedRows, { id: "user-2", role: "user", content: "never mind" }]);
      await expect(resends.resendHeldPrompts()).resolves.toBe(0);
      expect(dispatch).not.toHaveBeenCalled();
      expect((await session()).signInResend).toBeUndefined();
    });
  });

  test("an unfocused saved draft survives a sign-in resend without blocking it", async () => {
    await withResends(async ({ resends, storage, dispatch, session, settle }) => {
      await hold(resends, session, settle);
      const draft = { text: "Something else", mentions: [], attachments: [] };
      await storage.saveComposeDraft(DRAFT_KEY, "environment", ENVIRONMENT, draft);
      storage.mailDraftFocus.report("editor", 1, DRAFT_KEY + "-other");
      await expect(resends.resendHeldPrompts()).resolves.toBe(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0]![0].prompt).toBe(INPUT.prompt);
      expect((await storage.getComposeDraft(DRAFT_KEY))?.value).toEqual(draft);
      expect((await session()).signInResend).toBeUndefined();
    });
  });

  test("a focused unsaved draft defers the resend until the last editor releases it", async () => {
    await withResends(async ({ resends, storage, dispatch, session, settle }) => {
      await hold(resends, session, settle);
      storage.mailDraftFocus.report("one", 1, DRAFT_KEY);
      storage.mailDraftFocus.report("two", 1, DRAFT_KEY);
      await expect(resends.resendHeldPrompts()).resolves.toBe(0);
      storage.mailDraftFocus.report("one", 2, null);
      resends.resumeAfterDraftRelease();
      await settle();
      expect(dispatch).not.toHaveBeenCalled();
      expect((await session()).signInResend?.requestId).toBe(INPUT.requestId);

      storage.mailDraftFocus.report("two", 2, null);
      resends.resumeAfterDraftRelease();
      resends.resumeAfterDraftRelease();
      await settle();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0]![0].requestId).toBe(signInResendRequestId(INPUT.requestId));
      expect((await session()).signInResend).toBeUndefined();
    });
  });

  test("the editor's unchanged copy of the refused prompt does not hold its own resend", async () => {
    await withResends(async ({ resends, storage, dispatch, session, settle }) => {
      await hold(resends, session, settle);
      storage.mailDraftFocus.report("editor", 1, DRAFT_KEY, INPUT.requestId);
      await expect(resends.resendHeldPrompts()).resolves.toBe(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });

  test("an expired focus hold lets an interrupted turn continue without another sign-in", async () => {
    await withResends(async ({ resends, storage, dispatch, session, setRows, settle }) => {
      setRows(interruptedRows);
      await hold(resends, session, settle);
      const clock = spyOn(performance, "now").mockReturnValue(100);
      try {
        storage.mailDraftFocus.report("editor", 1, DRAFT_KEY);
        resends.resendAll();
        await settle();
        expect(dispatch).not.toHaveBeenCalled();
        clock.mockReturnValue(12_100);
        resends.resumeAfterDraftRelease();
        await settle();
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(dispatch.mock.calls[0]![0].prompt).toBe(SIGN_IN_CONTINUE_PROMPT);
      } finally {
        clock.mockRestore();
      }
    });
  });

  test("releasing focus cannot resend a newer refusal that still needs a sign-in", async () => {
    await withResends(async ({ resends, storage, dispatch, session, settle }) => {
      await hold(resends, session, settle);
      storage.mailDraftFocus.report("editor", 1, DRAFT_KEY);
      await expect(resends.resendHeldPrompts()).resolves.toBe(0);
      const newer = { ...INPUT, requestId: "newer" };
      await storage.dispatchNativeAgentPromptOnce(KEY, newer.requestId, async () => undefined);
      resends.remember(await session(), newer, newer.prompt, { literalPrompt: true });
      resends.noteTurnEnded(await session());
      await settle();
      storage.mailDraftFocus.report("editor", 2, null);
      resends.resumeAfterDraftRelease();
      await settle();
      expect(dispatch).not.toHaveBeenCalled();
      expect((await session()).signInResend?.requestId).toBe(newer.requestId);
    });
  });

  test("a stopped environment keeps the hold for a later sign-in", async () => {
    await withResends(async ({ resends, storage, dispatch, session, settle }) => {
      await hold(resends, session, settle);
      await storage.updateEnvironment(ENVIRONMENT, { status: "stopped" });
      await expect(resends.resendHeldPrompts()).resolves.toBe(0);
      expect(dispatch).not.toHaveBeenCalled();
      expect((await session()).signInResend?.requestId).toBe("request-1");
    });
  });

  test("a restart during the deferral still resends once the draft is released", async () => {
    await withResends(async ({ resends, storage, dispatch, session, settle, restart }) => {
      await hold(resends, session, settle);
      storage.mailDraftFocus.report("editor", 1, DRAFT_KEY);
      await expect(resends.resendHeldPrompts()).resolves.toBe(0);
      expect((await session()).signInResend?.signedInAt).toBeString();

      // The new process has no memory of the sign-in; focus is not persisted.
      const restarted = restart();
      restarted.resumeAfterDraftRelease();
      await settle();
      expect(dispatch).not.toHaveBeenCalled();
      restarted.resumeAfterDraftRelease();
      await settle();
      expect(dispatch).not.toHaveBeenCalled();

      storage.mailDraftFocus.report("editor", 2, null);
      restarted.resumeAfterDraftRelease();
      restarted.resumeAfterDraftRelease();
      await settle();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0]![0].requestId).toBe(signInResendRequestId(INPUT.requestId));
      expect((await session()).signInResend).toBeUndefined();
    });
  });

  test("after a restart a newer refusal with no sign-in stays pending", async () => {
    await withResends(async ({ resends, storage, dispatch, session, settle, restart }) => {
      await hold(resends, session, settle);
      storage.mailDraftFocus.report("editor", 1, DRAFT_KEY);
      await expect(resends.resendHeldPrompts()).resolves.toBe(0);
      const newer = { ...INPUT, requestId: "newer" };
      await storage.dispatchNativeAgentPromptOnce(KEY, newer.requestId, async () => undefined);
      resends.remember(await session(), newer, newer.prompt, { literalPrompt: true });
      resends.noteTurnEnded(await session());
      await settle();
      expect((await session()).signInResend?.signedInAt).toBeUndefined();

      storage.mailDraftFocus.report("editor", 2, null);
      const restarted = restart();
      restarted.resumeAfterDraftRelease();
      await settle();
      restarted.resumeAfterDraftRelease();
      await settle();
      expect(dispatch).not.toHaveBeenCalled();
      expect((await session()).signInResend?.requestId).toBe(newer.requestId);
    });
  });

  test("a transient read failure after release is retried with backoff, sending once", async () => {
    await withResends(
      async ({ resends, storage, dispatch, session, settle, setMessageReader, advance }) => {
        await hold(resends, session, settle);
        storage.mailDraftFocus.report("editor", 1, DRAFT_KEY);
        await expect(resends.resendHeldPrompts()).resolves.toBe(0);

        let failures = 1;
        setMessageReader(async () => {
          if (failures-- > 0) throw new Error("bridge unavailable");
          return refusedRows;
        });
        storage.mailDraftFocus.report("editor", 2, null);
        resends.resumeAfterDraftRelease();
        await settle();
        expect(dispatch).not.toHaveBeenCalled();
        expect((await session()).signInResend?.requestId).toBe(INPUT.requestId);

        // Still backing off: no second read yet.
        resends.resumeAfterDraftRelease();
        await settle();
        expect(dispatch).not.toHaveBeenCalled();

        advance(2_000);
        resends.resumeAfterDraftRelease();
        resends.resumeAfterDraftRelease();
        await settle();
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(dispatch.mock.calls[0]![0].requestId).toBe(signInResendRequestId(INPUT.requestId));
        expect((await session()).signInResend).toBeUndefined();

        advance(60_000);
        resends.resumeAfterDraftRelease();
        await settle();
        expect(dispatch).toHaveBeenCalledTimes(1);
      },
    );
  });

  test("an environment stopped at release resends once it runs again", async () => {
    await withResends(async ({ resends, storage, dispatch, session, settle, advance }) => {
      await hold(resends, session, settle);
      storage.mailDraftFocus.report("editor", 1, DRAFT_KEY);
      await expect(resends.resendHeldPrompts()).resolves.toBe(0);
      await storage.updateEnvironment(ENVIRONMENT, { status: "stopped" });
      storage.mailDraftFocus.report("editor", 2, null);
      resends.resumeAfterDraftRelease();
      await settle();
      expect(dispatch).not.toHaveBeenCalled();
      expect((await session()).signInResend?.requestId).toBe(INPUT.requestId);

      await storage.updateEnvironment(ENVIRONMENT, { status: "running" });
      advance(2_000);
      resends.resumeAfterDraftRelease();
      await settle();
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });

  test("a dispatch that fails after taking the record is not retried", async () => {
    await withResends(async ({ resends, storage, dispatch, session, settle, advance }) => {
      await hold(resends, session, settle);
      storage.mailDraftFocus.report("editor", 1, DRAFT_KEY);
      await expect(resends.resendHeldPrompts()).resolves.toBe(0);
      dispatch.mockImplementationOnce(async () => {
        throw new Error("ambiguous");
      });
      storage.mailDraftFocus.report("editor", 2, null);
      resends.resumeAfterDraftRelease();
      await settle();
      expect(dispatch).toHaveBeenCalledTimes(1);

      advance(60_000);
      resends.resumeAfterDraftRelease();
      await settle();
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });

  test("a refusal whose turn-end edge has not run yet still goes out", async () => {
    await withResends(async ({ resends, dispatch, session }) => {
      resends.remember(await session(), INPUT, "Fix the build", { literalPrompt: true });
      await expect(resends.resendHeldPrompts()).resolves.toBe(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
    });
  });
});
