import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ABSENT_REVISION, McpSourceStore } from "./source-store.js";

let root: string;
let store: McpSourceStore;
const policy = { createMode: 0o600, maxBytes: 1024 };

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "mcp-store-"));
  store = new McpSourceStore({
    keyFile: path.join(root, "data", "key"),
    lockDir: path.join(root, "locks"),
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("McpSourceStore", () => {
  test("reports absent files with the absent revision and creates them privately", async () => {
    const file = path.join(root, "home", ".cursor", "mcp.json");
    const snapshot = await store.read(file, policy);
    expect(snapshot.state).toBe("absent");
    expect(snapshot.revision).toBe(ABSENT_REVISION);
    await store.withLock(file, () =>
      store.commit(snapshot, ABSENT_REVISION, '{"mcpServers":{}}\n', policy),
    );
    expect(readFileSync(file, "utf8")).toBe('{"mcpServers":{}}\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("revisions change with content, are opaque, and survive a new store instance", async () => {
    const file = path.join(root, "a.json");
    writeFileSync(file, '{"a":1}');
    const first = (await store.read(file, policy)).revision!;
    expect(first.startsWith("r1.")).toBe(true);
    expect(first).not.toContain(Buffer.from('{"a":1}').toString("base64url"));
    const again = new McpSourceStore({ keyFile: path.join(root, "data", "key") });
    expect((await again.read(file, policy)).revision).toBe(first);
    writeFileSync(file, '{"a":2}');
    expect((await store.read(file, policy)).revision).not.toBe(first);
  });

  test("refuses to commit when the file changed after it was read, leaving it intact", async () => {
    const file = path.join(root, "a.json");
    writeFileSync(file, '{"a":1}');
    const snapshot = await store.read(file, policy);
    writeFileSync(file, '{"a":"external"}');
    await expect(
      store.withLock(file, () => store.commit(snapshot, snapshot.revision!, '{"a":3}', policy)),
    ).rejects.toThrow("revision-conflict");
    expect(readFileSync(file, "utf8")).toBe('{"a":"external"}');
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("keeps the existing file mode on replacement", async () => {
    const file = path.join(root, "a.json");
    writeFileSync(file, "{}");
    // Not the write's `mode`: a private umask (077) would strip the group bit.
    chmodSync(file, 0o640);
    const snapshot = await store.read(file, policy);
    await store.withLock(file, () => store.commit(snapshot, snapshot.revision!, '{"b":1}', policy));
    expect(statSync(file).mode & 0o777).toBe(0o640);
  });

  test("restricts an existing user file before saving a literal credential", async () => {
    const file = path.join(root, "user.json");
    writeFileSync(file, "{}", { mode: 0o644 });
    const snapshot = await store.read(file, policy);
    await store.withLock(file, () =>
      store.commit(snapshot, snapshot.revision!, '{"headers":{"Authorization":"literal"}}', {
        ...policy,
        privateExisting: true,
      }),
    );
    expect(statSync(file).mode & 0o077).toBe(0);
  });

  test("oversized sources are read-only and never parsed", async () => {
    const file = path.join(root, "big.json");
    writeFileSync(file, "x".repeat(2048));
    const snapshot = await store.read(file, policy);
    expect(snapshot.state).toBe("oversized");
    expect(snapshot.text).toBeNull();
  });

  test("a project file linking outside the worktree is readable but not writable", async () => {
    const worktree = path.join(root, "worktree");
    const outside = path.join(root, "outside");
    mkdirSync(worktree);
    mkdirSync(outside);
    writeFileSync(path.join(outside, "mcp.json"), "{}");
    symlinkSync(path.join(outside, "mcp.json"), path.join(worktree, ".mcp.json"));
    const snapshot = await store.read(path.join(worktree, ".mcp.json"), {
      ...policy,
      allowedRoot: worktree,
    });
    expect(snapshot.state).toBe("ok");
    expect(snapshot.writeBlock).toContain("outside the worktree");
    await expect(
      store.commit(snapshot, snapshot.revision!, '{"x":1}', { ...policy, allowedRoot: worktree }),
    ).rejects.toThrow("read-only-source");
    // A symlinked parent directory is caught too.
    symlinkSync(outside, path.join(worktree, ".cursor"));
    const viaParent = await store.read(path.join(worktree, ".cursor", "mcp.json"), {
      ...policy,
      allowedRoot: worktree,
    });
    expect(viaParent.writeBlock).toBeDefined();
    const absentViaParent = await store.read(path.join(worktree, ".cursor", "new.json"), {
      ...policy,
      allowedRoot: worktree,
    });
    expect(absentViaParent.writeBlock).toBeDefined();
  });

  test("a user file symlinked to a dotfiles repository is written at its target", async () => {
    const dotfiles = path.join(root, "dotfiles");
    mkdirSync(dotfiles);
    writeFileSync(path.join(dotfiles, "claude.json"), "{}");
    const link = path.join(root, ".claude.json");
    symlinkSync(path.join(dotfiles, "claude.json"), link);
    const snapshot = await store.read(link, policy);
    await store.withLock(link, () =>
      store.commit(snapshot, snapshot.revision!, '{"ok":true}', policy),
    );
    expect(readFileSync(path.join(dotfiles, "claude.json"), "utf8")).toBe('{"ok":true}');
    expect(statSync(link, { throwIfNoEntry: false })).toBeDefined();
  });

  test("concurrent first uses agree on one key", async () => {
    // Each round is a fresh store and key file, so every pair races creation.
    for (let round = 0; round < 50; round += 1) {
      const fresh = new McpSourceStore({ keyFile: path.join(root, `keys-${round}`, "key") });
      const [first, second, third] = await Promise.all([
        fresh.secretKey(),
        fresh.secretKey(),
        fresh.revisionOf(new TextEncoder().encode("same bytes")),
      ]);
      expect(first.byteLength).toBe(32);
      expect(second.equals(first)).toBe(true);
      expect(third).toBe(await fresh.revisionOf(new TextEncoder().encode("same bytes")));
    }
  });

  test("serializes concurrent work on one file", async () => {
    const file = path.join(root, "a.json");
    const order: string[] = [];
    await Promise.all(
      ["one", "two", "three"].map((label) =>
        store.withLock(file, async () => {
          order.push(`${label}:start`);
          await new Promise((resolve) => setTimeout(resolve, 5));
          order.push(`${label}:end`);
        }),
      ),
    );
    for (let index = 0; index < order.length; index += 2) {
      expect(order[index]!.split(":")[0]).toBe(order[index + 1]!.split(":")[0]!);
    }
  });

  test("takes over a lock left by a dead process but not one held by a live process", async () => {
    const file = path.join(root, "a.json");
    const other = new McpSourceStore({
      keyFile: path.join(root, "data", "key"),
      lockDir: path.join(root, "locks"),
    });
    // Hold the lock from a second store instance (same process = live pid).
    // Wait for the holder to be inside its lock, not a fixed delay: under load
    // the lock file was not yet written after 20 ms (0932).
    let release: (() => void) | undefined;
    let entered!: () => void;
    const holding = new Promise<void>((resolve) => (entered = resolve));
    const held = other.withLock(
      file,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
          entered();
        }),
    );
    let waiting: Promise<void> | undefined;
    let lockFile: string;
    let acquired = false;
    try {
      await Promise.race([holding, held]);
      lockFile = readdirSync(path.join(root, "locks"))[0]!;
      expect(lockFile.endsWith(".lock")).toBe(true);
      waiting = store.withLock(file, async () => {
        acquired = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(acquired).toBe(false);
    } finally {
      // Never leave the holder or the waiter running into the next test's cleanup.
      release?.();
      await held;
      await waiting;
    }
    expect(acquired).toBe(true);

    // A lock whose pid no longer exists is stale.
    writeFileSync(
      path.join(root, "locks", lockFile),
      JSON.stringify({ pid: 2 ** 22 + 12345, start: "1", token: "t", at: Date.now() }),
    );
    await store.withLock(file, async () => undefined);
  });

  test("a live holder whose identity cannot be verified is never taken over on age", async () => {
    const file = path.join(root, "a.json");
    writeFileSync(file, "{}");
    const lockDir = path.join(root, "locks");
    mkdirSync(lockDir, { recursive: true });
    const identity = realpathSync(file);
    const lockPath = path.join(
      lockDir,
      `${createHash("sha256").update(identity).digest("hex").slice(0, 40)}.lock`,
    );
    const quick = new McpSourceStore({
      keyFile: path.join(root, "data", "key"),
      lockDir,
      lockWaitMs: 100,
    });
    // Live pid (this process), no start time to verify, an hour old.
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: "held", at: Date.now() - 60 * 60_000 }),
    );
    await expect(quick.withLock(file, async () => "ran")).rejects.toThrow("busy");
    expect(readFileSync(lockPath, "utf8")).toContain("held");

    // An unparseable body older than the takeover age is a crashed creator.
    writeFileSync(lockPath, "{truncated");
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(lockPath, old, old);
    await expect(quick.withLock(file, async () => "ran")).resolves.toBe("ran");

    // A fresh unparseable body is mid-write by its creator: wait, then busy.
    writeFileSync(lockPath, "{truncated");
    await expect(quick.withLock(file, async () => "ran")).rejects.toThrow("busy");
  });
});

describe("McpSourceStore filesystem failures", () => {
  async function commitWith(code: string) {
    const file = path.join(root, "a.json");
    writeFileSync(file, '{"a":1}');
    const snapshot = await store.read(file, policy);
    const failure = Object.assign(new Error(`${code}: simulated`), { code });
    const rename = spyOn(fsPromises, "rename").mockImplementation(async () => {
      throw failure;
    });
    try {
      const error = await store
        .withLock(file, () => store.commit(snapshot, snapshot.revision!, '{"a":2}', policy))
        .catch((caught: unknown) => caught);
      return { error: error as Error, file };
    } finally {
      rename.mockRestore();
    }
  }

  test("a full disk leaves the file and no temporary behind", async () => {
    const { error, file } = await commitWith("ENOSPC");
    expect(error.message).toContain("internal");
    expect(error.message).toContain("disk is full");
    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("a read-only file system is reported as a read-only source", async () => {
    const { error, file } = await commitWith("EROFS");
    expect(error.message).toContain("read-only-source");
    expect(readFileSync(file, "utf8")).toBe('{"a":1}');
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test.skipIf(process.getuid?.() === 0)(
    "a directory the backend cannot write is refused without a partial file",
    async () => {
      const dir = path.join(root, "locked");
      mkdirSync(dir);
      const file = path.join(dir, "a.json");
      writeFileSync(file, '{"a":1}');
      const snapshot = await store.read(file, policy);
      chmodSync(dir, 0o500);
      try {
        await expect(
          store.withLock(file, () => store.commit(snapshot, snapshot.revision!, "{}", policy)),
        ).rejects.toThrow("read-only-source");
      } finally {
        chmodSync(dir, 0o700);
      }
      expect(readFileSync(file, "utf8")).toBe('{"a":1}');
      expect(readdirSync(dir)).toEqual(["a.json"]);
    },
  );
});
