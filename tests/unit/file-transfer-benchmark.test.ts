/**
 * The waits of `scripts/benchmark-file-transfers.ts`: a helper process that
 * dies, a download that cannot start and a transfer that never ends are
 * reported, never waited for without a limit. The benchmark itself is run by
 * hand (docs/architecture/file-transfers.md, "Measurements").
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  carriedPart,
  ended,
  Helper,
  plainDownload,
  type TransferState,
} from "../../scripts/two-node/benchmark-parts";

setDefaultTimeout(30_000);

const helpers: Helper[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const helper of helpers.splice(0)) await helper.stop();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function link(): Promise<Helper> {
  // Nothing connects through it, so the port behind it does not matter.
  const helper = await Helper.start("link", "9");
  helpers.push(helper);
  return helper;
}

function folder(): string {
  const made = mkdtempSync(path.join(tmpdir(), "ork-transfer-benchmark-"));
  folders.push(made);
  return made;
}

describe("a helper process of the transfer benchmark", () => {
  test("answers every order in turn", async () => {
    const helper = await link();
    expect(helper.port).toBeGreaterThan(0);
    expect(
      await Promise.all([helper.order("speed 100 1"), helper.order("cut"), helper.order("bytes")]),
    ).toEqual([0, 0, 0]);
  });

  test("that dies fails the orders it had and every later one, by name", async () => {
    const helper = await link();
    helper.child.kill("SIGSTOP");
    const pending = [helper.order("bytes"), helper.order("bytes")];
    helper.child.kill("SIGKILL");
    for (const { status, reason } of (await Promise.allSettled(
      pending,
    )) as PromiseRejectedResult[]) {
      expect(status).toBe("rejected");
      expect(String(reason)).toContain('"link 9"');
    }
    await expect(helper.order("bytes")).rejects.toThrow('"link 9"');
  });

  test("that ends before it is ready fails the start", async () => {
    await expect(Helper.start("neither")).rejects.toThrow('"neither" ended');
  });
});

describe("the plain download", () => {
  test("without curl says so", async () => {
    const missing = path.join(folder(), "no-curl");
    await expect(
      plainDownload("http://127.0.0.1:9/", path.join(folder(), "out"), missing),
    ).rejects.toThrow("did not start");
  });

  test("that fails passes on what curl said", async () => {
    const curl = path.join(folder(), "curl");
    writeFileSync(curl, "#!/bin/sh\necho 'nobody answered' >&2\nexit 7\n");
    chmodSync(curl, 0o755);
    await expect(
      plainDownload("http://127.0.0.1:9/", path.join(folder(), "out"), curl),
    ).rejects.toThrow(/ended with 7\. nobody answered/u);
  });
});

describe("an interrupted transfer", () => {
  const transfer = (state: () => Promise<TransferState | null>, limitMs = 5_000) => ({
    label: "source killed",
    transferId: "t-17",
    limitMs,
    everyMs: 5,
    state,
  });

  test("that fails before it can be interrupted is an error with its ID", async () => {
    const failed = transfer(async () => ({ status: "failed", message: "No room." }));
    await expect(carriedPart(failed, async () => false)).rejects.toThrow(
      "source killed: transfer t-17 was failed before it could be interrupted. No room.",
    );
  });

  test("is interrupted once enough was carried", async () => {
    let looks = 0;
    await carriedPart(
      transfer(async () => ({ status: "running" })),
      async () => ++looks > 3,
    );
    expect(looks).toBe(4);
  });

  test("that stalls or never recovers is given up at the limit", async () => {
    const running = transfer(async () => ({ status: "running" }), 60);
    await expect(carriedPart(running, async () => false)).rejects.toThrow("transfer t-17 did not");
    await expect(ended(running)).rejects.toThrow("transfer t-17 did not end within 0.06 seconds");
    // Nor is an answer waited for that never comes.
    const silent = transfer(() => new Promise(() => undefined), 60);
    await expect(ended(silent)).rejects.toThrow("transfer t-17 did not end");
  });

  test("answers how it ended", async () => {
    const states: Array<TransferState | null> = [
      null,
      { status: "waiting" },
      { status: "completed" },
    ];
    expect(await ended(transfer(async () => states.shift() ?? null))).toEqual({
      status: "completed",
    });
  });
});
