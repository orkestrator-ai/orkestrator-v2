// Efficiency D-5 (report 2026-12-05): the backend starts the terminal-history
// retention prune without awaiting it, so the gateway can serve, and a
// terminal session can start, while the prune still scans.
import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TerminalHistory } from "./history.js";
import { readArchivedRows, useTerminalHistoryHarness } from "./history-test-support.js";

let history: TerminalHistory;
const { createHistory, temporaryDirectory } = useTerminalHistoryHarness(() => {
  history = createHistory();
});
history = createHistory();

/** A dormant history on disk, completed long ago, as a previous process left it. */
async function dormantHistory(dataDir: string, stableIdentity: string): Promise<string> {
  const historyId = createHash("sha256").update(stableIdentity).digest("hex");
  const directory = path.join(dataDir, "terminal-history", historyId);
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "manifest.json"),
    `${JSON.stringify({
      formatVersion: 1,
      historyId,
      incarnation: "previous-process",
      createdAt: 0,
      updatedAt: 0,
      earliestSequence: 0,
      latestSequence: 0,
      durableThroughSequence: 0,
      historyTruncated: false,
      archiveTruncated: false,
      historyGap: false,
      completed: true,
      segments: [],
    })}\n`,
  );
  // Neither a prune nor a session writes this: it survives only if the
  // directory was never removed (a session's own setup would recreate the
  // directory itself).
  await writeFile(path.join(directory, "kept-marker"), "");
  return directory;
}

describe.serial("terminal history startup prune (efficiency D-5)", () => {
  test("the first session after the startup prune does not scan the root again", async () => {
    const dataDir = await temporaryDirectory();
    const scans = spyOn(
      history as unknown as { scheduleRootPrune: (root: string) => Promise<void> },
      "scheduleRootPrune",
    );
    try {
      await history.pruneStorage(dataDir);
      expect(scans).toHaveBeenCalledTimes(1);
      history.configure({
        sessionId: "first-session",
        dataDir,
        stableIdentity: "first-terminal",
        cols: 80,
        rows: 24,
      });
      expect(scans).toHaveBeenCalledTimes(1);
    } finally {
      scans.mockRestore();
    }
  });

  test("a session that starts while the prune scans keeps its history", async () => {
    const dataDir = await temporaryDirectory();
    history.configureRetention({ sessionMb: 64, globalMb: 1024, days: 1 });
    const directory = await dormantHistory(dataDir, "resumed-terminal");
    const original = fsPromises.opendir;
    // The prune has taken its snapshot of live sessions and is about to list
    // the root: the moment a renderer's first terminal can now arrive.
    const opendir = spyOn(fsPromises, "opendir").mockImplementation(((
      ...args: Parameters<typeof original>
    ) => {
      opendir.mockRestore();
      history.configure({
        sessionId: "resumed-session",
        dataDir,
        stableIdentity: "resumed-terminal",
        cols: 80,
        rows: 24,
      });
      return original(...args);
    }) as typeof original);
    try {
      await history.pruneStorage(dataDir);
    } finally {
      opendir.mockRestore();
    }
    await history.settled();
    expect((await stat(path.join(directory, "kept-marker"))).isFile()).toBe(true);
  });
  test("a collector registered during removal waits and can persist its new archive", async () => {
    const dataDir = await temporaryDirectory();
    history.configureRetention({ sessionMb: 64, globalMb: 1024, days: 1 });
    const directory = await dormantHistory(dataDir, "resumed-terminal");
    const removing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = fsPromises.rm;
    const rm = spyOn(fsPromises, "rm").mockImplementation(async (target, options) => {
      if (target === directory) {
        removing.resolve();
        await release.promise;
      }
      await original(target, options);
    });
    const mkdir = spyOn(fsPromises, "mkdir");
    const prune = history.pruneStorage(dataDir);
    try {
      await removing.promise;
      history.configure({
        sessionId: "resumed-session",
        dataDir,
        stableIdentity: "resumed-terminal",
        cols: 80,
        rows: 24,
      });
      history.append("resumed-session", "after pruning\r\n", 1, 1);
      await new Promise((resolve) => setImmediate(resolve));
      expect(mkdir.mock.calls.some(([target]) => target === directory)).toBe(false);
      release.resolve();
      await prune;
      expect(await readArchivedRows(history, "resumed-session")).toEqual(["after pruning"]);
      expect(history.stats().configurations).toBe(1);
      expect((await stat(path.join(directory, "manifest.json"))).isFile()).toBe(true);
      await expect(stat(path.join(directory, "kept-marker"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      release.resolve();
      await prune;
      rm.mockRestore();
      mkdir.mockRestore();
    }
  });
});
