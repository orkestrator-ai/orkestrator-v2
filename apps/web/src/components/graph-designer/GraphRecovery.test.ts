import { describe, expect, test } from "bun:test";
import { DRAFT_BACKUP_RETRIES, DraftWriter } from "./GraphRecovery";

type Row = { revision: number; text: string | null };
const FAST = { retryMs: 1, debounceMs: 1 };

/**
 * A fake recovery store: every write waits until the test settles it, so a
 * failure can land after newer work was queued.
 */
function store(initial: Row = { revision: 0, text: null }) {
  const row = { ...initial };
  const writes: Array<{
    text: string | null;
    expected: number;
    succeed: () => void;
    fail: (error?: Error) => void;
  }> = [];
  const client = {
    readEditorRecord: async () => ({ ...row }),
    writeEditorRecord: (_target: unknown, text: string | null, expected: number) =>
      new Promise<{ revision: number }>((resolve, reject) =>
        writes.push({
          text,
          expected,
          succeed: () => {
            if (row.revision !== expected) {
              reject(Object.assign(new Error("conflict"), { code: "revision-conflict" }));
              return;
            }
            row.revision = expected + 1;
            row.text = text;
            resolve({ revision: row.revision });
          },
          fail: (error = new Error("offline")) => reject(error),
        }),
      ),
  };
  return { row, writes, client };
}

async function until(check: () => boolean, ms = 2_000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await Bun.sleep(1);
  }
}

describe("DraftWriter", () => {
  test("a failed write keeps newer queued work and retries it", async () => {
    const { row, writes, client } = store();
    const statuses: string[] = [];
    const writer = new DraftWriter(client, "env", 0, (s) => statuses.push(s.state), FAST);
    writer.queue("A");
    await until(() => writes.length === 1);
    writer.queue("B");
    // B's timer fires while A is still on the wire.
    await Bun.sleep(10);
    writes[0]!.fail();
    await until(() => writes.length === 2);
    expect(writes[1]).toMatchObject({ text: "B", expected: 0 });
    writes[1]!.succeed();
    await until(() => row.text === "B");
    expect(statuses).toContain("error");
    expect(statuses.at(-1)).toBe("saved");
  });

  test("a pending clear survives the failure of the write before it", async () => {
    const { row, writes, client } = store();
    const writer = new DraftWriter(client, "env", 0, () => {}, FAST);
    writer.queue("A");
    await until(() => writes.length === 1);
    writer.queue(null);
    await Bun.sleep(5);
    writes[0]!.fail();
    await until(() => writes.length === 2);
    expect(writes[1]!.text).toBeNull();
    writes[1]!.succeed();
    await until(() => row.revision === 1);
    expect(row.text).toBeNull();
  });

  test("closing the tab while a write fails still delivers the pending draft", async () => {
    const { row, writes, client } = store();
    const writer = new DraftWriter(client, "env", 0, () => {}, FAST);
    writer.queue("A");
    await until(() => writes.length === 1);
    writer.queue("B");
    writer.dispose();
    writes[0]!.fail();
    await until(() => writes.length === 2);
    writes[1]!.succeed();
    await until(() => row.text === "B");
  });

  test("stops after bounded retries and offers an explicit retry", async () => {
    const { row, writes, client } = store();
    const statuses: Array<{ state: string; retry?: boolean }> = [];
    const writer = new DraftWriter(client, "env", 0, (s) => statuses.push(s), FAST);
    writer.queue("A");
    for (let attempt = 0; attempt <= DRAFT_BACKUP_RETRIES; attempt += 1) {
      await until(() => writes.length === attempt + 1);
      writes[attempt]!.fail();
    }
    // The last failure schedules nothing: it waits for the user's Retry.
    await until(() => statuses.at(-1)?.state === "error" && statuses.at(-1)?.retry === true);
    expect(writes).toHaveLength(DRAFT_BACKUP_RETRIES + 1);
    writer.retry();
    await until(() => writes.length === DRAFT_BACKUP_RETRIES + 2);
    writes.at(-1)!.succeed();
    await until(() => row.text === "A");
  });

  test("an ambiguous write that did land is adopted, not repeated", async () => {
    const { row, writes, client } = store();
    const writer = new DraftWriter(client, "env", 0, () => {}, FAST);
    writer.queue("A");
    await until(() => writes.length === 1);
    writer.queue("B");
    // A reached storage, but its answer was lost.
    row.revision = 1;
    row.text = "A";
    writes[0]!.fail(Object.assign(new Error("lost"), { code: "revision-conflict" }));
    await until(() => writes.length === 2);
    expect(writes[1]).toMatchObject({ text: "B", expected: 1 });
    writes[1]!.succeed();
    await until(() => row.text === "B");
  });

  test("another window's newer backup is never overwritten", async () => {
    const { row, writes, client } = store();
    const statuses: Array<{ state: string; error?: string }> = [];
    const writer = new DraftWriter(client, "env", 0, (s) => statuses.push(s), FAST);
    writer.queue("mine");
    await until(() => writes.length === 1);
    row.revision = 3;
    row.text = "theirs";
    writes[0]!.succeed();
    await until(() => statuses.at(-1)?.state === "error");
    expect(statuses.at(-1)?.error).toContain("Another window");
    // A conflicted writer takes no more work: nothing is even scheduled.
    writer.queue("mine again");
    expect(writes).toHaveLength(1);
    expect(row.text).toBe("theirs");
  });
});
