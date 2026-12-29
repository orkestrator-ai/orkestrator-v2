import { describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
import { TmuxBackend } from "./backend.js";
import { TmuxProjectNotes } from "./project-notes.js";
import {
  paneHasSelectionPrompt,
  TmuxSession,
  type TmuxSessionTimingOptions,
} from "./session-manager.js";

const selection = "Choose a theme\n❯ 1. Dark\n  2. Light\nEnter to confirm · Esc to cancel";
/** Storage of a project without notes: the prompt goes as it is. */
const noNotes = {
  getEnvironment: async () => null,
  kanban: { getProjectNotes: async (projectId: string) => ({ projectId, content: "" }) },
} as unknown as Parameters<TmuxSession["submitWithProjectNotes"]>[0];
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function session(timing: TmuxSessionTimingOptions = {}) {
  const instance = new TmuxSession(
    "env",
    "tab",
    TmuxBackend.local("/tmp"),
    "/tmp",
    undefined,
    undefined,
    timing,
  );
  const capture = spyOn(instance, "capturePane").mockResolvedValue("❯ ready");
  const alive = spyOn(instance, "tmuxAlive").mockResolvedValue(true);
  // Private, so named through a view of it; `mockRestore` brings the real one back.
  const submit = spyOn(
    instance as unknown as { submitUnlocked: (text: string) => Promise<void> },
    "submitUnlocked",
  ).mockResolvedValue(undefined);
  return { instance, capture, alive, submit };
}

describe("initial Claude prompt readiness", () => {
  test("retries a failed capture and waits for selection to clear on the session clock", async () => {
    let now = 0;
    let pause: { ms: number; resume: () => void } | undefined;
    const sleep = mock(
      (ms: number) =>
        new Promise<void>((resolve) => {
          pause = { ms, resume: resolve };
        }),
    );
    const { instance, capture, submit } = session({ now: () => now, sleep });
    capture
      .mockRejectedValueOnce(new Error("transient capture failure"))
      .mockResolvedValueOnce(selection)
      .mockResolvedValueOnce("❯ ready");
    const sending = instance["sendInitialPromptWhenReady"]("hello", true, noNotes);
    const advance = async (ms: number) => {
      expect(pause?.ms).toBe(ms);
      now += ms;
      const resume = pause!.resume;
      pause = undefined;
      resume();
      await settle();
    };
    expect(capture).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await advance(800);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    await settle();
    expect(capture).toHaveBeenCalledTimes(1);
    await advance(500);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(submit).not.toHaveBeenCalled();
    await advance(500);
    await sending;
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls.map(([text]) => text)).toEqual(["hello"]);
    expect(instance.status(true).busy).toBe(true);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([800, 500, 500]);
  });

  test.each(["selection", "capture failure"])(
    "times out %s through the injected deadline",
    async (kind) => {
      let now = 0;
      const { instance, capture, submit } = session({
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      });
      if (kind === "selection") capture.mockResolvedValue(selection);
      else capture.mockRejectedValue(new Error("capture unavailable"));
      await expect(instance["sendInitialPromptWhenReady"]("hello", false, noNotes)).rejects.toThrow(
        "timed out waiting for Claude",
      );
      expect(now).toBe(10 * 60 * 1000);
      expect(submit).not.toHaveBeenCalled();
    },
  );

  test.each(["dead tmux", "dead after capture", "capture failure then dead", "Claude exited"])(
    "aborts for %s",
    async (kind) => {
      const { instance, capture, alive, submit } = session({ sleep: async () => {} });
      if (kind === "dead tmux") alive.mockResolvedValue(false);
      if (kind === "dead after capture" || kind === "capture failure then dead") {
        alive.mockResolvedValueOnce(true).mockResolvedValue(false);
      }
      if (kind === "capture failure then dead")
        capture.mockRejectedValueOnce(new Error("capture failed"));
      if (kind === "Claude exited") capture.mockResolvedValue("[claude exited]");
      await expect(instance["sendInitialPromptWhenReady"]("hello", false, noNotes)).rejects.toThrow(
        kind === "Claude exited"
          ? "Claude exited before the initial prompt"
          : "tmux session stopped before Claude was ready",
      );
      expect(submit).not.toHaveBeenCalled();
    },
  );
});

test.each([
  [selection, true],
  [`\u001b[32m${selection}\u001b[0m`, true],
  ["1. Dark\nenter to select · esc to cancel", true],
  ["Enter to confirm · Esc to cancel", false],
  ["1. Ordinary transcript line", false],
  ["❯ ready", false],
])("selection prompt fingerprint: %s", (snapshot, expected) => {
  expect(paneHasSelectionPrompt(snapshot)).toBe(expected);
});

describe("reviewed tmux input", () => {
  function reviewed() {
    const { instance, capture } = session();
    capture.mockResolvedValue("bypass permissions on");
    const page = spyOn(instance, "transcriptPage").mockResolvedValue({
      lines: [{ type: "assistant", uuid: "review" }],
      earlierCursor: null,
    });
    const hooks = spyOn(instance, "pendingHooks").mockResolvedValue([]);
    const send = mock(async (_text: string) => {});
    instance["submitUnlocked"] = send;
    const notes = { content: "", revision: 0 };
    const context = {
      storage: {
        getEnvironment: async () => ({ projectId: "project-1" }),
        kanban: { getProjectNotes: async () => notes },
      },
      runtime: { tmux: { sessions: { get: () => instance } } },
    } as unknown as Parameters<TmuxSession["submitReviewed"]>[0];
    const record = mock(async () => {});
    return {
      instance,
      send,
      record,
      hooks,
      capture,
      page,
      notes,
      submit: (beforeSend: () => Promise<void> = record) =>
        instance.submitReviewed(context, "review", "address all", beforeSend),
    };
  }
  test("a pending question, a selection screen and a changed transcript all prevent submission", async () => {
    const { send, record, hooks, capture, page, submit } = reviewed();
    hooks.mockResolvedValueOnce([{} as Awaited<ReturnType<TmuxSession["pendingHooks"]>>[number]]);
    await expect(submit()).rejects.toThrow("review changed");
    capture.mockResolvedValueOnce(selection);
    await expect(submit()).rejects.toThrow("Finish");
    page
      .mockResolvedValueOnce({
        lines: [{ type: "assistant", uuid: "review" }],
        earlierCursor: null,
      })
      .mockResolvedValueOnce({ lines: [{ type: "user", uuid: "later" }], earlierCursor: null });
    await expect(submit()).rejects.toThrow("review changed");
    expect(send).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });
  test("serializes concurrent submissions, recording intent before input", async () => {
    const { send, record, submit } = reviewed();
    const results = await Promise.allSettled([submit(), submit()]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(record).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("address all");
    expect(record.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]!);
  });
  test("carries changed project notes once, like any other prompt", async () => {
    const { instance, notes, send, submit } = reviewed();
    const hookDirectory = await mkdtemp(path.join(tmpdir(), "ork-reviewed-notes-"));
    try {
      const own = new TmuxProjectNotes(TmuxBackend.local(hookDirectory), hookDirectory, "env");
      Object.assign(instance, { projectNotes: own });
      Object.assign(notes, { content: "Run the linter.", revision: 2 });
      await submit();
      instance["busy"] = false;
      await submit();
      const [first, second] = send.mock.calls.map(([text]) => text);
      expect(first).toStartWith("address all\n\n");
      expect(first).toContain("Project notes (revision 2)");
      expect(stripSystemInstructions(first!)).toBe("address all");
      expect(second).toBe("address all");
    } finally {
      await rm(hookDirectory, { recursive: true, force: true });
    }
  });
  test("slash-command and tool-result lines after the reviewed reply do not change the review", async () => {
    const { page, send, submit } = reviewed();
    page.mockResolvedValue({
      lines: [
        { type: "assistant", uuid: "review" },
        {
          type: "user",
          uuid: "model-command",
          message: {
            role: "user",
            content:
              "<command-name>/model</command-name><command-args>opus</command-args>" +
              "<local-command-stdout>Set model to opus</local-command-stdout>",
          },
        },
        {
          type: "user",
          uuid: "tool-result",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t" }] },
        },
        { type: "system", uuid: "system-line" },
      ],
      earlierCursor: null,
    });
    await submit();
    expect(send).toHaveBeenCalledWith("address all");
  });

  test("a real user prompt after the reviewed reply still changes the review", async () => {
    const { page, send, submit } = reviewed();
    page.mockResolvedValue({
      lines: [
        { type: "assistant", uuid: "review" },
        {
          type: "user",
          uuid: "typed",
          message: { role: "user", content: [{ type: "text", text: "do something else" }] },
        },
      ],
      earlierCursor: null,
    });
    await expect(submit()).rejects.toThrow("review changed");
    expect(send).not.toHaveBeenCalled();
  });

  test("a replacement during the ledger write never receives the reviewed input", async () => {
    const { instance, send, submit } = reviewed();
    const result = submit(async () => {
      // The replace path retires the old object before installing a new one.
      instance.retire();
    });
    await expect(result).rejects.toThrow("review changed");
    expect(send).not.toHaveBeenCalled();
  });

  test("stop waits for in-flight reviewed input and that input refuses to send", async () => {
    const { instance, send, submit } = reviewed();
    const exec = spyOn(instance.backend, "exec").mockResolvedValue({
      status: 0,
      stdout: "",
      stderr: "",
    });
    spyOn(instance.backend, "removeDir").mockResolvedValue(undefined);
    const order: string[] = [];
    let stopping: Promise<boolean> | undefined;
    const sending = submit(async () => {
      stopping = instance.stop().then((stopped) => {
        order.push("stopped");
        return stopped;
      });
      // Let stop() kill the session and start waiting for this input.
      await settle();
    }).catch((error: unknown) => {
      order.push("refused");
      throw error;
    });
    await expect(sending).rejects.toThrow("review changed");
    expect(await stopping).toBe(true);
    expect(order).toEqual(["refused", "stopped"]);
    expect(send).not.toHaveBeenCalled();
    exec.mockClear();
    await expect(instance.sendText("late")).rejects.toThrow("stopped or replaced");
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("opening prompt fencing", () => {
  test("a session retired while Claude starts never types its opening prompt", async () => {
    let pause: (() => void) | undefined;
    const { instance, submit } = session({
      sleep: () =>
        new Promise<void>((resolve) => {
          pause = resolve;
        }),
    });
    submit.mockRestore();
    const exec = spyOn(instance.backend, "exec").mockResolvedValue({
      status: 0,
      stdout: "",
      stderr: "",
    });
    const sending = instance["sendInitialPromptWhenReady"]("hello", true, noNotes);
    await settle();
    instance.retire();
    pause!();
    await expect(sending).rejects.toThrow("stopped or replaced");
    expect(exec).not.toHaveBeenCalled();
  });
});
