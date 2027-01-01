import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

let directory: string;

/**
 * A main process like the app's: it logs to both streams now and then, and logs
 * an uncaught exception to them. Half a second after its reader is gone it
 * records how many exceptions it has had.
 */
const program = `
import { writeFileSync } from "node:fs";
import { installStandardStreamGuard } from "./standard-streams.js";
const [result, guarded] = process.argv.slice(2);
if (guarded === "guarded") installStandardStreamGuard();
let uncaught = 0;
process.on("uncaughtException", (error) => {
  uncaught += 1;
  console.error("uncaught", error.message);
});
process.on("message", () => {
  setInterval(() => {
    console.log("a line");
    console.error("a line");
  }, 20);
  setTimeout(() => {
    writeFileSync(result, String(uncaught));
    process.exit(0);
  }, 500);
});
process.send("ready");
`;

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "standard-streams-"));
  const built = await Bun.build({
    entrypoints: [path.resolve(import.meta.dir, "../electron/standard-streams.ts")],
    outdir: directory,
    target: "node",
  });
  expect(built.success).toBe(true);
  await writeFile(path.join(directory, "package.json"), '{"type":"module"}');
  await writeFile(path.join(directory, "program.js"), program);
});

afterAll(() => rm(directory, { recursive: true, force: true }));

/** Runs the program in Node, as Electron's main process does, and closes what it writes to. */
async function exceptionsWithoutReader(mode: "guarded" | "unguarded"): Promise<number> {
  const result = path.join(directory, mode);
  const child = spawn("node", [path.join(directory, "program.js"), result, mode], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  child.once("message", () => {
    child.stdout!.destroy();
    child.stderr!.destroy();
    child.send("go");
  });
  expect(await closed).toBe(0);
  return Number(await readFile(result, "utf8"));
}

test("output nobody reads any more raises no uncaught exception", async () => {
  // Without the guard every exception is logged to the dead stream and raises
  // the next one, which is what kept a leftover app's processor core busy.
  const [guarded, unguarded] = await Promise.all([
    exceptionsWithoutReader("guarded"),
    exceptionsWithoutReader("unguarded"),
  ]);
  expect(guarded).toBe(0);
  expect(unguarded).toBeGreaterThan(100);
});
