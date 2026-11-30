/**
 * A resume replaces the tab's provider session, and the session it replaced
 * is closed. A new agent tab is given an empty session before its resume
 * picker opens, so without the close every resume left one behind; on Grok,
 * an agent process holding an `ACP_MAX_SESSIONS` slot. The close follows tab
 * teardown's last-owner rules: a session another tab shares, or a Multi
 * Review owns, is left alone.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { BUILD_PIPELINE_AGENTS } from "@orkestrator/protocol/build-pipeline";
import {
  MULTI_REVIEW_WORKFLOW_VERSION,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import {
  isNativeAgentConversationOpenElsewhereError,
  NativeAgentConversationOpenElsewhereError,
  NativeAgentProviderSessionMissingError,
  type NativeAgentRuntimeProvider,
} from "./service-shared.js";
import { nativeAgentSessionStorageKey } from "./service.js";
import { createProviderStub, internals, withService } from "./service-projection-test-support.js";
import {
  replacedSessionCloseIntent,
  withProviderSessionTeardownLock,
} from "../provider-session-ownership.js";

type Agent = (typeof BUILD_PIPELINE_AGENTS)[number];

function resumableStub(
  agent: Agent,
  resumedId = "provider-resumed",
  behaviour: Parameters<typeof createProviderStub>[1] = {},
) {
  const stub = createProviderStub(agent, behaviour);
  const resumeSession = mock(async (_sessionId: string) => resumedId);
  const closeSession = mock(async (_sessionId: string) => undefined);
  Object.assign(stub.provider as NativeAgentRuntimeProvider, { resumeSession, closeSession });
  return { provider: stub.provider, resumeSession, closeSession };
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

const tab = (agent: Agent, tabId = "tab-new") => ({
  environmentId: "env-1",
  agent,
  logicalSessionKey: `env-env-1:${tabId}`,
});

function reviewOwning(providerSessionId: string): MultiReviewWorkflow {
  return {
    version: MULTI_REVIEW_WORKFLOW_VERSION,
    controller: "backend",
    id: "multi-1",
    environmentId: "env-1",
    projectId: "proj-1",
    targetBranch: "main",
    phase: "reviewing",
    reviewers: [{ id: "reviewer-1", agent: "claude", model: "opus", status: "pending" }],
    reviewSession: {
      agent: "codex",
      model: "gpt-6",
      sessionKey: "multi-review:multi-1:review",
      providerSessionId,
      requestIds: [],
      status: "running",
      startedAt: new Date(0).toISOString(),
    },
    addressFindingsModel: { agent: "codex", model: "gpt-6" },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    backendRevision: 1,
  };
}

afterEach(() => {
  mock.restore();
});

describe("resume closes the session it replaced", () => {
  for (const agent of BUILD_PIPELINE_AGENTS) {
    test(`${agent}: the new tab's empty session is closed once the resume is adopted`, async () => {
      const { provider, resumeSession, closeSession } = resumableStub(agent);
      const onConversationRetired = mock(
        (_environmentId: string, _key: string, _sessionId: string) => {},
      );
      await withService(
        {
          prefix: `orkestrator-resume-close-${agent}-`,
          provider: async () => provider,
          onConversationRetired,
        },
        async ({ service, storage }) => {
          const identity = tab(agent);
          const created = await service.ensureSession(identity);
          expect(created.providerSessionId).toBe("provider-session");

          await expect(
            service.resumeProjectionSession({ ...identity, providerSessionId: "vendor-old" }),
          ).resolves.toMatchObject({ sessionId: "provider-resumed" });

          expect(resumeSession).toHaveBeenCalledTimes(1);
          expect(closeSession.mock.calls).toEqual([["provider-session"]]);
          expect(onConversationRetired.mock.calls).toEqual([
            ["env-1", identity.logicalSessionKey, "provider-session"],
          ]);
          const key = nativeAgentSessionStorageKey("env-1", agent, identity.logicalSessionKey);
          expect((await storage.getNativeAgentSession(key))?.providerSessionId).toBe(
            "provider-resumed",
          );
          // The close was journaled for replay, and cleared once it was confirmed.
          expect((await storage.getEnvironment("env-1"))?.tabTeardownIntents).toBeUndefined();
        },
      );
    });
  }

  test("a tab with no session yet has nothing to close", async () => {
    const { provider, closeSession } = resumableStub("grok");
    await withService(
      { prefix: "orkestrator-resume-close-unmapped-", provider: async () => provider },
      async ({ service }) => {
        await service.resumeProjectionSession({ ...tab("grok"), providerSessionId: "vendor-old" });
        expect(closeSession).not.toHaveBeenCalled();
      },
    );
  });

  test("resuming the session the tab already shows closes nothing", async () => {
    const { provider, closeSession } = resumableStub("grok", "provider-session");
    await withService(
      { prefix: "orkestrator-resume-close-in-place-", provider: async () => provider },
      async ({ service }) => {
        const identity = tab("grok");
        await service.ensureSession(identity);
        await service.resumeProjectionSession({ ...identity, providerSessionId: "vendor-old" });
        expect(closeSession).not.toHaveBeenCalled();
      },
    );
  });

  test("a session another tab still maps is left running", async () => {
    const { provider, closeSession } = resumableStub("grok");
    await withService(
      { prefix: "orkestrator-resume-close-shared-", provider: async () => provider },
      async ({ service }) => {
        const identity = tab("grok");
        await service.ensureSession(identity);
        await service.adoptSession({
          ...tab("grok", "tab-other"),
          providerSessionId: "provider-session",
        });
        await service.resumeProjectionSession({ ...identity, providerSessionId: "vendor-old" });
        expect(closeSession).not.toHaveBeenCalled();
      },
    );
  });

  for (const acquisition of ["adopt", "resume"] as const) {
    test(`${acquisition} waits for replacement cleanup's no-owner snapshot`, async () => {
      const snapshotRead = gate();
      const releaseSnapshot = gate();
      const acquisitionReady = gate();
      let live = true;
      const order: string[] = [];
      const { provider, resumeSession, closeSession } = resumableStub("grok", "provider-resumed", {
        status: async (id) => (id === "provider-session" && !live ? "missing" : "idle"),
        send: async (id) => {
          if (id === "provider-session" && !live) throw new Error("Session is closed");
          order.push(`send:${id}`);
        },
      });
      resumeSession.mockImplementation(async (id) => {
        order.push(`resume:${id}`);
        if (id === "provider-session") live = true;
        return id === "provider-session" ? id : "provider-resumed";
      });
      closeSession.mockImplementation(async (id) => {
        order.push(`close:${id}`);
        if (id === "provider-session") live = false;
      });
      await withService(
        {
          prefix: `orkestrator-resume-close-acquire-${acquisition}-`,
          provider: async () => provider,
        },
        async ({ service, storage }) => {
          const identity = tab("grok");
          const other = tab("grok", "tab-other");
          await service.ensureSession(identity);
          const listWorkflows = storage.listMultiReviewWorkflows.bind(storage);
          spyOn(storage, "listMultiReviewWorkflows").mockImplementation(async (environmentId) => {
            const workflows = await listWorkflows(environmentId);
            // The ownership helper has already captured an empty tab snapshot.
            snapshotRead.open();
            await releaseSnapshot.opened;
            return workflows;
          });
          const replacing = service.resumeProjectionSession({
            ...identity,
            providerSessionId: "vendor-old",
          });
          await snapshotRead.opened;
          const resolveProvider = internals(service).provider.bind(service);
          spyOn(internals(service), "provider").mockImplementation(async (input) => {
            const resolved = await resolveProvider(input);
            if (input.logicalSessionKey === other.logicalSessionKey) acquisitionReady.open();
            return resolved;
          });
          const status = spyOn(provider, "status");
          const input = { ...other, providerSessionId: "provider-session" };
          // Handle rejection immediately; a failed acquisition must not kill the backend.
          const acquiring = (
            acquisition === "adopt"
              ? service.adoptSession(input)
              : service.resumeProjectionSession(input)
          ).then(
            (value) => ({ value, error: undefined }),
            (error: unknown) => ({ value: undefined, error }),
          );
          try {
            await acquisitionReady.opened;
            // Drain continuations after provider resolution. No elapsed-time race:
            // the snapshot gate remains closed until these assertions finish.
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(status).not.toHaveBeenCalledWith("provider-session");
            expect(resumeSession.mock.calls.map(([id]) => id)).toEqual(["vendor-old"]);
            const key = nativeAgentSessionStorageKey("env-1", "grok", other.logicalSessionKey);
            expect(await storage.getNativeAgentSession(key)).toBeNull();
          } finally {
            releaseSnapshot.open();
            await replacing;
          }
          const result = await acquiring;
          if (acquisition === "adopt") {
            expect(result.error).toBeInstanceOf(NativeAgentProviderSessionMissingError);
            // A direct adoption cannot resurrect a closed process. Resume it
            // after the close, then publish the new live owner.
            await service.resumeProjectionSession(input);
          } else {
            expect(result.error).toBeUndefined();
            expect(result.value).toMatchObject({ sessionId: "provider-session" });
          }
          expect(order.slice(0, 3)).toEqual([
            "resume:vendor-old",
            "close:provider-session",
            "resume:provider-session",
          ]);
          const key = nativeAgentSessionStorageKey("env-1", "grok", other.logicalSessionKey);
          expect((await storage.getNativeAgentSession(key))?.providerSessionId).toBe(
            "provider-session",
          );
          expect(await provider.status("provider-session")).toBe("idle");
          await service.dispatchPrompt({ ...other, prompt: "Continue", requestId: "after-close" });
          expect(order).toContain("send:provider-session");
          expect(closeSession.mock.calls).toEqual([["provider-session"]]);
        },
      );
    });
  }

  test("an adoption already publishing its mapping fences replacement cleanup", async () => {
    const publishing = gate();
    const releasePublication = gate();
    const refreshed = gate();
    const { provider, closeSession } = resumableStub("grok", "provider-resumed", {
      interactiveSnapshot: async (id) => {
        if (id === "provider-resumed") refreshed.open();
        return { status: "idle", messages: [] };
      },
    });
    await withService(
      { prefix: "orkestrator-resume-close-acquire-first-", provider: async () => provider },
      async ({ service, storage }) => {
        const identity = tab("grok");
        const other = tab("grok", "tab-other");
        await service.ensureSession(identity);
        const adopt = storage.adoptNativeAgentSession.bind(storage);
        spyOn(storage, "adoptNativeAgentSession").mockImplementation(async (input) => {
          if (input.logicalSessionKey === other.logicalSessionKey) {
            publishing.open();
            await releasePublication.opened;
          }
          return adopt(input);
        });
        const acquiring = service.adoptSession({ ...other, providerSessionId: "provider-session" });
        await publishing.opened;
        const replacing = service.resumeProjectionSession({
          ...identity,
          providerSessionId: "vendor-old",
        });
        try {
          await refreshed.opened;
          expect(closeSession).not.toHaveBeenCalled();
        } finally {
          releasePublication.open();
          await Promise.all([acquiring, replacing]);
        }
        expect(closeSession).not.toHaveBeenCalled();
        expect((await service.getProjection(other))?.sessionId).toBe("provider-session");
      },
    );
  });

  test("a resume whose reopened session closes before adoption reopens it again", async () => {
    const adopting = gate();
    const releaseAdoption = gate();
    let live = true;
    let reopened = false;
    const order: string[] = [];
    const { provider, resumeSession, closeSession } = resumableStub("grok", "provider-resumed", {
      status: async (id) => (id === "provider-session" && !live ? "missing" : "idle"),
    });
    resumeSession.mockImplementation(async (id) => {
      order.push(`resume:${id}`);
      if (id !== "provider-session") return "provider-resumed";
      live = true;
      reopened = true;
      return id;
    });
    closeSession.mockImplementation(async (id) => {
      order.push(`close:${id}`);
      if (id === "provider-session") live = false;
    });
    await withService(
      { prefix: "orkestrator-resume-close-reopen-", provider: async () => provider },
      async ({ service, storage }) => {
        // The first owner is not a tab: a conversation an open tab holds is
        // never resumed into a second tab (see the describe block below), so
        // this race needs an owner the one-tab rule does not count.
        const identity = {
          environmentId: "env-1",
          agent: "grok" as const,
          logicalSessionKey: "owner-1",
        };
        const other = tab("grok", "tab-other");
        await service.ensureSession(identity);
        const resolveProvider = internals(service).provider.bind(service);
        let paused = false;
        spyOn(internals(service), "provider").mockImplementation(async (input) => {
          const resolved = await resolveProvider(input);
          // The other tab's adoption, after its reopen released the fence.
          if (input.logicalSessionKey === other.logicalSessionKey && reopened && !paused) {
            paused = true;
            adopting.open();
            await releaseAdoption.opened;
          }
          return resolved;
        });
        const acquiring = service.resumeProjectionSession({
          ...other,
          providerSessionId: "provider-session",
        });
        try {
          await adopting.opened;
          // The first tab resumes away and, seeing no other owner, closes it.
          await service.resumeProjectionSession({ ...identity, providerSessionId: "vendor-old" });
        } finally {
          releaseAdoption.open();
        }
        await expect(acquiring).resolves.toMatchObject({ sessionId: "provider-session" });
        expect(order).toEqual([
          "resume:provider-session",
          "resume:vendor-old",
          "close:provider-session",
          "resume:provider-session",
        ]);
        const key = nativeAgentSessionStorageKey("env-1", "grok", other.logicalSessionKey);
        expect((await storage.getNativeAgentSession(key))?.providerSessionId).toBe(
          "provider-session",
        );
        expect(await provider.status("provider-session")).toBe("idle");
      },
    );
  });

  test("a session a Multi Review owns is left to the workflow", async () => {
    const { provider, closeSession } = resumableStub("codex");
    await withService(
      { prefix: "orkestrator-resume-close-workflow-", provider: async () => provider },
      async ({ service, storage }) => {
        const identity = tab("codex");
        await service.ensureSession(identity);
        await storage.saveMultiReviewWorkflow(
          "multi-1",
          "env-1",
          1,
          reviewOwning("provider-session"),
        );
        await service.resumeProjectionSession({ ...identity, providerSessionId: "vendor-old" });
        expect(closeSession).not.toHaveBeenCalled();
      },
    );
  });

  test("a failed close does not fail the resume, and logs no session content", async () => {
    const { provider, closeSession } = resumableStub("grok");
    closeSession.mockImplementation(async () => {
      throw new Error("Grok close is pending: secret-session-detail");
    });
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    await withService(
      { prefix: "orkestrator-resume-close-failed-", provider: async () => provider },
      async ({ service, storage }) => {
        const identity = tab("grok");
        await service.ensureSession(identity);
        await expect(
          service.resumeProjectionSession({ ...identity, providerSessionId: "vendor-old" }),
        ).resolves.toMatchObject({ sessionId: "provider-resumed" });
        expect(closeSession).toHaveBeenCalledTimes(1);
        // Left for `reconcile_tab_teardowns` to replay.
        const expected = replacedSessionCloseIntent("grok", "provider-session");
        const intents = (await storage.getEnvironment("env-1"))?.tabTeardownIntents ?? {};
        expect(Object.values(intents)).toEqual([
          { ...expected, createdAt: expect.any(String) as unknown as string },
        ]);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("resume.close-replaced-failed agent=grok error.name=Error"),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-session-detail");
      },
    );
  });

  test("a replaced session in an environment the journal cannot hold is still closed once", async () => {
    const { provider, closeSession } = resumableStub("grok");
    await withService(
      { prefix: "orkestrator-resume-close-unjournaled-", provider: async () => provider },
      async ({ service, storage }) => {
        const identity = tab("grok");
        await service.ensureSession(identity);
        spyOn(storage, "setTabTeardownIntent").mockImplementation(async () => {
          throw new Error("Environment not found: env-1");
        });
        const clear = spyOn(storage, "clearTabTeardownIntent");
        await service.resumeProjectionSession({ ...identity, providerSessionId: "vendor-old" });
        expect(closeSession.mock.calls).toEqual([["provider-session"]]);
        expect(clear).not.toHaveBeenCalled();
      },
    );
  });

  test("waits for a tab teardown of the same session, then sees its result", async () => {
    let releaseTeardown!: () => void;
    const teardownHeld = new Promise<void>((resolve) => {
      releaseTeardown = resolve;
    });
    // The resume's close is already queued on the lock when the projection
    // refresh beside it reads the resumed session; only then does the other
    // tab's teardown finish.
    const { provider, closeSession } = resumableStub("grok", "provider-resumed", {
      interactiveSnapshot: async (sessionId) => {
        if (sessionId === "provider-resumed") releaseTeardown();
        return { status: "idle", messages: [] };
      },
    });
    await withService(
      { prefix: "orkestrator-resume-close-locked-", provider: async () => provider },
      async ({ service, storage }) => {
        const identity = tab("grok");
        const other = tab("grok", "tab-other");
        await service.ensureSession(identity);
        await service.adoptSession({ ...other, providerSessionId: "provider-session" });
        let teardownEntered!: () => void;
        const entered = new Promise<void>((resolve) => {
          teardownEntered = resolve;
        });
        // The other tab's teardown holds the lock and sees this tab's mapping,
        // so it skips the provider close and only retires its own mapping.
        const teardown = withProviderSessionTeardownLock(
          storage,
          "env-1",
          "grok",
          "provider-session",
          async () => {
            teardownEntered();
            await teardownHeld;
            await storage.invalidateNativeAgentSession(
              nativeAgentSessionStorageKey("env-1", "grok", other.logicalSessionKey),
              "provider-session",
            );
          },
        );
        await entered;
        await service.resumeProjectionSession({ ...identity, providerSessionId: "vendor-old" });
        await teardown;
        // The resume checked after the teardown, found no other owner, and
        // closed the session exactly once.
        expect(closeSession.mock.calls).toEqual([["provider-session"]]);
      },
    );
  });
});

/*
 * One conversation, one tab (docs/architecture/native-agent-service.md,
 * "Resume and the tab that holds a conversation"). `orkestrator session
 * resume` bound a second tab to a conversation an open tab still held; the
 * first tab then rendered the second tab's turns.
 */
describe("resume never binds a conversation to a second tab", () => {
  const keyOf = (tabId: string) =>
    nativeAgentSessionStorageKey("env-1", "grok", `env-env-1:${tabId}`);

  test("a conversation another open tab holds is refused before reaching the provider", async () => {
    const { provider, resumeSession, closeSession } = resumableStub("grok", "provider-session");
    await withService(
      { prefix: "orkestrator-resume-held-", provider: async () => provider },
      async ({ service, storage }) => {
        await service.ensureSession(tab("grok", "tab-holder"));
        const second = tab("grok", "tab-second");
        await service.adoptSession({ ...second, providerSessionId: "provider-second" });

        const refused = await service
          .resumeProjectionSession({ ...second, providerSessionId: "provider-session" })
          .then(
            () => undefined,
            (error: unknown) => error,
          );

        expect(refused).toBeInstanceOf(NativeAgentConversationOpenElsewhereError);
        expect((refused as NativeAgentConversationOpenElsewhereError).holderTabId).toBe(
          "tab-holder",
        );
        expect(isNativeAgentConversationOpenElsewhereError(refused)).toBe(true);
        expect(resumeSession).not.toHaveBeenCalled();
        expect(closeSession).not.toHaveBeenCalled();
        // Neither tab moved.
        expect((await storage.getNativeAgentSession(keyOf("tab-holder")))?.providerSessionId).toBe(
          "provider-session",
        );
        expect((await storage.getNativeAgentSession(keyOf("tab-second")))?.providerSessionId).toBe(
          "provider-second",
        );
      },
    );
  });

  test("a resume-list id the provider resolves to a held session is refused before adoption", async () => {
    const { provider, resumeSession, closeSession } = resumableStub("grok", "provider-session");
    await withService(
      { prefix: "orkestrator-resume-held-alias-", provider: async () => provider },
      async ({ service, storage }) => {
        await service.ensureSession(tab("grok", "tab-holder"));
        const second = tab("grok", "tab-second");
        await service.adoptSession({ ...second, providerSessionId: "provider-second" });

        await expect(
          service.resumeProjectionSession({ ...second, providerSessionId: "vendor-alias" }),
        ).rejects.toBeInstanceOf(NativeAgentConversationOpenElsewhereError);

        expect(resumeSession.mock.calls.map(([id]) => id)).toEqual(["vendor-alias"]);
        expect(closeSession).not.toHaveBeenCalled();
        expect((await storage.getNativeAgentSession(keyOf("tab-second")))?.providerSessionId).toBe(
          "provider-second",
        );
      },
    );
  });

  test("a queued resume cannot reach the provider or overwrite the winner's controls", async () => {
    const { provider } = resumableStub("grok");
    const entered = gate();
    const release = gate();
    const resume = mock<NonNullable<NativeAgentRuntimeProvider["resumeSession"]>>(async (id) => {
      entered.open();
      await release.opened;
      return id;
    });
    provider.resumeSession = resume;
    await withService(
      { prefix: "orkestrator-resume-race-", provider: async () => provider },
      async ({ service, storage }) => {
        const first = tab("grok", "tab-a");
        const second = tab("grok", "tab-b");
        await service.adoptSession({ ...first, providerSessionId: "provider-a" });
        await service.adoptSession({ ...second, providerSessionId: "provider-b" });

        const winning = service.resumeProjectionSession({
          ...first,
          providerSessionId: "provider-free",
          controls: { modelId: "winning-model" },
        });
        await Promise.race([
          entered.opened,
          winning.then(() => {
            throw new Error("Resume finished without reaching the provider");
          }),
        ]);
        const losing = service
          .resumeProjectionSession({
            ...second,
            providerSessionId: "provider-free",
            controls: { modelId: "losing-model" },
          })
          .catch((error: unknown) => error);
        release.open();
        await winning;
        expect(await losing).toBeInstanceOf(NativeAgentConversationOpenElsewhereError);

        expect(resume).toHaveBeenCalledTimes(1);
        expect(resume.mock.calls[0]?.[1]).toEqual({ modelId: "winning-model" });
        expect(await storage.getNativeAgentSession(keyOf("tab-a"))).toMatchObject({
          providerSessionId: "provider-free",
          controls: { modelId: "winning-model" },
        });
        expect(await storage.getNativeAgentSession(keyOf("tab-b"))).toMatchObject({
          providerSessionId: "provider-b",
        });
      },
    );
  });

  test.each([true, false])(
    "Codex thread identity is exclusive across distinct handles (persisted: %s)",
    async (persisted) => {
      const { provider } = resumableStub("codex", "bridge-a", {
        sessionStateSnapshot: async (id) => ({
          status: "idle",
          ...(id === "bridge-a" ? { resumableSessionId: "thread-1" } : {}),
        }),
      });
      const resume = mock(async () => "bridge-b");
      provider.resumeSession = resume;
      await withService(
        { prefix: "orkestrator-resume-codex-thread-", provider: async () => provider },
        async ({ service, storage }) => {
          const holder = tab("codex", "tab-holder");
          const second = tab("codex", "tab-second");
          const holderKey = nativeAgentSessionStorageKey(
            "env-1",
            "codex",
            holder.logicalSessionKey,
          );
          await service.adoptSession({ ...holder, providerSessionId: "bridge-a" });
          if (persisted) {
            await storage.recordNativeAgentSessionResumeIdentity(holderKey, "bridge-a", "thread-1");
          }
          await service.adoptSession({ ...second, providerSessionId: "bridge-source" });
          const result = service.resumeProjectionSession({
            ...second,
            providerSessionId: "thread-1",
          });
          await expect(result).rejects.toMatchObject({ holderTabId: "tab-holder" });
          expect(resume).not.toHaveBeenCalled();
          expect(await storage.getNativeAgentSession(holderKey)).toMatchObject({
            providerSessionId: "bridge-a",
          });
          expect(
            await storage.getNativeAgentSession(
              nativeAgentSessionStorageKey("env-1", "codex", second.logicalSessionKey),
            ),
          ).toMatchObject({ providerSessionId: "bridge-source" });
        },
      );
    },
  );

  test("Codex publishes the thread identity as soon as the resumed handle is adopted", async () => {
    const { provider, resumeSession } = resumableStub("codex", "bridge-a");
    await withService(
      { prefix: "orkestrator-resume-codex-publish-", provider: async () => provider },
      async ({ service, storage }) => {
        const first = tab("codex", "tab-first");
        await service.resumeProjectionSession({ ...first, providerSessionId: "thread-1" });
        expect(
          await storage.getNativeAgentSession(
            nativeAgentSessionStorageKey("env-1", "codex", first.logicalSessionKey),
          ),
        ).toMatchObject({
          providerSessionId: "bridge-a",
          resumeIdentity: { providerSessionId: "bridge-a", resumableSessionId: "thread-1" },
        });
        await expect(
          service.resumeProjectionSession({
            ...tab("codex", "tab-second"),
            providerSessionId: "thread-1",
          }),
        ).rejects.toMatchObject({ holderTabId: "tab-first" });
        expect(resumeSession).toHaveBeenCalledTimes(1);
      },
    );
  });

  test("a tab whose close is pending no longer holds its conversation", async () => {
    const { provider } = resumableStub("grok", "provider-session");
    await withService(
      { prefix: "orkestrator-resume-held-closing-", provider: async () => provider },
      async ({ service, storage }) => {
        await service.ensureSession(tab("grok", "tab-holder"));
        await storage.setTabTeardownIntent("env-1", {
          tabId: "tab-holder",
          kind: "grok-native",
          sessionId: "provider-session",
          createdAt: new Date(0).toISOString(),
        });
        const second = tab("grok", "tab-second");

        await expect(
          service.resumeProjectionSession({ ...second, providerSessionId: "provider-session" }),
        ).resolves.toMatchObject({ sessionId: "provider-session" });
        expect((await storage.getNativeAgentSession(keyOf("tab-second")))?.providerSessionId).toBe(
          "provider-session",
        );
      },
    );
  });

  test("a backend workflow's session is not a tab and does not block a resume", async () => {
    const { provider } = resumableStub("grok", "provider-worker");
    await withService(
      { prefix: "orkestrator-resume-held-workflow-", provider: async () => provider },
      async ({ service }) => {
        await service.adoptSession({
          environmentId: "env-1",
          agent: "grok",
          logicalSessionKey: "pipeline-1:build:0",
          providerSessionId: "provider-worker",
        });
        await expect(
          service.resumeProjectionSession({
            ...tab("grok", "tab-viewer"),
            providerSessionId: "provider-worker",
          }),
        ).resolves.toMatchObject({ sessionId: "provider-worker" });
      },
    );
  });
});
