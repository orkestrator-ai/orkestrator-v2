import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readFolder } from "./folder-reader.js";
import { walkFolder } from "./folder-walk.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "folder-walk-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const at = (name: string) => path.join(root, name);

async function walked(signal = new AbortController().signal, segments: string[] = []) {
  const files: string[] = [];
  const left: Array<[string, string]> = [];
  await walkFolder({
    root,
    segments,
    prefix: segments.join("/"),
    add: ({ path: name }) => files.push(name),
    omit: (name, reason) => left.push([name, reason]),
    signal,
  });
  return { files: files.toSorted(), left: left.toSorted(([a], [b]) => (a < b ? -1 : 1)) };
}

describe("reading a folder", () => {
  test("hands out no more entries than asked for, and each once", async () => {
    const names = Array.from({ length: 3_000 }, (_, index) => `file-${index}`);
    for (const name of names) writeFileSync(at(name), "");
    mkdirSync(at("folder"));
    symlinkSync("folder", at("link"));
    const reader = await readFolder(root, []);
    const seen = await reader.next(7);
    expect(seen).toHaveLength(7);
    for (;;) {
      const entries = await reader.next(64);
      if (entries.length === 0) break;
      expect(entries.length).toBeLessThanOrEqual(64);
      seen.push(...entries);
    }
    await reader.close();
    await reader.close().catch(() => undefined);
    expect(seen.map(({ name }) => name).toSorted()).toEqual(
      [...names, "folder", "link"].toSorted(),
    );
    const kinds = new Map(seen.map(({ name, kind }) => [name, kind]));
    // Some file systems do not say.
    expect(["folder", "unknown"]).toContain(kinds.get("folder")!);
    expect(["link", "unknown"]).toContain(kinds.get("link")!);
  });

  test("does not follow a link that took the folder's place", async () => {
    mkdirSync(at("real"));
    symlinkSync("real", at("link"));
    const error = await readFolder(root, ["link"]).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: "path-changed" });
  });
});

describe("walking a tree", () => {
  test("finds wide and deep folders whole and says what it leaves out", async () => {
    const deep = Array.from({ length: 40 }, (_, index) => `d${index}`).join("/");
    mkdirSync(at(`tree/${deep}`), { recursive: true });
    writeFileSync(at(`tree/${deep}/end`), "x");
    mkdirSync(at("tree/wide"));
    for (let index = 0; index < 1_500; index += 1) writeFileSync(at(`tree/wide/${index}`), "");
    for (let index = 0; index < 200; index += 1) {
      mkdirSync(at(`tree/many-${index}`));
      writeFileSync(at(`tree/many-${index}/ü`), "");
    }
    mkdirSync(at("tree/.git"));
    writeFileSync(at("tree/.orkestrator-upload-x-0"), "");
    symlinkSync("/etc/hosts", at("tree/link"));
    // No path of a transfer can have these names.
    writeFileSync(at("tree/two\nlines"), "");
    writeFileSync(at("tree/back\\slash"), "");

    const { files, left } = await walked(undefined, ["tree"]);
    expect(files).toHaveLength(1 + 1_500 + 200);
    expect(files).toContain(`tree/${deep}/end`);
    expect(files).toContain("tree/many-199/ü");
    expect(left).toEqual([
      ["tree/.git", "git"],
      ["tree/.orkestrator-upload-x-0", "temporary"],
      ["tree/back\\slash", "unreadable"],
      ["tree/link", "link"],
      ["tree/two\nlines", "unreadable"],
    ]);
  });

  test("stops when it is told to", async () => {
    writeFileSync(at("a"), "");
    await expect(walked(AbortSignal.abort(new Error("stopped")))).rejects.toThrow("stopped");
  });
});
