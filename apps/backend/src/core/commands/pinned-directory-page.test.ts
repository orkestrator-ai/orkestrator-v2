import { afterEach, beforeEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { openReadableHostFile } from "../path-safety.js";
import {
  collectPage,
  DIRECTORY_LIST_TIMEOUT_MS,
  listDirectory,
  type DirectoryReader,
  type PageCollector,
} from "./pinned-directory-page.js";

let root: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ork-dir-page-")));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** A reader that answers `script` in order, then the end of the directory. */
function scripted(script: ({ name: string; type: number } | { errno: number })[]) {
  let errno = 0;
  let closed = 0;
  const reader: DirectoryReader = {
    read() {
      const next = script.shift();
      if (!next) return null;
      if ("errno" in next) {
        errno = next.errno;
        return null;
      }
      return next;
    },
    errno: () => errno,
    clearErrno() {
      errno = 0;
    },
    close() {
      closed += 1;
    },
  };
  return { reader, closed: () => closed };
}

test("a read error after some entries fails the page instead of ending it", () => {
  const failing = scripted([{ name: "a", type: 8 }, { errno: 5 }]);
  expect(collectPage(failing.reader, 0, 128)).toEqual({ error: 5 });
  expect(failing.closed()).toBe(1);
  const ended = scripted([
    { name: ".", type: 4 },
    { name: "a", type: 8 },
  ]);
  expect(collectPage(ended.reader, 0, 128)).toEqual({
    entries: [{ name: "a", type: 8 }],
    more: false,
  });
  expect(ended.closed()).toBe(1);
  const paged = scripted([
    { name: "a", type: 8 },
    { name: "b", type: 8 },
    { name: "c", type: 8 },
  ]);
  expect(collectPage(paged.reader, 1, 1)).toEqual({
    entries: [{ name: "b", type: 8 }],
    more: true,
  });
  expect(paged.closed()).toBe(1);
});

test("a collector's error or timeout is a refusal, and the pinned handle is released", async () => {
  await fs.writeFile(path.join(root, "file"), "");
  const failed: PageCollector = async () => ({ error: 5 });
  await expect(listDirectory(root, 0, Infinity, failed)).rejects.toThrow("Cannot read directory");
  let budget = 0;
  const timedOut: PageCollector = async (_fd, _offset, _limit, timeoutMs) => {
    budget = timeoutMs;
    throw new Error("Directory listing timed out");
  };
  await expect(listDirectory(root, 0, Infinity, timedOut)).rejects.toThrow("timed out");
  expect(budget).toBe(DIRECTORY_LIST_TIMEOUT_MS);
  // The directory can still be listed for real afterwards.
  expect(await listDirectory(root, 0)).toEqual({
    entries: [{ name: "file", kind: "file" }],
    nextOffset: null,
  });
});

test("entries a filesystem reports as DT_UNKNOWN are classified without following links", async () => {
  await fs.mkdir(path.join(root, "folder"));
  await fs.writeFile(path.join(root, "file"), "");
  await fs.symlink("folder", path.join(root, "link"));
  const unknown: PageCollector = async () => ({
    entries: ["folder", "file", "link"].map((name) => ({ name, type: 0 })),
    more: false,
  });
  expect((await listDirectory(root, 0, Infinity, unknown)).entries).toEqual([
    { name: "folder", kind: "directory" },
    { name: "file", kind: "file" },
    { name: "link", kind: "other" },
  ]);
});

test("a parent swapped for a link after resolution is refused for listing and reading", async () => {
  const real = path.join(root, "real");
  const elsewhere = path.join(root, "elsewhere");
  await fs.mkdir(path.join(real, "inner"), { recursive: true });
  await fs.mkdir(path.join(elsewhere, "inner"), { recursive: true });
  await fs.writeFile(path.join(elsewhere, "inner", "file"), "elsewhere");
  // Resolution saw `real/inner`; before the open, `real` became a link.
  await fs.rm(real, { recursive: true });
  await fs.symlink(elsewhere, real);
  await expect(listDirectory(path.join(real, "inner"), 0)).rejects.toThrow();
  await expect(
    openReadableHostFile(path.join(real, "inner", "file"), [
      { path: root, trustedParent: path.parse(root).root },
    ]),
  ).rejects.toThrow();
});
