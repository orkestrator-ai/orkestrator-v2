import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_SLOW_SNAPSHOT_MS,
  runGit,
  WorkspaceChangeProbe,
} from "@orkestrator/protocol/node/workspace-change-probe";
import { installControlledTimeout } from "../../../tests/helpers/controlled-timeout.js";
import {
  codexHome,
  deferredSignal,
  harness,
  threadPayload,
  waitUntil,
  useRuntimeHarness,
} from "./app-server-runtime-test-harness.js";

useRuntimeHarness();

test("suppresses a command observed during a slow prime and uses its after snapshot for the next command", async () => {
  const cwd = join(codexHome, "workspace");
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  const file = join(cwd, "tracked.txt");
  writeFileSync(file, "original\n");
  execFileSync("git", ["add", "--", "tracked.txt"], { cwd });

  const entered = deferredSignal();
  const release = deferredSignal();
  let firstTree = true;
  const probe = new WorkspaceChangeProbe({
    tempDir: codexHome,
    now: () => 0,
    git: async (args, options) => {
      const result = await runGit(args, options);
      // Hold the prime after it captures the old tree so it cannot absorb
      // the first command's edit before the command window opens.
      if (args[0] === "write-tree" && firstTree) {
        firstTree = false;
        entered.resolve();
        await release.promise;
      }
      return result;
    },
  });
  const h = await harness(
    { "thread/start": () => ({ thread: threadPayload("thread-1", { cwd }) }) },
    { commandChangeProbe: probe },
  );
  const { sessionId } = h.runtime.createSession({ mode: "build" });
  const timer = installControlledTimeout(DEFAULT_SLOW_SNAPSHOT_MS);

  function notifyCommand(id: string, phase: "started" | "completed"): void {
    h.child().notify(`item/${phase}`, {
      threadId: "thread-1",
      turnId: "turn-1",
      item: {
        id,
        type: "commandExecution",
        command: "append a line",
        cwd,
        status: phase === "started" ? "inProgress" : "completed",
        ...(phase === "completed" ? { exitCode: 0 } : {}),
      },
    });
  }

  async function part(id: string) {
    const messages = await h.runtime.getMessages(sessionId);
    return messages?.flatMap((message) => message.parts).find((part) => part.toolUseId === id);
  }

  try {
    const pending = h.runtime.prompt(sessionId, {
      prompt: "run",
      requestId: "req",
      attachments: [],
    });
    await entered.promise;
    expect(timer.advance()).toBe(1);
    expect(await pending).toMatchObject({ ok: true });

    notifyCommand("c1", "started");
    writeFileSync(file, "original\nfirst command\n");
    notifyCommand("c1", "completed");
    await waitUntil(
      async () => (await part("c1"))?.toolState === "success",
      "c1 was not published",
      5_000,
    );
    release.resolve();
    await h.drain();
    expect((await part("c1"))?.commandChanges).toBeUndefined();

    writeFileSync(file, "original\nfirst command\nsecond command\n");
    notifyCommand("c2", "started");
    notifyCommand("c2", "completed");
    await h.drain();
    expect((await part("c2"))?.commandChanges).toEqual({
      additions: 1,
      deletions: 0,
      files: [{ path: "tracked.txt", status: "M", additions: 1, deletions: 0 }],
    });
  } finally {
    release.resolve();
    timer.restore();
    await h.drain();
    await probe.close();
  }
});
