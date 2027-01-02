import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCommand } from "./shell.js";
import { readCheckLogs, type RecordedLog } from "./validation-check-logs.js";

const LOG = ".orkestrator/review-artifacts/run-1/validation-01.stdout.txt";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

describe("what a failed check printed", () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  function workspace(text: string) {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "check-logs-")));
    folders.push(root);
    const file = path.join(root, LOG);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return { root, file, log: { path: LOG, sha256: digest(text) } };
  }
  const read = (root: string, logs: RecordedLog[], keep = 1_000) =>
    readCheckLogs(root, logs, keep, async (script, payload, limits) => {
      const { stdout } = await runCommand(process.execPath, ["-e", script, payload], {
        cwd: "/",
        ...limits,
      });
      return stdout;
    });

  test("is the end of the recorded bytes, which are checked as a whole", async () => {
    const { root, log } = workspace("first\nlast\n");
    expect(await read(root, [log])).toEqual(["first\nlast\n"]);
    expect(await read(root, [log], 5)).toEqual(["last\n"]);
    expect(await read(root, [])).toEqual([]);
  });

  test("is not read once the file is another one than was recorded", async () => {
    const { root, file, log } = workspace("error: bad\n");
    writeFileSync(file, "a secret of this machine\n");
    await expect(read(root, [log])).rejects.toThrow("not what was recorded");
    // The same bytes behind a link, and a link that leads somewhere else.
    for (const text of ["error: bad\n", "a secret of this machine\n"]) {
      const elsewhere = path.join(root, "elsewhere.txt");
      writeFileSync(elsewhere, text);
      rmSync(file);
      symlinkSync(elsewhere, file);
      await expect(read(root, [log])).rejects.toThrow("not what was recorded");
    }
  });

  test("is only ever a log of a run, and one with a digest", async () => {
    const { root, log } = workspace("error: bad\n");
    writeFileSync(path.join(root, "notes.txt"), "mine");
    await expect(read(root, [{ path: "notes.txt", sha256: digest("mine") }])).rejects.toThrow(
      "not what was recorded",
    );
    await expect(read(root, [{ ...log, sha256: undefined }])).rejects.toThrow("no recorded digest");
  });
});
