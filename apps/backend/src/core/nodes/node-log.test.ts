import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLogger } from "@orkestrator/protocol/logger";
import { installNodeLog, readNodeLog, redactIdentity, scrubDiagnostic } from "./node-log.js";

const dirs: string[] = [];
let sink: ReturnType<typeof installNodeLog> | undefined;
afterEach(async () => {
  await sink?.stop();
  sink = undefined;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function logDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "node-log-"));
  dirs.push(dir);
  const folder = path.join(dir, "backend", "logs");
  await mkdir(folder, { recursive: true });
  return { dir, file: path.join(folder, "node.log") };
}

const stamp = "2026-12-01T12:00:00.000Z";
const same = (text: string) => text;

test("a restart after a torn write drops the fragment instead of merging it", async () => {
  const { dir, file } = await logDir();
  await writeFile(file, `${stamp} info [backend] kept\n${stamp} info [backend] torn-fragm`);
  sink = installNodeLog(dir, same);
  createLogger("backend").info("starting", { version: "fresh" });
  await sink.flush();
  const text = await readFile(file, "utf8");
  expect(text).not.toContain("torn-fragm");
  const { lines } = await readNodeLog(dir, same);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(/^\S{24} info \[backend\] starting version=fresh$/);
  expect(lines[1]).toBe(`${stamp} info [backend] kept`);
});

test("a fragment with no complete row before it within one entry is dropped whole", async () => {
  const { dir, file } = await logDir();
  await writeFile(file, "x".repeat(9000));
  sink = installNodeLog(dir, same);
  createLogger("backend").info("starting", { version: "fresh" });
  await sink.flush();
  expect((await readNodeLog(dir, same)).lines).toEqual([
    expect.stringMatching(/starting version=fresh$/),
  ]);
});

test("provider keys and refresh tokens never reach the file or a filter", async () => {
  const { dir, file } = await logDir();
  const cursor = "key_" + "a1B2".repeat(8);
  const refresh = "rt_" + "c3D4".repeat(8);
  sink = installNodeLog(dir, same);
  createLogger("backend").info("starting", { version: `${cursor} ${refresh}` });
  await sink.flush();
  const text = await readFile(file, "utf8");
  expect(text).not.toContain(cursor);
  expect(text).not.toContain(refresh);
  expect(text).toContain("[redacted]");
});

test("credential flags and shared prefixes are scrubbed, assignments keep no value", () => {
  for (const [input, secret] of [
    ["docker login -u bot -p q7Zp2xWm9", "q7Zp2xWm9"],
    ["tool --password 'two words'", "two words"],
    ["tool --api-key=q7Zp2xWm9", "q7Zp2xWm9"],
    ["curl -u bot:q7Zp2xWm9 https://x", "q7Zp2xWm9"],
    ["LIN_API_KEY=q7Zp2xWm9", "q7Zp2xWm9"],
    ["XAI-API-KEY: q7Zp2xWm9", "q7Zp2xWm9"],
    ["open .grok/xai-api-key", "xai-api-key"],
  ]) {
    expect(scrubDiagnostic(input!)).not.toContain(secret!);
  }
  expect(scrubDiagnostic("mkdir -p build && bun install")).toBe("mkdir -p build && bun install");
});

test("addresses and account names in home folders are redacted, and nothing else", () => {
  for (const [text, expected] of [
    ["cwd=/home/person/app: failed", "cwd=[home]/app: failed"],
    ['open "/Users/someone-else/Library/x"', 'open "[home]/Library/x"'],
    ["at /var/home/person", "at [home]"],
    ["file=%2Fhome%2Fperson%2Fapp", "file=[home]%2Fapp"],
    ["C:\\\\Users\\\\person\\\\app", "[home]\\\\app"],
    ["mail first.last+tag@mail.example.org now", "mail [address] now"],
  ])
    expect(redactIdentity(text!)).toBe(expected!);
  for (const text of [`${stamp} error [x] /workspace/app /tmp/a claude@2.1.0-beta.2 @scope/pkg`])
    expect(redactIdentity(text)).toBe(text);
});
