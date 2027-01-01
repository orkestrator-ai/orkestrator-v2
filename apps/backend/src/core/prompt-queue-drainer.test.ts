import { describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { StorageService } from "./storage/service.js";
import { PromptQueueDrainer } from "./prompt-queue-drainer.js";
import { claudeTmuxDraftKey, TmuxSubmitHeldByDraftError } from "./tmux/draft-hold.js";
import { TmuxSubmitHeldByPlanModeError } from "./tmux/plan-mode.js";

const ENVIRONMENT_ID = "env-1";
const TAB_ID = "tab-1";
const STATE_KEY = `env:${ENVIRONMENT_ID}:tab:${TAB_ID}`;
const QUEUE_KEY = `claude-tmux\0${STATE_KEY}`;
const DRAFT_KEY = `claude-tmux:${ENVIRONMENT_ID}:${encodeURIComponent(STATE_KEY)}`;

interface Invocation {
  command: string;
  args: Record<string, unknown>;
}

interface Harness {
  drainer: PromptQueueDrainer;
  storage: StorageService;
  calls: Invocation[];
  submits(): Invocation[];
  /** Controls what `claude_tmux_status` reports on the next read. */
  tmux: { running: boolean; busy: boolean } | null;
  fail: { start?: string; submit?: string };
  onStatus?: () => Promise<void>;
  onSubmit?: () => Promise<void>;
  queue(): Promise<Awaited<ReturnType<StorageService["getPromptQueue"]>>>;
  dispose(): Promise<void>;
}

async function harness(
  options: {
    environmentName?: string;
    setupScriptsComplete?: boolean;
    setupPhase?: "pending" | "running" | "ready" | "failed";
    setupOverride?: boolean;
    status?: "running" | "stopped";
    containerId?: string | null;
    maxDispatchAttempts?: number;
  } = {},
): Promise<Harness> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-prompt-queue-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  await storage.addEnvironment({
    id: ENVIRONMENT_ID,
    projectId: "project-1",
    name: options.environmentName ?? "exports",
    branch: "main",
    containerId: options.containerId ?? null,
    status: options.status ?? "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "full",
    order: 0,
    environmentType: "local",
    worktreePath: "/tmp/tmux",
    setupScriptsComplete: options.setupScriptsComplete ?? true,
    ...(options.setupPhase === undefined ? {} : { setupPhase: options.setupPhase }),
    ...(options.setupOverride === undefined ? {} : { setupOverride: options.setupOverride }),
  });

  const context: Harness = {
    tmux: { running: true, busy: false },
    fail: {},
    calls: [],
  } as unknown as Harness;

  const drainer = new PromptQueueDrainer(
    storage,
    async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
      context.calls.push({ command, args });
      if (command === "claude_tmux_status") {
        await context.onStatus?.();
        return context.tmux as T;
      }
      if (command === "claude_tmux_start") {
        if (context.fail.start) throw new Error(context.fail.start);
        context.tmux = { running: true, busy: false };
        return context.tmux as T;
      }
      if (command === "claude_tmux_submit_queued") {
        await context.onSubmit?.();
        if (context.fail.submit) throw new Error(context.fail.submit);
        return undefined as T;
      }
      return undefined as T;
    },
    {
      ...(options.maxDispatchAttempts === undefined
        ? {}
        : { maxDispatchAttempts: options.maxDispatchAttempts }),
      // Zero backoff so a test can drive consecutive attempts without waiting.
      retryBaseMs: 0,
      retryCeilingMs: 0,
    },
  );

  context.drainer = drainer;
  context.storage = storage;
  context.submits = () =>
    context.calls.filter((call) => call.command === "claude_tmux_submit_queued");
  context.queue = () => storage.getPromptQueue(QUEUE_KEY);
  context.dispose = async () => {
    await drainer.shutdown();
    await fs.rm(dataDir, { recursive: true, force: true });
  };
  return context;
}

async function enqueue(
  storage: StorageService,
  messages: Array<Record<string, unknown>>,
): Promise<void> {
  await storage.savePromptQueue(QUEUE_KEY, ENVIRONMENT_ID, messages);
}

describe("PromptQueueDrainer", () => {
  test("mail presence reuses recent tmux liveness while a dispatch probes it", async () => {
    const context = await harness();
    try {
      expect(
        await context.drainer.mailInjectPresence({ environmentId: ENVIRONMENT_ID, tabId: TAB_ID }),
      ).toBe("idle");
      await context.drainer.dispatchMailInject({
        environmentId: ENVIRONMENT_ID,
        tabId: TAB_ID,
        text: "Peer mail",
      });
      const statusReads = context.calls.filter((call) => call.command === "claude_tmux_status");
      expect(statusReads[0]?.args).toEqual({
        environmentId: ENVIRONMENT_ID,
        tabId: TAB_ID,
        livenessMaxAgeMs: 3_000,
      });
      expect(statusReads.length).toBeGreaterThan(1);
      for (const read of statusReads.slice(1))
        expect(read.args).not.toHaveProperty("livenessMaxAgeMs");
    } finally {
      await context.dispose();
    }
  });

  test("a dispatch after an idle presence skips the repeated reads but still probes afresh (BG-15)", async () => {
    const context = await harness();
    const reads = {
      environment: spyOn(context.storage, "getEnvironment"),
      queue: spyOn(context.storage, "getPromptQueue"),
      draft: spyOn(context.storage, "getComposeDraft"),
    };
    const counts = () => ({
      environment: reads.environment.mock.calls.length,
      queue: reads.queue.mock.calls.length,
      draft: reads.draft.mock.calls.length,
      fresh: context.calls.filter(
        (call) => call.command === "claude_tmux_status" && !("livenessMaxAgeMs" in call.args),
      ).length,
    });
    const target = { environmentId: ENVIRONMENT_ID, tabId: TAB_ID };
    try {
      const presence = await context.drainer.mailInjectPresence(target);
      expect(presence).toBe("idle");
      expect(
        await context.drainer.dispatchMailInject({ ...target, text: "mail", presence }),
      ).toEqual({ outcome: "accepted" });
      // Mail uses live focus, so neither gate needs the saved draft.
      expect(counts()).toEqual({ environment: 2, queue: 2, draft: 0, fresh: 1 });

      for (const spy of Object.values(reads)) spy.mockClear();
      context.calls.length = 0;
      // Without a presence, the gate reads before the probe as well.
      expect(await context.drainer.dispatchMailInject({ ...target, text: "mail" })).toEqual({
        outcome: "accepted",
      });
      expect(counts()).toEqual({ environment: 2, queue: 2, draft: 0, fresh: 1 });
    } finally {
      for (const spy of Object.values(reads)) spy.mockRestore();
      await context.dispose();
    }
  });

  test("tmux mail is guarded by who sent it and the environment's kind, whoever opened the tab", async () => {
    const context = await harness();
    const mail = { environmentId: ENVIRONMENT_ID, tabId: TAB_ID, text: "mail" };
    try {
      for (const [interactionMode, queuedByPerson, guarded] of [
        [undefined, undefined, true],
        [undefined, true, undefined],
        ["task", undefined, true],
        ["task", true, true],
        ["interactive", undefined, undefined],
      ] as const) {
        if (interactionMode)
          await context.storage.updateEnvironment(ENVIRONMENT_ID, { interactionMode });
        context.calls.length = 0;
        expect(
          await context.drainer.dispatchMailInject({
            ...mail,
            ...(queuedByPerson ? { queuedByPerson } : {}),
          }),
        ).toEqual({ outcome: "accepted" });
        expect(context.submits()).toHaveLength(1);
        expect(context.submits()[0]!.args.preventPlanMode).toBe(guarded);
      }
    } finally {
      await context.dispose();
    }
  });

  test("tmux mail refused by a tab in Plan mode is held, not lost or doubted", async () => {
    const context = await harness();
    context.onSubmit = async () => {
      throw new TmuxSubmitHeldByPlanModeError();
    };
    try {
      expect(
        await context.drainer.dispatchMailInject({
          environmentId: ENVIRONMENT_ID,
          tabId: TAB_ID,
          text: "mail",
        }),
      ).toEqual({ outcome: "held", reason: "plan-mode" });
    } finally {
      await context.dispose();
    }
  });

  test("tmux mail rechecks focus after its probe and releases without changing the draft", async () => {
    const context = await harness();
    const target = { environmentId: ENVIRONMENT_ID, tabId: TAB_ID };
    const mail = { ...target, text: "mail" };
    try {
      const draft = await context.storage.saveComposeDraft(
        DRAFT_KEY,
        "environment",
        ENVIRONMENT_ID,
        {
          text: "my draft",
          mentions: [],
          attachments: [],
        },
      );
      const presence = await context.drainer.mailInjectPresence(target);
      expect(presence).toBe("idle");
      context.onStatus = async () => {
        context.storage.mailDraftFocus.report("editor", 1, DRAFT_KEY);
      };
      expect(await context.drainer.dispatchMailInject({ ...mail, presence })).toEqual({
        outcome: "held",
        reason: "draft",
      });
      expect(await context.drainer.mailInjectPresence(target)).toBe("draft");
      expect(context.submits()).toHaveLength(0);
      context.storage.mailDraftFocus.report("editor", 2, null);
      expect(await context.drainer.dispatchMailInject(mail)).toEqual({ outcome: "accepted" });
      expect(context.submits()).toHaveLength(1);
      expect(await context.storage.getComposeDraft(DRAFT_KEY)).toEqual(draft);
    } finally {
      await context.dispose();
    }
  });

  test("a dispatch after an idle presence still holds for what changed since", async () => {
    const target = { environmentId: ENVIRONMENT_ID, tabId: TAB_ID };
    const deleting = await harness();
    try {
      const presence = await deleting.drainer.mailInjectPresence(target);
      // Deletion requested between the presence read and the dispatch.
      await deleting.storage.updateEnvironment(ENVIRONMENT_ID, {
        deletionRequestedAt: new Date().toISOString(),
      });
      expect(
        await deleting.drainer.dispatchMailInject({ ...target, text: "mail", presence }),
      ).toEqual({ outcome: "held", reason: "environment-unready" });
      expect(deleting.submits()).toHaveLength(0);
    } finally {
      await deleting.dispose();
    }

    const queued = await harness();
    try {
      const presence = await queued.drainer.mailInjectPresence(target);
      // A user prompt queued while the probe runs.
      queued.onStatus = () =>
        enqueue(queued.storage, [{ id: "user", text: "User work", attachments: [] }]);
      expect(
        await queued.drainer.dispatchMailInject({ ...target, text: "mail", presence }),
      ).toEqual({ outcome: "held", reason: "queue" });
      expect(queued.submits()).toHaveLength(0);
    } finally {
      await queued.dispose();
    }
  });

  test("mail presence uses the environment row its caller already read (#2131)", async () => {
    const context = await harness();
    const getEnvironment = spyOn(context.storage, "getEnvironment");
    const target = { environmentId: ENVIRONMENT_ID, tabId: TAB_ID };
    try {
      const row = (await context.storage.getEnvironment(ENVIRONMENT_ID))!;
      getEnvironment.mockClear();

      // A passed row is used instead of a second read.
      expect(await context.drainer.mailInjectPresence(target, { environment: row })).toBe("idle");
      expect(getEnvironment).not.toHaveBeenCalled();
      // The gate judges the row it was handed, not storage: a row the pass saw
      // being deleted holds the mail even though storage still reads ready.
      expect(
        await context.drainer.mailInjectPresence(target, {
          environment: { ...row, deletionRequestedAt: new Date().toISOString() },
        }),
      ).toBe("environment_unready");
      expect(
        await context.drainer.mailInjectPresence(target, {
          environment: { ...row, status: "stopped" },
        }),
      ).toBe("environment_unready");
      expect(getEnvironment).not.toHaveBeenCalled();

      // A pass that found no row passes null: unready without reading again
      // or probing tmux.
      context.calls.length = 0;
      expect(await context.drainer.mailInjectPresence(target, { environment: null })).toBe(
        "environment_unready",
      );
      expect(getEnvironment).not.toHaveBeenCalled();
      expect(context.calls).toEqual([]);

      // Nothing passed: the gate reads the row itself.
      expect(await context.drainer.mailInjectPresence(target, {})).toBe("idle");
      expect(getEnvironment).toHaveBeenCalledTimes(1);
      await context.storage.updateEnvironment(ENVIRONMENT_ID, {
        deletionRequestedAt: new Date().toISOString(),
      });
      expect(await context.drainer.mailInjectPresence(target)).toBe("environment_unready");
      expect(getEnvironment).toHaveBeenCalledTimes(2);
    } finally {
      getEnvironment.mockRestore();
      await context.dispose();
    }
  });

  test("holds mail instead of starting a stopped tmux session", async () => {
    const context = await harness();
    try {
      context.tmux = null;
      expect(
        await context.drainer.dispatchMailInject({
          environmentId: ENVIRONMENT_ID,
          tabId: TAB_ID,
          text: "Peer mail",
        }),
      ).toEqual({ outcome: "held", reason: "busy" });
      expect(context.calls.some((call) => call.command === "claude_tmux_start")).toBe(false);
      expect(context.submits()).toHaveLength(0);
    } finally {
      await context.dispose();
    }
  });

  test("serializes mail submission with a concurrent user queue append", async () => {
    const context = await harness();
    try {
      let releaseSubmit!: () => void;
      let submitStarted!: () => void;
      const submitted = new Promise<void>((resolve) => {
        submitStarted = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        releaseSubmit = resolve;
      });
      context.onSubmit = async () => {
        submitStarted();
        await blocked;
      };

      const mail = context.drainer.dispatchMailInject({
        environmentId: ENVIRONMENT_ID,
        tabId: TAB_ID,
        text: "Peer mail",
      });
      await submitted;
      let enqueueSettled = false;
      const user = context.storage
        .enqueuePromptQueueMessage(QUEUE_KEY, ENVIRONMENT_ID, {
          id: "user-prompt",
          text: "User work",
          attachments: [],
        })
        .finally(() => {
          enqueueSettled = true;
        });
      await Promise.resolve();
      expect(enqueueSettled).toBe(false);
      releaseSubmit();
      expect(await mail).toEqual({ outcome: "accepted" });
      await user;
      expect((await context.queue())?.messages).toEqual([
        expect.objectContaining({ id: "user-prompt" }),
      ]);
    } finally {
      await context.dispose();
    }
  });

  test("types a queued prompt into the pane and acknowledges the claim", async () => {
    const context = await harness();
    try {
      await enqueue(context.storage, [
        { id: "m-1", text: "First queued prompt", attachments: [] },
        { id: "m-2", text: "Second queued prompt", attachments: [] },
      ]);

      await context.drainer.drainAll();

      expect(context.submits()).toHaveLength(1);
      expect(context.submits()[0]?.args).toMatchObject({
        environmentId: ENVIRONMENT_ID,
        tabId: TAB_ID,
        text: "First queued prompt",
      });
      const queue = await context.queue();
      expect(queue?.messages.map((entry) => (entry as { id: string }).id)).toEqual(["m-2"]);
      expect(queue?.inFlight).toBeUndefined();

      // The next pass takes the next head, in order.
      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(2);
      expect(context.submits()[1]?.args).toMatchObject({ text: "Second queued prompt" });
      expect((await context.queue())?.messages).toEqual([]);
    } finally {
      await context.dispose();
    }
  });

  test("reports how many tmux queues still hold work, for the drain cadence", async () => {
    const context = await harness();
    try {
      // Nothing queued: the backend slows the drain to its safety pass.
      await expect(context.drainer.drainAll()).resolves.toBe(0);
      await enqueue(context.storage, [
        { id: "m-1", text: "First queued prompt", attachments: [] },
        { id: "m-2", text: "Second queued prompt", attachments: [] },
      ]);
      // Counted before the pass drains it, so the next pass comes soon.
      await expect(context.drainer.drainAll()).resolves.toBe(1);
      await expect(context.drainer.drainAll()).resolves.toBe(1);
      await expect(context.drainer.drainAll()).resolves.toBe(0);
      expect(context.submits()).toHaveLength(2);
    } finally {
      await context.dispose();
    }
  });

  test("reconstructs a missing tmux manager session after restart with no renderer", async () => {
    const context = await harness();
    try {
      // What a quit leaves behind: prompts queued, nothing mounted.
      await enqueue(context.storage, [
        { id: "m-1", text: "One", attachments: [] },
        { id: "m-2", text: "Two", attachments: [] },
        { id: "m-3", text: "Three", attachments: [] },
      ]);
      context.tmux = null;

      for (let pass = 0; pass < 3; pass += 1) await context.drainer.drainAll();

      expect(context.calls.some((call) => call.command === "claude_tmux_start")).toBe(true);
      expect(context.submits().map((call) => call.args.text)).toEqual(["One", "Two", "Three"]);
      expect((await context.queue())?.messages).toEqual([]);
    } finally {
      await context.dispose();
    }
  });

  test("appends staged attachments as workspace paths", async () => {
    const context = await harness();
    try {
      await enqueue(context.storage, [
        {
          id: "m-1",
          text: "Look at this",
          attachments: [{ name: "shot.png", path: "/tmp/my shots/shot.png" }],
        },
      ]);

      await context.drainer.drainAll();

      const text = context.submits()[0]?.args.text as string;
      expect(text).toContain("Look at this");
      // A host path is typed into a shell-like input, so it arrives escaped.
      expect(text).toContain("/tmp/my\\ shots/shot.png");
    } finally {
      await context.dispose();
    }
  });

  test("waits while the turn in flight is busy, without consuming an attempt", async () => {
    const context = await harness();
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      context.tmux = { running: true, busy: true };

      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(0);
      expect((await context.queue())?.messages).toHaveLength(1);

      context.tmux = { running: true, busy: false };
      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test.each([
    { text: "half-written thought", annotations: [] },
    { text: "", annotations: [{ id: "reference-1", text: "selected text", comment: "" }] },
  ])("only a focused draft holds a queued tmux prompt (%p)", async (content) => {
    const context = await harness();
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      const saved = await context.storage.saveComposeDraft(
        DRAFT_KEY,
        "environment",
        ENVIRONMENT_ID,
        {
          ...content,
          mentions: [],
          attachments: [],
        },
      );
      context.storage.mailDraftFocus.report("editor", 1, DRAFT_KEY);
      await context.drainer.drainAll();
      expect(context.calls).toEqual([]);
      expect((await context.queue())?.messages).toHaveLength(1);

      context.storage.mailDraftFocus.report("editor", 2, null);
      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(1);
      expect(context.submits()[0]?.args.text).toBe("Queued");
      expect(await context.storage.getComposeDraft(DRAFT_KEY)).toEqual(saved);
    } finally {
      await context.dispose();
    }
  });

  test("focus before the first save holds after the probe and at the tmux submission boundary", async () => {
    const context = await harness();
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      context.onStatus = async () => context.storage.mailDraftFocus.report("editor", 1, DRAFT_KEY);
      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(0);
      expect((await context.queue())?.messages).toHaveLength(1);

      context.onStatus = undefined;
      context.storage.mailDraftFocus.report("editor", 2, null);
      const mark = context.storage.markPromptQueueDispatchSubmitting.bind(context.storage);
      context.storage.markPromptQueueDispatchSubmitting = async (...args) => {
        context.storage.mailDraftFocus.report("editor", 3, DRAFT_KEY);
        return mark(...args);
      };
      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(0);
      // Unfenced and untyped, so it waits at the head under its own identity.
      const held = await context.queue();
      expect(held?.inFlight).toBeUndefined();
      expect(held?.messages).toMatchObject([{ id: "m-1" }]);

      context.storage.markPromptQueueDispatchSubmitting = mark;
      context.storage.mailDraftFocus.report("editor", 4, null);
      await context.drainer.drainAll();
      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(1);
      expect((await context.queue())?.inFlight).toBeUndefined();
    } finally {
      await context.dispose();
    }
  });

  test("focus that returns while tmux waits for its locks types nothing and keeps the prompt", async () => {
    // The handler and the drainer key focus the same way the editor reports it.
    expect(claudeTmuxDraftKey(ENVIRONMENT_ID, TAB_ID)).toBe(DRAFT_KEY);
    const context = await harness();
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      // The tmux handler refuses under its environment and input locks
      // (`claude_tmux_submit_queued`); the drainer has already fenced it.
      context.onSubmit = async () => {
        context.storage.mailDraftFocus.report("editor", 1, DRAFT_KEY);
        throw new TmuxSubmitHeldByDraftError();
      };
      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(1);
      const held = await context.queue();
      expect(held?.inFlight).toBeUndefined();
      expect(held?.dispatchError).toBeUndefined();
      expect(held?.messages).toMatchObject([{ id: "m-1", text: "Queued" }]);

      context.onSubmit = undefined;
      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(1);
      context.storage.mailDraftFocus.report("editor", 2, null);
      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(2);
      const delivered = await context.queue();
      expect(delivered?.messages).toEqual([]);
      expect(delivered?.inFlight).toBeUndefined();
      expect(delivered?.dispatchError).toBeUndefined();

      // Mail refused the same way is a draft hold, not an ambiguous send.
      context.onSubmit = async () => {
        throw new TmuxSubmitHeldByDraftError();
      };
      expect(
        await context.drainer.dispatchMailInject({
          environmentId: ENVIRONMENT_ID,
          tabId: TAB_ID,
          text: "mail",
        }),
      ).toEqual({ outcome: "held", reason: "draft" });
    } finally {
      await context.dispose();
    }
  });

  test("unfocused malformed or unreadable durable drafts cannot block delivery", async () => {
    const malformed = await harness();
    try {
      await enqueue(malformed.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      await malformed.storage.saveComposeDraft(DRAFT_KEY, "environment", ENVIRONMENT_ID, {
        text: 42,
        mentions: [],
        attachments: [],
      });
      await malformed.drainer.drainAll();
      expect(malformed.submits()).toHaveLength(1);
    } finally {
      await malformed.dispose();
    }

    const unreadable = await harness();
    try {
      await enqueue(unreadable.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      unreadable.storage.getComposeDraft = async () => {
        throw new Error("draft store unavailable");
      };
      await unreadable.drainer.drainAll();
      expect(unreadable.submits()).toHaveLength(1);
      expect((await unreadable.queue())?.messages).toEqual([]);
    } finally {
      await unreadable.dispose();
    }
  });

  test("backs off when autonomous tmux reconstruction fails", async () => {
    const context = await harness();
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      context.tmux = null;
      context.fail.start = "tmux unavailable";

      await context.drainer.drainAll();

      expect(context.submits()).toHaveLength(0);
      expect((await context.queue())?.messages).toHaveLength(1);
      expect((await context.queue())?.inFlight).toBeUndefined();
    } finally {
      await context.dispose();
    }
  });

  test("leaves the queue alone until the environment is ready for agents", async () => {
    const context = await harness({ setupScriptsComplete: false });
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);

      await context.drainer.drainAll();

      expect(context.submits()).toHaveLength(0);
      expect(context.calls.some((call) => call.command === "claude_tmux_status")).toBe(false);
      expect((await context.queue())?.messages).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test("treats the authoritative ready phase as ready during legacy flag convergence", async () => {
    const context = await harness({
      setupScriptsComplete: false,
      setupPhase: "ready",
    });
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);

      await context.drainer.drainAll();

      expect(context.submits()).toHaveLength(1);
      expect((await context.queue())?.messages).toHaveLength(0);
    } finally {
      await context.dispose();
    }
  });

  test("drains once the user has overridden a failed setup", async () => {
    // The launch commands accept an overridden environment; the drain agrees
    // even for a record whose phase did not move to ready with the override.
    const context = await harness({
      setupScriptsComplete: false,
      setupPhase: "failed",
      setupOverride: true,
    });
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);

      await context.drainer.drainAll();

      expect(context.submits()).toHaveLength(1);
      expect((await context.queue())?.messages).toHaveLength(0);
    } finally {
      await context.dispose();
    }
  });

  test("parks an ambiguous failed submit instead of automatically typing it twice", async () => {
    const context = await harness({ maxDispatchAttempts: 10 });
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      context.fail.submit = "tmux send-keys failed";

      await context.drainer.drainAll();

      const afterFailure = await context.queue();
      expect(afterFailure?.inFlight).toBeUndefined();
      expect(afterFailure?.dispatchError?.message).toContain("may have partially completed");
      expect(afterFailure?.messages).toHaveLength(1);

      context.fail.submit = undefined;
      await context.drainer.drainAll();

      expect(context.submits()).toHaveLength(1);
      expect((await context.queue())?.messages).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test("leaves an ambiguous submit latched until an explicit retry", async () => {
    const context = await harness({ maxDispatchAttempts: 2 });
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      context.fail.submit = "tmux send-keys failed";

      await context.drainer.drainAll();

      const queue = await context.queue();
      expect(queue?.dispatchError?.message).toContain("Error");
      // A latched queue is the user's to clear; the sweep must not spin on it.
      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test("only retries acknowledgement after a confirmed submit", async () => {
    const context = await harness();
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      const acknowledge = context.storage.acknowledgePromptQueueDispatch.bind(context.storage);
      let failures = 1;
      context.storage.acknowledgePromptQueueDispatch = async (...args) => {
        if (failures-- > 0) throw new Error("disk temporarily unavailable");
        return acknowledge(...args);
      };

      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(1);
      expect((await context.queue())?.inFlight?.submittedAt).toBeString();

      await context.drainer.drainAll();
      expect(context.submits()).toHaveLength(1);
      expect((await context.queue())?.inFlight).toBeUndefined();
    } finally {
      await context.dispose();
    }
  });

  test("parks a submission interrupted after its pre-submit marker", async () => {
    const context = await harness();
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      const reservation = await context.storage.reservePromptQueueHeadForDispatch(QUEUE_KEY);
      expect(reservation).not.toBeNull();
      await context.storage.markPromptQueueDispatchSubmitting(QUEUE_KEY, reservation!.requestId);

      await context.drainer.drainAll();

      expect(context.submits()).toHaveLength(0);
      const queue = await context.queue();
      expect(queue?.dispatchError?.message).toContain("may already have reached Claude");
      expect(queue?.messages).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test("rejects a queue whose owner differs from its encoded target", async () => {
    const context = await harness();
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Wrong target", attachments: [] }]);
      const getPromptQueue = context.storage.getPromptQueue.bind(context.storage);
      context.storage.getPromptQueue = async (queueKey) => {
        const queue = await getPromptQueue(queueKey);
        return queue ? { ...queue, environmentId: "env-2" } : null;
      };

      await context.drainer.drainAll();

      expect(context.calls).toEqual([]);
      expect((await getPromptQueue(QUEUE_KEY))?.messages).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test("does not submit after deletion begins during the status check", async () => {
    const context = await harness();
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      context.onStatus = async () => {
        await context.storage.updateEnvironment(ENVIRONMENT_ID, {
          deletionRequestedAt: new Date().toISOString(),
        });
      };

      await context.drainer.drainAll();

      expect(context.submits()).toHaveLength(0);
      expect((await context.queue())?.dispatchError?.message).toContain("target changed");
    } finally {
      await context.dispose();
    }
  });

  test("does not submit when the durable pre-submit fence loses its reservation", async () => {
    const context = await harness();
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Queued", attachments: [] }]);
      context.storage.markPromptQueueDispatchSubmitting = async () => null;

      await context.drainer.drainAll();

      expect(context.submits()).toHaveLength(0);
      expect((await context.queue())?.inFlight?.submittingAt).toBeUndefined();
    } finally {
      await context.dispose();
    }
  });

  test("renames an environment that still carries a generated name", async () => {
    const context = await harness({ environmentName: "20260804-093809" });
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Add CSV export", attachments: [] }]);

      await context.drainer.drainAll();

      const rename = context.calls.find(
        (call) => call.command === "prepare_environment_first_prompt",
      );
      expect(rename?.args).toMatchObject({
        environmentId: ENVIRONMENT_ID,
        prompt: "Add CSV export",
      });
    } finally {
      await context.dispose();
    }
  });

  test("a first prompt withdrawn for a focused draft does not name the environment", async () => {
    const context = await harness({ environmentName: "20260804-093809" });
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Never sent", attachments: [] }]);
      context.onSubmit = async () => {
        context.storage.mailDraftFocus.report("editor", 1, DRAFT_KEY);
        throw new TmuxSubmitHeldByDraftError();
      };
      await context.drainer.drainAll();
      expect(
        context.calls.some((call) => call.command === "prepare_environment_first_prompt"),
      ).toBe(false);

      // Cancelled, then a different first prompt goes out and names it.
      await context.storage.removePromptQueueMessage(QUEUE_KEY, ENVIRONMENT_ID, "m-1");
      context.onSubmit = undefined;
      context.storage.mailDraftFocus.report("editor", 2, null);
      await enqueue(context.storage, [{ id: "m-2", text: "Add CSV export", attachments: [] }]);
      await context.drainer.drainAll();
      expect(
        context.calls
          .filter((call) => call.command === "prepare_environment_first_prompt")
          .map((call) => call.args),
      ).toEqual([{ environmentId: ENVIRONMENT_ID, prompt: "Add CSV export" }]);
    } finally {
      await context.dispose();
    }
  });

  test("leaves an already-named environment alone", async () => {
    const context = await harness({ environmentName: "csv-export" });
    try {
      await enqueue(context.storage, [{ id: "m-1", text: "Add CSV export", attachments: [] }]);

      await context.drainer.drainAll();

      expect(
        context.calls.some((call) => call.command === "prepare_environment_first_prompt"),
      ).toBe(false);
      expect(context.submits()).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test("ignores queues belonging to agents with their own drainer", async () => {
    const context = await harness();
    try {
      await context.storage.savePromptQueue(`codex\0env-${ENVIRONMENT_ID}:tab-1`, ENVIRONMENT_ID, [
        { id: "m-1", text: "Codex work", attachments: [] },
      ]);

      await context.drainer.drainAll();

      expect(context.calls).toEqual([]);
    } finally {
      await context.dispose();
    }
  });
});
