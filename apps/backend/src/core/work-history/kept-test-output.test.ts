import { afterEach, describe, expect, test } from "bun:test";
import type { KeptTestOutput } from "@orkestrator/protocol/kept-test-results";
import type { ReviewValidationOutput } from "@orkestrator/protocol/review-workflow";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { KeptTestOutputReader, MAX_QUEUED } from "./kept-test-output.js";

const target = (commandId: string) => ({
  key: "build:b1",
  environmentId: "e1",
  runId: "r1",
  commandId,
});

const output = (stdout: string): ReviewValidationOutput => ({
  resultId: "x",
  status: "passed",
  stdout: {
    contentBase64: Buffer.from(stdout).toString("base64"),
    totalBytes: Buffer.byteLength(stdout),
    startOffset: 0,
  },
  stderr: null,
});

const UNREADABLE = { stdout: "", stderr: "", missing: "unreadable" } as const;

const readers: KeptTestOutputReader[] = [];
afterEach(() => {
  for (const reader of readers.splice(0)) reader.stop();
});

function setup(read: (commandId: string) => Promise<ReviewValidationOutput>) {
  const kept = new Map<string, KeptTestOutput>();
  let pending: ReturnType<typeof target>[] = [];
  const store = {
    onFinishedCommands: undefined as ((targets: ReturnType<typeof target>[]) => void) | undefined,
    pendingOfEnvironment: async () => pending,
    addOutput: (at: { commandId: string }, value: KeptTestOutput) =>
      void kept.set(at.commandId, value),
  };
  const reads: string[] = [];
  const reader = new KeptTestOutputReader(store, async (_environment, _run, commandId) => {
    reads.push(commandId);
    return read(commandId);
  });
  readers.push(reader);
  return { kept, reads, reader, store, setPending: (next: typeof pending) => (pending = next) };
}

describe("reading output to keep", () => {
  test("each finished command once, cleaned, and a failed read says so", async () => {
    const logs = captureLogs();
    try {
      const { kept, reads, reader, store } = setup(async (commandId) => {
        if (commandId === "c2") throw new Error("container is stopped");
        return output("API_KEY=madeupmadeup\n27 passed\n");
      });
      store.onFinishedCommands!([target("c1"), target("c2"), target("c1")]);
      await reader.idle();
      expect(reads).toEqual(["c1", "c2"]);
      expect(kept.get("c1")).toEqual({ stdout: "API_KEY=[redacted]\n27 passed", stderr: "" });
      expect(kept.get("c2")).toEqual({ stdout: "", stderr: "", missing: "unreadable" });
      expect(logs.lines.join("\n")).toContain("kept-test-output.read-failed");
    } finally {
      logs.restore();
    }
  });

  test("a deletion waits for what is missing, but not for ever", async () => {
    let release = () => {};
    const { kept, reader, setPending } = setup(
      () => new Promise((resolve) => (release = () => resolve(output("27 passed")))),
    );
    setPending([target("c1")]);
    await reader.captureEnvironment("e1", "p1", 5);
    expect(kept.get("c1")).toEqual(UNREADABLE);
    release();
    await reader.idle();
    // A read that still ends well replaces the mark.
    expect(kept.get("c1")).toEqual({ stdout: "27 passed", stderr: "" });
  });

  test("a deletion marks what a full queue refuses", async () => {
    const { kept, reads, reader, setPending, store } = setup(() => new Promise(() => {}));
    store.onFinishedCommands!(
      Array.from({ length: MAX_QUEUED }, (_, index) => target(`queued-${index}`)),
    );
    setPending([target("refused")]);
    await reader.captureEnvironment("e1", "p1", 5);
    expect(reads).not.toContain("refused");
    expect(kept.get("refused")).toEqual(UNREADABLE);
  });

  test("reads nothing more once stopped, and says that the output is missing", async () => {
    const { kept, reads, reader, setPending, store } = setup(async () => output("27 passed"));
    reader.stop();
    setPending([target("c1")]);
    await reader.captureEnvironment("e1", "p1", 5);
    expect(reads).toEqual([]);
    expect(kept.get("c1")).toEqual(UNREADABLE);
    expect(store.onFinishedCommands).toBeUndefined();
  });
});
