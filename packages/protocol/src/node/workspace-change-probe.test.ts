import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandFailedError } from "./command-capture.js";
import {
  parseNameStatusZ,
  parseNumstatZ,
  runGit,
  WorkspaceChangeProbe,
  type GitRunner,
} from "./workspace-change-probe";

let repo: string;
let probeTemp: string;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" });
}

function write(path: string, content: string): void {
  writeFileSync(join(repo, path), content);
}

function lines(count: number, prefix = "line"): string {
  return Array.from({ length: count }, (_, index) => `${prefix} ${index}\n`).join("");
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "probe-repo-"));
  probeTemp = mkdtempSync(join(tmpdir(), "probe-temp-"));
  git("init", "-q");
  git("config", "user.email", "probe@example.com");
  git("config", "user.name", "Probe");
  write("tracked.txt", lines(5));
  write(".gitignore", "ignored/\n");
  git("add", "-A");
  git("commit", "-qm", "init");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(probeTemp, { recursive: true, force: true });
});

function probe(options: ConstructorParameters<typeof WorkspaceChangeProbe>[0] = {}) {
  return new WorkspaceChangeProbe({ tempDir: probeTemp, ...options });
}

describe("WorkspaceChangeProbe", () => {
  test("measures tracked edits, new files and deletions made during the window", async () => {
    write("doomed.txt", lines(3));
    const subject = probe();
    await subject.begin(repo, "call-1");

    write("tracked.txt", lines(5).replace("line 2\n", "changed\n") + "extra\n");
    write("new.txt", lines(4, "fresh"));
    rmSync(join(repo, "doomed.txt"));

    const change = await subject.end("call-1");
    expect(change).toEqual({
      additions: 6,
      deletions: 4,
      files: expect.arrayContaining([
        { path: "tracked.txt", status: "M", additions: 2, deletions: 1 },
        { path: "new.txt", status: "A", additions: 4, deletions: 0 },
        { path: "doomed.txt", status: "D", additions: 0, deletions: 3 },
      ]),
    });
    expect(change?.approximate).toBeUndefined();
  });

  test("does not charge a command for changes that were already dirty", async () => {
    write("tracked.txt", lines(9));
    write("untracked.txt", lines(2));
    const subject = probe();
    await subject.begin(repo, "call-1");
    expect(await subject.end("call-1")).toEqual({ additions: 0, deletions: 0, files: [] });
  });

  test("leaves the real index, HEAD and ignored files alone", async () => {
    const indexBefore = git("ls-files", "--stage");
    const head = git("rev-parse", "HEAD");
    await mkdir(join(repo, "ignored"));
    write("ignored/build.log", lines(50));
    const subject = probe();
    await subject.begin(repo, "call-1");
    write("ignored/build.log", lines(80));
    write("fresh.txt", "a\n");

    const change = await subject.end("call-1");
    expect(change?.files.map((file) => file.path)).toEqual(["fresh.txt"]);
    expect(git("ls-files", "--stage")).toBe(indexBefore);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain")).toContain("?? fresh.txt");
    expect(readdirSync(probeTemp)).toEqual([]);
  });

  test("never writes dirty file contents to the repository object database", async () => {
    const secret = `private-${crypto.randomUUID()}\n`;
    const oid = createHash("sha1")
      .update(`blob ${Buffer.byteLength(secret)}\0${secret}`)
      .digest("hex");
    const subject = probe();
    await subject.begin(repo, "secret-write");
    write("private.txt", secret);
    expect((await subject.end("secret-write"))?.files[0]?.status).toBe("A");
    rmSync(join(repo, "private.txt"));
    await subject.begin(repo, "secret-delete");
    await subject.end("secret-delete");
    expect(() => git("cat-file", "-e", oid)).toThrow();
    expect(readdirSync(probeTemp)).toEqual([]);
  });

  test("reports a git mv as a rename rather than a rewrite", async () => {
    const subject = probe();
    await subject.begin(repo, "call-1");
    git("mv", "tracked.txt", "moved.txt");
    expect(await subject.end("call-1")).toEqual({
      additions: 0,
      deletions: 0,
      files: [
        { path: "moved.txt", previousPath: "tracked.txt", status: "R", additions: 0, deletions: 0 },
      ],
    });
  });

  test("marks overlapping windows approximate, including noted edit calls", async () => {
    const subject = probe();
    await subject.begin(repo, "shell-a");
    await subject.note(repo, "edit-b");
    write("tracked.txt", lines(6));
    await subject.end("edit-b");
    const change = await subject.end("shell-a");
    expect(change?.additions).toBe(1);
    expect(change?.approximate).toBe(true);

    await subject.begin(repo, "shell-c");
    write("tracked.txt", lines(7));
    expect((await subject.end("shell-c"))?.approximate).toBeUndefined();
  });

  test("never hashes large untracked files and flags a change to one", async () => {
    write("big.bin", "x".repeat(64));
    const subject = probe({ maxUntrackedFileBytes: 16 });
    await subject.begin(repo, "call-1");
    write("big.bin", "y".repeat(128));
    write("small.txt", "ok\n");
    const change = await subject.end("call-1");
    expect(change?.files.map((file) => file.path)).toEqual(["small.txt"]);
    expect(change?.approximate).toBe(true);
  });

  test("returns undefined outside a git repository and for unknown calls", async () => {
    const plain = mkdtempSync(join(tmpdir(), "probe-plain-"));
    try {
      const subject = probe();
      await subject.begin(plain, "call-1");
      expect(await subject.end("call-1")).toBeUndefined();
      expect(await subject.end("never-began")).toBeUndefined();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  test("an end that races a fire-and-forget begin still measures", async () => {
    const subject = probe();
    void subject.begin(repo, "call-1");
    const change = await subject.end("call-1");
    expect(change).toEqual({ additions: 0, deletions: 0, files: [] });
  });

  test("stops measuring a repository whose snapshots are repeatedly slow", async () => {
    let clock = 0;
    const subject = probe({ slowSnapshotMs: 10, now: () => (clock += 100) });
    // Both of the first call's snapshots are slow; the measurement it already
    // paid for is still reported, and the repository is dropped after it.
    await subject.begin(repo, "call-1");
    expect(await subject.end("call-1")).toEqual({ additions: 0, deletions: 0, files: [] });
    await subject.begin(repo, "call-2");
    expect(await subject.end("call-2")).toBeUndefined();
  });

  test("stops measuring a repository with too many untracked files", async () => {
    write("a.txt", "a\n");
    write("b.txt", "b\n");
    const subject = probe({ maxUntrackedFiles: 1 });
    await subject.begin(repo, "call-1");
    expect(await subject.end("call-1")).toBeUndefined();
  });

  test("callers queued behind a running snapshot share one", async () => {
    const snapshotStarts: string[] = [];
    const counting: GitRunner = (args, options) => {
      if (args[0] === "ls-files") snapshotStarts.push(args[0]);
      return runGit(args, options);
    };
    const subject = probe({ git: counting });
    await Promise.all([
      subject.begin(repo, "a"),
      subject.begin(repo, "b"),
      subject.begin(repo, "c"),
    ]);
    expect(snapshotStarts).toHaveLength(1);
    const ends = await Promise.all([subject.end("a"), subject.end("b"), subject.end("c")]);
    expect(ends.every((change) => change?.approximate === true)).toBe(true);
    // One "after" snapshot runs; the two calls that ask meanwhile share the next.
    expect(snapshotStarts).toHaveLength(3);
  });

  test("an abandoned window stops marking later calls approximate", async () => {
    let clock = 0;
    const subject = probe({ maxWindowMs: 1_000, now: () => clock });
    await subject.begin(repo, "never-ends");
    clock = 5_000;
    await subject.begin(repo, "call-1");
    write("tracked.txt", lines(6));
    const change = await subject.end("call-1");
    expect(change?.additions).toBe(1);
    expect(change?.approximate).toBeUndefined();
    expect(await subject.end("never-ends")).toBeUndefined();
  });

  test("discarded fresh windows release their private snapshot", async () => {
    const subject = probe();
    await subject.begin(repo, "denied");
    subject.discard("denied");
    // The release is asynchronous with no event to await, so poll for the
    // directory to empty. The deadline is only a hang watchdog: it reports a
    // snapshot that is never released, not a slow host.
    const watchdog = Date.now() + 30_000;
    while (readdirSync(probeTemp).length > 0 && Date.now() < watchdog) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(readdirSync(probeTemp)).toEqual([]);
  });

  test("caps the reported file list but not the totals", async () => {
    const subject = probe({ maxReportedFiles: 2 });
    await subject.begin(repo, "call-1");
    for (const name of ["a", "b", "c"]) write(`${name}.txt`, "1\n2\n");
    const change = await subject.end("call-1");
    expect(change?.additions).toBe(6);
    expect(change?.files).toHaveLength(2);
    expect(change?.filesTruncated).toBe(true);
  });
});

describe("parseNumstatZ", () => {
  test("parses plain, binary and renamed entries", () => {
    expect(parseNumstatZ("3\t1\tsrc/a.ts\0-\t-\timg.png\0" + "0\t0\t\0old.ts\0new.ts\0")).toEqual([
      { path: "src/a.ts", additions: 3, deletions: 1 },
      { path: "img.png", additions: 0, deletions: 0, binary: true },
      { path: "new.ts", previousPath: "old.ts", additions: 0, deletions: 0 },
    ]);
  });

  test("keeps tabs and newlines inside paths", () => {
    expect(parseNumstatZ("1\t0\tweird\tname\nx\0")).toEqual([
      { path: "weird\tname\nx", additions: 1, deletions: 0 },
    ]);
  });
});

test("parseNameStatusZ keeps rename targets and deleted paths", () => {
  expect([...parseNameStatusZ("A\0new\0D\0gone\0R100\0old\0moved\0")]).toEqual([
    ["new", "A"],
    ["gone", "D"],
    ["moved", "R"],
  ]);
});

describe("WorkspaceChangeProbe baseline mode", () => {
  test("skips add on a clean index and updates only dirty tracked paths, including deletions", async () => {
    const name = "a[1]\nfile.txt";
    write(name, "first\n");
    git("add", "--", ":(literal)" + name);
    const adds: string[] = [];
    const subject = probe({
      git: (args, options) => {
        if (args[0] === "add") adds.push(options.stdin ?? "full update");
        return runGit(args, options);
      },
    });
    try {
      await subject.prime(repo);
      expect(adds).toEqual([]);
      await subject.begin(repo, "command", { baseline: true });
      write(name, "first\nsecond\n");
      rmSync(join(repo, "tracked.txt"));
      expect(await subject.end("command")).toMatchObject({ additions: 1, deletions: 5 });
      expect(adds).toEqual([`:(literal)${name}\0:(literal)tracked.txt\0`]);
    } finally {
      await subject.close();
    }
  });

  test.each([256, 257])(
    "refreshes %i dirty tracked paths with the appropriate add",
    async (count) => {
      const paths = Array.from({ length: count }, (_, index) => `file-${index}.txt`);
      for (const path of paths) write(path, "first\n");
      git("add", "--", ...paths);
      const adds: { args: string[]; stdin?: string }[] = [];
      const subject = probe({
        git: (args, options) => {
          if (args[0] === "add") adds.push({ args, stdin: options.stdin });
          return runGit(args, options);
        },
      });
      try {
        await subject.prime(repo);
        await subject.begin(repo, "rewrite", { baseline: true });
        for (const path of paths) write(path, "first\nsecond\n");
        expect(await subject.end("rewrite")).toMatchObject({ additions: count, deletions: 0 });
        if (count === 256) {
          expect(adds).toEqual([
            {
              args: ["add", "--update", "--pathspec-from-file=-", "--pathspec-file-nul"],
              stdin: paths
                .sort()
                .map((path) => `:(literal)${path}\0`)
                .join(""),
            },
          ]);
        } else {
          expect(adds).toEqual([{ args: ["add", "--update", "--", "."] }]);
        }
      } finally {
        await subject.close();
      }
    },
  );

  test.each(["output overflow", "non-UTF-8 path"] as const)(
    "primes with a full tracked update when diff-files reports %s",
    async (condition) => {
      const adds: string[][] = [];
      let firstScan = true;
      const subject = probe({
        git: async (args, options) => {
          if (args[0] === "add") adds.push(args);
          if (args[0] === "diff-files" && firstScan) {
            firstScan = false;
            if (condition === "output overflow") {
              throw new CommandFailedError("output limit exceeded", { outputLimitExceeded: true });
            }
            // Simulate Git's raw filename bytes after decoding, including on macOS.
            return { stdout: Buffer.from([0xff, 0]).toString("utf8") };
          }
          return runGit(args, options);
        },
      });
      try {
        write("tracked.txt", lines(8));
        await subject.prime(repo);
        expect(adds).toEqual([["add", "--update", "--", "."]]);

        // The first command is observed after it has already written. Its
        // baseline must include the dirty lines that predated the command.
        write("tracked.txt", lines(9));
        await subject.begin(repo, "command", { baseline: true });
        expect(await subject.end("command")).toEqual({
          additions: 1,
          deletions: 0,
          files: [{ path: "tracked.txt", status: "M", additions: 1, deletions: 0 }],
        });
      } finally {
        await subject.close();
      }
    },
  );

  test("retains only the latest private baseline and removes it on close", async () => {
    const subject = probe();
    await subject.prime(repo);
    expect(readdirSync(probeTemp)).toHaveLength(1);
    for (const index of [6, 7, 8]) {
      await subject.begin(repo, `call-${index}`, { baseline: true });
      write("tracked.txt", lines(index));
      await subject.end(`call-${index}`);
      expect(readdirSync(probeTemp)).toHaveLength(1);
    }
    await subject.close();
    expect(readdirSync(probeTemp)).toEqual([]);
  });

  test("suppresses commands racing either of two overlapping primes, then measures again", async () => {
    const scans = [0, 1].map(() => ({
      entered: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    }));
    let index = 0;
    const subject = probe({
      git: async (args, options) => {
        const scan = args[0] === "diff-files" && scans[index++];
        if (scan) {
          scan.entered.resolve();
          await scan.release.promise;
        }
        return runGit(args, options);
      },
    });
    try {
      const first = subject.prime(repo);
      await scans[0]!.entered.promise;
      const second = subject.prime(repo);
      void subject.begin(repo, "a", { baseline: true });
      const endA = subject.endObservation("a");
      scans[0]!.release.resolve();
      await first;
      await scans[1]!.entered.promise;
      void subject.begin(repo, "b", { baseline: true });
      const endB = subject.endObservation("b");
      write("tracked.txt", lines(6));
      scans[1]!.release.resolve();
      await second;
      for (const result of await Promise.all([endA, endB])) {
        expect(result?.unavailableReason).toBe("baseline-priming");
      }
      await subject.begin(repo, "c", { baseline: true });
      write("tracked.txt", lines(7));
      expect((await subject.end("c"))?.additions).toBe(1);
    } finally {
      for (const scan of scans) scan.release.resolve();
      await subject.close();
    }
  });

  test("a failed prime cannot reuse the previous turn's baseline", async () => {
    let scans = 0;
    const subject = probe({
      git: async (args, options) => {
        if (args[0] === "diff-files" && ++scans === 2) {
          throw new CommandFailedError("scan failed", { exitCode: 128 });
        }
        return runGit(args, options);
      },
    });
    try {
      await subject.prime(repo);
      write("tracked.txt", lines(9));
      await subject.prime(repo);
      await subject.begin(repo, "command", { baseline: true });
      write("tracked.txt", lines(10));
      expect(await subject.end("command")).toMatchObject({ additions: 1, approximate: true });
    } finally {
      await subject.close();
    }
  });

  test("keeps an ending call in the overlap window through its after snapshot", async () => {
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const atScan = new Promise<void>((resolve) => (entered = resolve));
    let scans = 0;
    const runner: GitRunner = async (args, options) => {
      if (args[0] === "diff-files" && ++scans === 2) {
        entered();
        await blocked;
      }
      return runGit(args, options);
    };
    const subject = probe({ git: runner });
    await subject.prime(repo);
    await subject.begin(repo, "a", { baseline: true });
    write("a.txt", "a\n");
    const endA = subject.end("a");
    await atScan;
    void subject.begin(repo, "b", { baseline: true });
    write("b.txt", "b\n");
    const endB = subject.end("b");
    release();
    expect((await endA)?.approximate).toBe(true);
    expect((await endB)?.approximate).toBe(true);
    await subject.close();
  });
  test("measures a command that finished before its start was observed", async () => {
    const subject = probe();
    await subject.prime(repo);
    // The command has already written by the time its start event arrives.
    write("tracked.txt", lines(7));
    void subject.begin(repo, "call-1", { baseline: true });
    const change = await subject.end("call-1");
    expect(change).toEqual({
      additions: 2,
      deletions: 0,
      files: [{ path: "tracked.txt", status: "M", additions: 2, deletions: 0 }],
    });
  });

  test("a noted edit refreshes the baseline so the next command is not charged for it", async () => {
    const subject = probe();
    await subject.prime(repo);
    await subject.note(repo, "edit-1");
    write("tracked.txt", lines(9));
    await subject.end("edit-1");

    write("other.txt", "x\n");
    void subject.begin(repo, "shell-1", { baseline: true });
    const change = await subject.end("shell-1");
    expect(change?.files.map((file) => file.path)).toEqual(["other.txt"]);
    expect(change?.approximate).toBeUndefined();
  });

  test("without a baseline the result is approximate", async () => {
    const subject = probe();
    await subject.begin(repo, "call-1", { baseline: true });
    write("tracked.txt", lines(6));
    const change = await subject.end("call-1");
    expect(change?.additions).toBe(1);
    expect(change?.approximate).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("runGit capture", () => {
  // A pipe capture waits for this child to close its copy of the pipe, or misses
  // the end of the stream when Bun loses it; file capture needs neither.
  test("settles at git's exit while a background child holds its output", async () => {
    const bin = await mkdtemp(join(tmpdir(), "ork-probe-fake-git-"));
    try {
      // The background child holds git's output pipe for 30 s, longer than the
      // runner's own 20 s git timeout. A runner that waited for the pipe to
      // close would therefore reject with a timeout instead of returning
      // "output", so no elapsed-time measurement is needed: the result is
      // decided by whether the runner settles at git's exit.
      await writeFile(join(bin, "git"), "#!/bin/sh\nprintf output\nsleep 30 &\nexit 0\n", {
        mode: 0o755,
      });
      const { stdout } = await runGit(["status"], { cwd: bin, env: { PATH: bin } });
      expect(stdout).toBe("output");
    } finally {
      await rm(bin, { recursive: true, force: true });
    }
  });

  test("delivers stdin and rejects a failing exit", async () => {
    const bin = await mkdtemp(join(tmpdir(), "ork-probe-fake-git-"));
    try {
      await writeFile(join(bin, "git"), '#!/bin/sh\ncat\nexit "${FAKE_GIT_EXIT:-0}"\n', {
        mode: 0o755,
      });
      const env = { PATH: `${bin}:${process.env.PATH}` };
      expect(await runGit(["add"], { cwd: bin, env, stdin: "a\0b\0" })).toEqual({
        stdout: "a\0b\0",
      });
      await expect(
        runGit(["add"], { cwd: bin, env: { ...env, FAKE_GIT_EXIT: "3" }, stdin: "x" }),
      ).rejects.toThrow();
    } finally {
      await rm(bin, { recursive: true, force: true });
    }
  });

  test("past its output limit fails instead of returning a truncated answer", async () => {
    const bin = await mkdtemp(join(tmpdir(), "ork-probe-fake-git-"));
    try {
      await writeFile(join(bin, "git"), "#!/bin/sh\nhead -c 17000000 /dev/zero\n", { mode: 0o755 });
      const env = { PATH: `${bin}:${process.env.PATH}` };
      await expect(runGit(["status"], { cwd: bin, env })).rejects.toMatchObject({
        outputLimitExceeded: true,
      });
    } finally {
      await rm(bin, { recursive: true, force: true });
    }
  });
});
