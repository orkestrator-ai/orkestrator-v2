import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assertBase64PayloadWithinLimit,
  assertUnlinkedBelow,
  base64DecodedByteLength,
  crossesMount,
  holdsMount,
  listsMountWithin,
  MAX_BASE64_PAYLOAD_BYTES,
  MAX_WRITE_FILE_BYTES,
  removeConfinedDirectory,
  writeConfinedFile,
} from "./path-safety.js";
import * as macosMounts from "./macos-mounts.js";

/**
 * `writeConfinedFile` is the only writer behind every command that puts an
 * untrusted payload into a worktree, so its confinement branches are covered
 * here rather than through one command that happens to reach them.
 */

const temporaryRoots: string[] = [];

async function createWorktree(): Promise<string> {
  const root = await fs.mkdtemp(path.join(tmpdir(), "ork-confined-write-"));
  temporaryRoots.push(root);
  return root;
}

/** True when the filesystem under `root` folds case, as APFS does by default. */
async function foldsCase(root: string): Promise<boolean> {
  const probe = path.join(root, "CaseProbe");
  await fs.mkdir(probe);
  try {
    await fs.stat(path.join(root, "caseprobe"));
    return true;
  } catch {
    return false;
  } finally {
    await fs.rm(probe, { recursive: true, force: true });
  }
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("assertBase64PayloadWithinLimit", () => {
  test("returns the normalized payload and rejects empty or truncated base64", () => {
    expect(assertBase64PayloadWithinLimit("QUJD")).toBe("QUJD");
    expect(assertBase64PayloadWithinLimit("QU\nJ D\t")).toBe("QUJD");

    // A 0-byte attachment is still advertised to the agent as an image, so the
    // attachment path opts in. A plain file write must stay able to truncate:
    // the editor sends an empty payload when the user clears a buffer.
    expect(assertBase64PayloadWithinLimit("")).toBe("");
    expect(assertBase64PayloadWithinLimit("   \n ")).toBe("");
    expect(() => assertBase64PayloadWithinLimit("", { rejectEmpty: true })).toThrow(
      "must not be empty",
    );
    expect(() => assertBase64PayloadWithinLimit("   \n ", { rejectEmpty: true })).toThrow(
      "must not be empty",
    );
    expect(() => assertBase64PayloadWithinLimit("QUJ")).toThrow("not valid base64");
    expect(() => assertBase64PayloadWithinLimit("QQ=Q")).toThrow("not valid base64");
    expect(() => assertBase64PayloadWithinLimit("**")).toThrow("not valid base64");
  });

  test("reports an oversized payload as oversized, not as malformed base64", () => {
    // The oversize check runs first on purpose: this payload is also not a
    // multiple of four, and "not valid base64" would be a misleading answer.
    expect(() => assertBase64PayloadWithinLimit("a".repeat(MAX_BASE64_PAYLOAD_BYTES + 1))).toThrow(
      "File payload exceeds",
    );
    expect(() =>
      assertBase64PayloadWithinLimit(Buffer.alloc(MAX_WRITE_FILE_BYTES + 1).toString("base64")),
    ).toThrow("File payload exceeds");
    expect(() =>
      assertBase64PayloadWithinLimit(Buffer.alloc(MAX_WRITE_FILE_BYTES).toString("base64")),
    ).not.toThrow();
  });

  test("computes the decoded size without decoding", () => {
    for (const size of [1, 2, 3, 4, 5, 6, 1_000]) {
      const encoded = Buffer.alloc(size, 7).toString("base64");
      expect(base64DecodedByteLength(encoded)).toBe(size);
    }
  });
});

describe("writeConfinedFile", () => {
  test("creates private ancestors and a private file", async () => {
    const root = await createWorktree();
    const written = await writeConfinedFile(
      root,
      ".orkestrator/initial-prompt/batch/image.png",
      Buffer.from("A").toString("base64"),
    );

    expect(written).toBe(
      path.join(await fs.realpath(root), ".orkestrator/initial-prompt/batch/image.png"),
    );
    await expect(fs.readFile(written, "utf8")).resolves.toBe("A");
    expect((await fs.stat(written)).mode & 0o777).toBe(0o600);
    for (const directory of [
      ".orkestrator",
      ".orkestrator/initial-prompt",
      ".orkestrator/initial-prompt/batch",
    ]) {
      expect((await fs.stat(path.join(root, directory))).mode & 0o777).toBe(0o700);
    }
  });

  test("strips whitespace from the payload before decoding", async () => {
    const root = await createWorktree();
    const written = await writeConfinedFile(root, "notes/data.bin", "QUJD\nREVG Rw=\t=");
    await expect(fs.readFile(written, "utf8")).resolves.toBe("ABCDEFG");
  });

  test("accepts a pre-decoded buffer without re-validating it as base64", async () => {
    const root = await createWorktree();
    const written = await writeConfinedFile(root, "notes/data.bin", Buffer.from([0, 1, 255]));
    await expect(fs.readFile(written)).resolves.toEqual(Buffer.from([0, 1, 255]));
    await expect(
      writeConfinedFile(root, "notes/huge.bin", Buffer.alloc(MAX_WRITE_FILE_BYTES + 1)),
    ).rejects.toThrow("File payload exceeds");
  });

  test("honors a caller-supplied byte budget above the default cap", async () => {
    const root = await createWorktree();
    const customLimit = MAX_WRITE_FILE_BYTES + 2;
    const payload = Buffer.alloc(MAX_WRITE_FILE_BYTES + 1, 7);
    const written = await writeConfinedFile(root, "notes/large.bin", payload, {
      maxBytes: customLimit,
    });
    expect((await fs.stat(written)).size).toBe(payload.byteLength);
    await expect(
      writeConfinedFile(root, "notes/too-large.bin", Buffer.alloc(customLimit + 1), {
        maxBytes: customLimit,
      }),
    ).rejects.toThrow(`exceeds ${customLimit} bytes`);
  });

  test("applies a final mode before publishing the confined inode", async () => {
    const root = await createWorktree();
    const written = await writeConfinedFile(root, "notes/read-only.txt", Buffer.from("safe"), {
      fileMode: 0o444,
    });
    expect((await fs.stat(written)).mode & 0o777).toBe(0o444);
    await expect(
      writeConfinedFile(root, "notes/invalid-mode.txt", Buffer.from("x"), { fileMode: 0o1000 }),
    ).rejects.toThrow("Invalid confined file mode");
  });

  test("refuses to adopt an existing file unless the caller asked to overwrite", async () => {
    const root = await createWorktree();
    await fs.mkdir(path.join(root, "notes"), { recursive: true });
    await fs.writeFile(path.join(root, "notes/data.bin"), "planted");

    await expect(writeConfinedFile(root, "notes/data.bin", "QQ==")).rejects.toThrow(/EEXIST/);
    await expect(fs.readFile(path.join(root, "notes/data.bin"), "utf8")).resolves.toBe("planted");

    // The overwrite-intended path truncates rather than failing, and must not
    // leave any tail of the longer previous contents behind.
    const written = await writeConfinedFile(root, "notes/data.bin", "QQ==", { exclusive: false });
    await expect(fs.readFile(written, "utf8")).resolves.toBe("A");
  });

  test("rejects a symlinked ancestor and a regular file standing in for one", async () => {
    const root = await createWorktree();
    const external = await createWorktree();
    await fs.symlink(external, path.join(root, ".orkestrator"));
    await expect(writeConfinedFile(root, ".orkestrator/image.png", "QQ==")).rejects.toThrow(
      "symlink or non-directory ancestor",
    );
    expect(await fs.readdir(external)).toEqual([]);

    const fileRoot = await createWorktree();
    await fs.writeFile(path.join(fileRoot, ".orkestrator"), "not a directory");
    await expect(writeConfinedFile(fileRoot, ".orkestrator/image.png", "QQ==")).rejects.toThrow(
      "symlink or non-directory ancestor",
    );
  });

  test("does not truncate an external file when an overwrite parent is replaced", async () => {
    const root = await createWorktree();
    const external = await createWorktree();
    const displacedRoot = `${root}-displaced`;
    await fs.mkdir(path.join(root, "notes"));
    await fs.writeFile(path.join(root, "notes/data.bin"), "inside-original");
    await fs.mkdir(path.join(external, "notes"));
    await fs.writeFile(path.join(external, "notes/data.bin"), "outside-sentinel");

    const canonicalRoot = await fs.realpath(root);
    const realLstat = fs.lstat.bind(fs);
    let swapped = false;
    const lstatSpy = spyOn(fs, "lstat").mockImplementation((async (
      target: string,
      ...rest: unknown[]
    ) => {
      const stats = await realLstat(target as never, ...(rest as never[]));
      if (target === canonicalRoot && !swapped) {
        swapped = true;
        await fs.rename(root, displacedRoot);
        await fs.symlink(external, root);
      }
      return stats;
    }) as typeof fs.lstat);
    try {
      await expect(
        writeConfinedFile(root, "notes/data.bin", "bmV3", {
          exclusive: false,
        }),
      ).rejects.toThrow();
    } finally {
      lstatSpy.mockRestore();
    }
    await expect(fs.readFile(path.join(external, "notes/data.bin"), "utf8")).resolves.toBe(
      "outside-sentinel",
    );
    await expect(fs.readFile(path.join(displacedRoot, "notes/data.bin"), "utf8")).resolves.toBe(
      "inside-original",
    );
    await fs.rm(root, { force: true });
    await fs.rm(displacedRoot, { recursive: true, force: true });
  });

  test("reports a missing worktree instead of creating one", async () => {
    const root = await createWorktree();
    await expect(writeConfinedFile(path.join(root, "gone"), "a/b.png", "QQ==")).rejects.toThrow(
      /ENOENT/,
    );
  });

  test("accepts a pre-existing directory whose on-disk casing differs", async () => {
    const root = await createWorktree();
    if (!(await foldsCase(root))) return;
    // mkdir returns EEXIST, lstat reports a plain directory, and realpath
    // answers with the on-disk `.Orkestrator`. Comparing that string to the
    // requested `.orkestrator` would reject a directory that is not a symlink.
    await fs.mkdir(path.join(root, ".Orkestrator"));

    const written = await writeConfinedFile(root, ".orkestrator/image.png", "QQ==");
    await expect(fs.readFile(written, "utf8")).resolves.toBe("A");
    expect(await fs.readdir(path.join(root, ".Orkestrator"))).toEqual(["image.png"]);
  });

  test("validates the path before touching the filesystem", async () => {
    const root = await createWorktree();
    await expect(writeConfinedFile(root, "../escape.png", "QQ==")).rejects.toThrow(
      "parent directory traversal",
    );
    await expect(writeConfinedFile(root, "notes/truncated.png", "QUJ")).rejects.toThrow(
      "not valid base64",
    );
    expect(await fs.readdir(root)).toEqual([]);
  });

  test("writes an empty payload as a 0-byte file rather than rejecting it", async () => {
    // Clearing a file in the editor sends an empty payload; refusing it here
    // would make "select all, delete, save" fail.
    const root = await createWorktree();
    const written = await writeConfinedFile(root, "notes/empty.txt", "", {
      exclusive: false,
    });
    await expect(fs.readFile(written, "utf8")).resolves.toBe("");
  });

  /** Parent validation failures are driven at the syscall boundary; the actual
   * ancestor swap above exercises the pinned-cwd helper end to end. */
  describe("replacement races", () => {
    test("removes an exclusive write when its pinned destination is renamed", async () => {
      const root = await createWorktree();
      const destination = path.join(root, "notes");
      const renamedDestination = path.join(root, "notes-renamed");
      await fs.mkdir(destination);

      await expect(
        writeConfinedFile(root, "notes/data.bin", "QQ==", {
          createAncestors: false,
          testHooks: {
            afterDirectoriesOpened: async () => {
              await fs.rename(destination, renamedDestination);
            },
          },
        }),
      ).rejects.toThrow("ESTALE_DIRECTORY");
      await expect(fs.stat(path.join(renamedDestination, "data.bin"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(fs.stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
    });

    test("atomically replaces a final symlink entry without following it", async () => {
      const root = await createWorktree();
      const external = path.join(await createWorktree(), "external.txt");
      await fs.writeFile(external, "outside-sentinel");
      await fs.mkdir(path.join(root, "notes"));
      await fs.symlink(external, path.join(root, "notes/image.png"));
      await expect(
        writeConfinedFile(root, "notes/image.png", "QQ==", {
          exclusive: false,
        }),
      ).resolves.toBe(path.join(await fs.realpath(root), "notes/image.png"));
      await expect(fs.readFile(external, "utf8")).resolves.toBe("outside-sentinel");
      await expect(fs.readFile(path.join(root, "notes/image.png"), "utf8")).resolves.toBe("A");
    });
  });
});

describe("removeConfinedDirectory", () => {
  test("does not settle cancellation until the helper's exit is delivered", async () => {
    const root = await createWorktree();
    await fs.mkdir(path.join(root, "tree"));
    const controller = new AbortController();
    const realSpawn = childProcess.spawn;
    let releaseExit = () => {};
    let exitSignal: unknown;
    let sawExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      sawExit = resolve;
    });
    const spawnSpy = spyOn(childProcess, "spawn").mockImplementation(((
      ...args: Parameters<typeof childProcess.spawn>
    ) => {
      const child = realSpawn(...args);
      const emit = child.emit.bind(child);
      child.emit = ((...emitArgs: Parameters<typeof child.emit>) => {
        const [event, ...eventArgs] = emitArgs;
        if (event !== "exit") return emit(event, ...eventArgs);
        exitSignal = eventArgs[1];
        releaseExit = () => {
          emit(event, ...eventArgs);
        };
        sawExit();
        return true;
      }) as typeof child.emit;
      return child;
    }) as typeof childProcess.spawn);
    // Abort after the production caller registers its kill handler.
    const register = controller.signal.addEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((
      ...args: Parameters<AbortSignal["addEventListener"]>
    ) => {
      register(...args);
      queueMicrotask(() => controller.abort());
    }) as AbortSignal["addEventListener"];
    let settled = false;
    const removal = removeConfinedDirectory(root, "tree", undefined, { signal: controller.signal })
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    try {
      await exited;
      // Flush an immediate abort rejection as well as the real SIGKILL exit.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(exitSignal).toBe("SIGKILL");
      expect(settled).toBe(false);
      releaseExit();
      expect(((await removal) as Error).message).toBe("Confined directory cleanup stopped");
      expect(settled).toBe(true);
    } finally {
      releaseExit();
      await removal;
      spawnSpy.mockRestore();
    }
  });

  test("a signal stops the removal, and it settles only after the helper has exited", async () => {
    const root = await createWorktree();
    await fs.mkdir(path.join(root, "tree/nested"), { recursive: true });
    await fs.writeFile(path.join(root, "tree/nested/file"), "kept");

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      removeConfinedDirectory(root, "tree", undefined, { signal: aborted.signal }),
    ).rejects.toThrow("Confined directory cleanup stopped");

    // Aborted the moment the helper is spawned: it is killed before it removes
    // anything. Aborting from the listener registration, rather than a timer,
    // keeps a loaded host from letting the helper finish first.
    const late = new AbortController();
    const register = late.signal.addEventListener.bind(late.signal);
    late.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
      register(...args);
      queueMicrotask(() => late.abort());
    }) as AbortSignal["addEventListener"];
    const removal = removeConfinedDirectory(root, "tree", undefined, { signal: late.signal });
    await expect(removal).rejects.toThrow("Confined directory cleanup stopped");
    await expect(fs.readFile(path.join(root, "tree/nested/file"), "utf8")).resolves.toBe("kept");

    // A signal that never fires changes nothing.
    await removeConfinedDirectory(root, "tree", undefined, {
      signal: new AbortController().signal,
    });
    await expect(fs.stat(path.join(root, "tree"))).rejects.toThrow();
  });

  test("does not remove through a root replacement race", async () => {
    const root = await createWorktree();
    const external = await createWorktree();
    const displaced = `${root}-displaced`;
    await fs.mkdir(path.join(root, "batches/mine"), { recursive: true });
    await fs.writeFile(path.join(root, "batches/mine/inside"), "inside");
    await fs.mkdir(path.join(external, "batches/mine"), { recursive: true });
    await fs.writeFile(path.join(external, "batches/mine/sentinel"), "outside");
    const canonicalRoot = await fs.realpath(root);
    const realLstat = fs.lstat.bind(fs);
    let swapped = false;
    const spy = spyOn(fs, "lstat").mockImplementation((async (
      target: string,
      ...rest: unknown[]
    ) => {
      const stats = await realLstat(target as never, ...(rest as never[]));
      if (target === canonicalRoot && !swapped) {
        swapped = true;
        await fs.rename(root, displaced);
        await fs.symlink(external, root);
      }
      return stats;
    }) as typeof fs.lstat);
    try {
      await expect(removeConfinedDirectory(root, "batches/mine")).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    await expect(fs.readFile(path.join(external, "batches/mine/sentinel"), "utf8")).resolves.toBe(
      "outside",
    );
    await expect(fs.readFile(path.join(displaced, "batches/mine/inside"), "utf8")).resolves.toBe(
      "inside",
    );
    await fs.rm(root, { force: true });
    await fs.rm(displaced, { recursive: true, force: true });
  });
});

/** Root ignores permission bits, so nothing here would be denied. Named in the skipped test. */
const isAdministrator = process.getuid?.() === 0;
const deniedTest = test.skipIf(isAdministrator);
const deniedName = (name: string) =>
  isAdministrator ? `${name} (skipped: an administrator is never denied)` : name;

describe("removeConfinedDirectory with blocked folders", () => {
  const realExecPath = process.execPath;
  const locked: string[] = [];

  /** Locks a folder and unlocks it after the test, whatever the test left. */
  async function lock(directory: string, mode: number): Promise<void> {
    locked.push(directory);
    await fs.chmod(directory, mode);
  }

  // Outermost first: a folder is reachable only once those above it are open.
  afterEach(async () => {
    process.execPath = realExecPath;
    for (const directory of locked.splice(0).sort((a, b) => a.length - b.length)) {
      await fs.chmod(directory, 0o700).catch(() => undefined);
    }
  });

  async function exists(target: string): Promise<boolean> {
    return fs.lstat(target).then(
      () => true,
      () => false,
    );
  }

  const modeOf = async (target: string) => (await fs.stat(target)).mode & 0o777;

  for (const mode of [0o555, 0o500, 0o600, 0o400, 0o200, 0o100, 0]) {
    deniedTest(
      deniedName(`removes folders of mode ${mode.toString(8).padStart(3, "0")} at every depth`),
      async () => {
        const root = await createWorktree();
        const levels = ["tree", "tree/a", "tree/a/b", "tree/a/b/c"].map((level) =>
          path.join(root, level),
        );
        await fs.mkdir(levels.at(-1)!, { recursive: true });
        for (const level of levels) {
          await fs.writeFile(path.join(level, "file"), "x");
          await fs.mkdir(path.join(level, "sibling"));
          await fs.writeFile(path.join(level, "sibling/read-only"), "x", { mode: 0o400 });
        }
        for (const level of levels.toReversed()) {
          await lock(path.join(level, "sibling"), mode);
          await lock(level, mode);
        }
        await removeConfinedDirectory(root, "tree");
        expect(await fs.readdir(root)).toEqual([]);
      },
    );
  }

  deniedTest(
    deniedName("leaves what a link or a hard link inside points to unchanged"),
    async () => {
      const root = await createWorktree();
      const outside = await createWorktree();
      await fs.mkdir(path.join(outside, "folder"));
      await fs.writeFile(path.join(outside, "folder/kept"), "kept");
      await fs.writeFile(path.join(outside, "shared"), "shared", { mode: 0o440 });
      const inside = path.join(root, "tree/inside");
      await fs.mkdir(inside, { recursive: true });
      await fs.symlink(path.join(outside, "folder"), path.join(inside, "link"));
      await fs.symlink(path.join(outside, "shared"), path.join(inside, "file-link"));
      await fs.link(path.join(outside, "shared"), path.join(inside, "hard-link"));
      await lock(path.join(outside, "folder"), 0o555);
      await lock(inside, 0o500);

      await removeConfinedDirectory(root, "tree");

      expect(await exists(path.join(root, "tree"))).toBe(false);
      expect(await modeOf(path.join(outside, "folder"))).toBe(0o555);
      expect(await fs.readFile(path.join(outside, "folder/kept"), "utf8")).toBe("kept");
      expect(await modeOf(path.join(outside, "shared"))).toBe(0o440);
      expect(await fs.readFile(path.join(outside, "shared"), "utf8")).toBe("shared");
    },
  );

  deniedTest(
    deniedName("reports a code and no path when the folder above may not be changed"),
    async () => {
      const root = await createWorktree();
      await fs.mkdir(path.join(root, "parent/private-name"), { recursive: true });
      await lock(path.join(root, "parent"), 0o555);
      const error = await removeConfinedDirectory(root, "parent/private-name").then(
        () => null,
        (failure: Error & { code?: string }) => failure,
      );
      expect(error?.code).toBe("EACCES");
      expect(error?.message).toBe("Confined directory cleanup failed (EACCES)");
      // Only the tree being removed is ever opened up, never what holds it.
      expect(await modeOf(path.join(root, "parent"))).toBe(0o555);
    },
  );

  deniedTest(deniedName("does not read a folder it may not search as already gone"), async () => {
    const root = await createWorktree();
    await fs.mkdir(path.join(root, "parent/tree"), { recursive: true });
    await lock(path.join(root, "parent"), 0o600);
    await expect(removeConfinedDirectory(root, "parent/tree")).rejects.toMatchObject({
      code: "EACCES",
    });
  });

  /** Runs the real helper with each `body` inserted before its `marker`, to act inside a race. */
  async function instrumentHelper(
    ...insertions: ReadonlyArray<readonly [marker: string, body: string]>
  ): Promise<void> {
    const wrapper = path.join(await createWorktree(), "race-helper");
    await fs.writeFile(
      wrapper,
      `#!${realExecPath}
const args = process.argv.slice(2);
for (const [marker, body] of ${JSON.stringify(insertions)}) {
  if (!args[1].includes(marker)) process.exit(88);
  args[1] = args[1].replace(marker, (found) => body + found);
}
process.exit(Bun.spawnSync([${JSON.stringify(realExecPath)}, ...args], { stdio: ["ignore", "inherit", "inherit"] }).exitCode);
`,
      { mode: 0o755 },
    );
    process.execPath = wrapper;
  }

  const quoted = (value: string) => JSON.stringify(value);
  /** Where the walk has read a folder's name, and has yet to look at it again. */
  const BEFORE_LOOKUP = "const found = find(name);";
  const BEFORE_RESTORE = "if ((found.mode & 0o700) !== 0o700)";
  const BEFORE_ENTRY = "changeFolder(name);";
  /** In the folder, before it is known to be still inside the target. */
  const AFTER_ENTRY = "if (mountHere() !== mount)";
  const BEFORE_LISTING = "for (const child of";
  const BEFORE_RMDIR = "const now = find(name);";
  const FIRST_REMOVAL = "if (onLinux()) fs.rmSync(target";

  for (const [when, marker] of [
    ["before it is looked at again", BEFORE_LOOKUP],
    ["before its permissions are restored", BEFORE_RESTORE],
    ["before it is entered", BEFORE_ENTRY],
  ] as const) {
    for (const swapped of ["link", "folder"]) {
      deniedTest(deniedName(`never changes a ${swapped} swapped in ${when}`), async () => {
        const root = await createWorktree();
        const outside = path.join(await createWorktree(), "outside");
        await fs.mkdir(path.join(outside, "nested"), { recursive: true });
        await fs.writeFile(path.join(outside, "nested/kept"), "kept");
        const inside = path.join(root, "tree/inside");
        // The same parent: a folder without write access cannot move to another one.
        const moved = path.join(root, "tree/moved");
        await fs.mkdir(inside, { recursive: true });
        await fs.writeFile(path.join(inside, "file"), "x");
        await lock(path.join(outside, "nested"), 0o500);
        if (swapped === "link") await lock(outside, 0o500);
        await lock(inside, 0o500);
        locked.push(moved, path.join(inside, "nested"));
        const swap = swapped === "link" ? "symlinkSync" : "renameSync";
        await instrumentHelper([
          marker,
          `if (String(name) === "inside") { fs.renameSync(${quoted(inside)}, ${quoted(moved)}); fs.${swap}(${quoted(outside)}, ${quoted(inside)}); }`,
        ]);

        await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
          code: "PATH_REPLACED",
        });

        expect((await fs.lstat(inside)).isSymbolicLink()).toBe(swapped === "link");
        if (swapped === "link") expect(await modeOf(outside)).toBe(0o500);
        expect(await modeOf(path.join(inside, "nested"))).toBe(0o500);
        expect(await fs.readFile(path.join(inside, "nested/kept"), "utf8")).toBe("kept");
      });
    }
  }

  /** Makes the helper take its macOS path; `process.platform` is read when it runs. */
  const AS_MACOS = 'Object.defineProperty(process, "platform", { value: "darwin" });';
  /** Resolves `/.vol/<device>/<inode>` among the names beside it, as macOS does. */
  const WITH_VOLFS = `const chmod = fs.chmodSync; fs.chmodSync = (target, mode) => {
    const [, volume, dev, ino] = target.split("/");
    if (volume !== ".vol") throw new Error("changed by name");
    const name = fs.readdirSync(".").find((entry) => { const at = fs.lstatSync(entry); return String(at.dev) === dev && String(at.ino) === ino; });
    if (!name) throw Object.assign(new Error(), { code: "ENOENT" });
    chmod(name, mode);
  };`;
  /** Stands in for a system from the start, before the helper has done anything. */
  const standIn = (body: string) => ["const same = ", body] as const;
  const asMacos = (...insertions: ReadonlyArray<readonly [marker: string, body: string]>) =>
    instrumentHelper(standIn(AS_MACOS), ...insertions);

  for (const [platform, stand, mode] of [
    ["this platform", "", 0o500],
    ["macOS", AS_MACOS, 0o500],
    ["macOS, for a folder that cannot be read", AS_MACOS + WITH_VOLFS, 0],
  ] as const) {
    deniedTest(
      deniedName(`never changes a hard link or a real folder swapped in, on ${platform}`),
      async () => {
        for (const swapped of ["file", "folder"]) {
          const root = await createWorktree();
          const outside = await createWorktree();
          const shared = path.join(outside, "shared");
          const folder = path.join(outside, "folder");
          await fs.writeFile(shared, "shared", { mode: 0o440 });
          await fs.mkdir(folder);
          await fs.writeFile(path.join(folder, "kept"), "kept");
          const inside = path.join(root, "tree/inside");
          const moved = path.join(root, "tree/moved");
          await fs.mkdir(inside, { recursive: true });
          await fs.writeFile(path.join(inside, "file"), "x");
          await lock(inside, mode);
          locked.push(moved);
          // A locked folder cannot move to another parent, so it is locked on arrival.
          const swap =
            swapped === "file"
              ? `fs.linkSync(${quoted(shared)}, ${quoted(inside)});`
              : `fs.renameSync(${quoted(folder)}, ${quoted(inside)}); const arrived = fs.openSync(${quoted(inside)}, "r"); fs.fchmodSync(arrived, 0o500); fs.closeSync(arrived);`;
          await instrumentHelper(standIn(stand), [
            BEFORE_RESTORE,
            `if (String(name) === "inside") { fs.renameSync(${quoted(inside)}, ${quoted(moved)}); ${swap} }`,
          ]);

          await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
            code: "PATH_REPLACED",
          });

          expect(await modeOf(shared)).toBe(0o440);
          if (swapped === "folder") {
            expect(await modeOf(inside)).toBe(0o500);
            expect(await fs.readFile(path.join(inside, "kept"), "utf8")).toBe("kept");
          }
          process.execPath = realExecPath;
        }
      },
    );

    deniedTest(deniedName(`opens up a blocked folder on ${platform}`), async () => {
      const root = await createWorktree();
      const inside = path.join(root, "tree/inside");
      await fs.mkdir(inside, { recursive: true });
      await fs.writeFile(path.join(inside, "file"), "x");
      await lock(inside, mode);
      await instrumentHelper(standIn(stand));
      await removeConfinedDirectory(root, "tree");
      expect(await fs.readdir(root)).toEqual([]);
    });
  }

  deniedTest(
    deniedName("never changes a folder that took the target's place after the first removal"),
    async () => {
      const root = await createWorktree();
      const target = path.join(root, "tree");
      const other = path.join(root, "other");
      const moved = path.join(root, "moved");
      for (const directory of [target, other]) {
        await fs.mkdir(path.join(directory, "nested"), { recursive: true });
        await fs.writeFile(path.join(directory, "nested/kept"), "kept");
        await lock(path.join(directory, "nested"), 0o500);
        await lock(directory, 0o500);
      }
      locked.push(moved, path.join(moved, "nested"));
      await instrumentHelper([
        "const seen = restoreOwnerAccess",
        `fs.renameSync(${quoted(target)}, ${quoted(moved)}); fs.renameSync(${quoted(other)}, ${quoted(target)});`,
      ]);

      await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
        code: "PATH_REPLACED",
      });

      for (const directory of [target, moved]) {
        expect(await modeOf(directory)).toBe(0o500);
        expect(await modeOf(path.join(directory, "nested"))).toBe(0o500);
      }
      expect(await fs.readFile(path.join(target, "nested/kept"), "utf8")).toBe("kept");
    },
  );

  deniedTest(
    deniedName("removes nothing from a folder swapped in after permissions were restored"),
    async () => {
      const root = await createWorktree();
      const outside = path.join(await createWorktree(), "outside");
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, "kept"), "kept");
      await fs.chmod(outside, 0o750);
      const inside = path.join(root, "tree/inside");
      const moved = path.join(root, "moved");
      await fs.mkdir(inside, { recursive: true });
      await fs.writeFile(path.join(inside, "file"), "x");
      await lock(inside, 0o500);
      locked.push(moved);
      await instrumentHelper([
        "removeEach(target, final, seen)",
        `fs.renameSync(${quoted(inside)}, ${quoted(moved)}); fs.renameSync(${quoted(outside)}, ${quoted(inside)});`,
      ]);

      await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
        code: "PATH_REPLACED",
      });

      expect(await fs.readFile(path.join(inside, "kept"), "utf8")).toBe("kept");
      expect(await modeOf(inside)).toBe(0o750);
      expect(await fs.readFile(path.join(moved, "file"), "utf8")).toBe("x");
    },
  );

  // No test can own a folder as another user or mount a filesystem, so these
  // stand in for what the kernel answers.
  deniedTest(
    deniedName("stops when a folder's permissions may not be restored, as another user's"),
    async () => {
      const root = await createWorktree();
      await fs.mkdir(path.join(root, "tree/inside"), { recursive: true });
      await fs.writeFile(path.join(root, "tree/inside/file"), "x");
      await lock(path.join(root, "tree/inside"), 0o555);
      await instrumentHelper([
        "if (!onLinux() && (found.mode",
        'throw Object.assign(new Error(), { code: "EPERM" });',
      ]);
      await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({ code: "EPERM" });
      expect(await modeOf(path.join(root, "tree/inside"))).toBe(0o555);
    },
  );

  const ON_ANOTHER_DEVICE = [
    "if (found.dev !== parent.dev)",
    'if (String(name) === "mounted") found.dev += 1;',
  ] as const;

  deniedTest(
    deniedName("removes nothing from another filesystem that a blocked folder was hiding"),
    async () => {
      const root = await createWorktree();
      const hiding = path.join(root, "tree/hiding");
      const mounted = path.join(hiding, "mounted");
      await fs.mkdir(path.join(mounted, "locked"), { recursive: true });
      // Writable, so only the helper's own refusal keeps what is in it.
      await fs.writeFile(path.join(mounted, "kept"), "kept");
      await fs.chmod(mounted, 0o755);
      await lock(path.join(mounted, "locked"), 0o555);
      await lock(hiding, 0);
      await instrumentHelper(ON_ANOTHER_DEVICE);
      await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({ code: "EBUSY" });
      expect(await fs.readFile(path.join(mounted, "kept"), "utf8")).toBe("kept");
      expect(await modeOf(mounted)).toBe(0o755);
      expect(await modeOf(path.join(mounted, "locked"))).toBe(0o555);
    },
  );

  test("macOS: removes nothing from another filesystem in an ordinary tree", async () => {
    const root = await createWorktree();
    const mounted = path.join(root, "tree/mounted");
    await fs.mkdir(mounted, { recursive: true });
    await fs.writeFile(path.join(mounted, "kept"), "kept");
    await fs.chmod(mounted, 0o755);
    // The recursive removal would empty it before failing on the mount point.
    await instrumentHelper(
      standIn(`${AS_MACOS} fs.rmSync = () => process.exit(89);`),
      ON_ANOTHER_DEVICE,
    );
    await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({ code: "EBUSY" });
    expect(await fs.readFile(path.join(mounted, "kept"), "utf8")).toBe("kept");
    expect(await modeOf(mounted)).toBe(0o755);
  });

  /** Where a folder on the way to the target has been entered and is compared with the root. */
  const ON_THE_WAY = "if (onLinux() ? mountHere() !== rootMount";

  test("macOS: removes nothing from a filesystem the target itself is on", async () => {
    const root = await createWorktree();
    const run = path.join(root, "above/mounted/run");
    await fs.mkdir(run, { recursive: true });
    await fs.writeFile(path.join(run, "kept"), "kept");
    await asMacos([ON_THE_WAY, 'if (segment === "mounted") stat.dev += 1;']);
    await expect(removeConfinedDirectory(root, "above/mounted/run")).rejects.toMatchObject({
      code: "EBUSY",
    });
    expect(await fs.readFile(path.join(run, "kept"), "utf8")).toBe("kept");
    // There is nothing to refuse for a target that is not there.
    await removeConfinedDirectory(root, "above/mounted/gone");
  });

  const linuxTest = test.skipIf(process.platform !== "linux");
  const linuxDeniedTest = test.skipIf(process.platform !== "linux" || isAdministrator);
  /** Answers Linux's mount list with one mount, on the same device as the rest. */
  const mountedAt = (point: string) =>
    `const read = fs.readFileSync; fs.readFileSync = (file, ...rest) => file === "/proc/self/mountinfo" ? ${quoted(
      `36 25 0:31 /source ${point.replaceAll(" ", "\\040")} rw - btrfs /dev/sda rw\n`,
    )} : read(file, ...rest);`;

  linuxTest(
    "removes nothing while something is mounted inside, on the same device too",
    async () => {
      const root = await createWorktree();
      const mounted = path.join(root, "tree/mounted here");
      await fs.mkdir(mounted, { recursive: true });
      await fs.writeFile(path.join(mounted, "kept"), "kept");
      await fs.writeFile(path.join(root, "tree/file"), "x");
      await instrumentHelper(standIn(mountedAt(mounted)));
      await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({ code: "EBUSY" });
      expect(await fs.readFile(path.join(mounted, "kept"), "utf8")).toBe("kept");
      expect(await exists(path.join(root, "tree/file"))).toBe(true);

      // A mount beside the tree is none of its business.
      process.execPath = realExecPath;
      await instrumentHelper(standIn(mountedAt(path.join(root, "tree-beside"))));
      await removeConfinedDirectory(root, "tree");
      expect(await exists(path.join(root, "tree"))).toBe(false);
    },
  );

  linuxTest(
    "removes nothing from a mount the target itself is on, same device or not",
    async () => {
      const root = await fs.realpath(await createWorktree());
      const mounted = path.join(root, "above/mounted");
      await fs.mkdir(path.join(mounted, "run"), { recursive: true });
      await fs.writeFile(path.join(mounted, "run/kept"), "kept");
      await instrumentHelper(
        standIn(
          `const read = fs.readFileSync; fs.readFileSync = (file, ...rest) => file.startsWith("/proc/self/fdinfo/") && fs.readlinkSync(file.replace("fdinfo", "fd")) === ${quoted(mounted)} ? "mnt_id:\\t0\\n" : read(file, ...rest);`,
        ),
      );
      await expect(removeConfinedDirectory(root, "above/mounted/run")).rejects.toMatchObject({
        code: "EBUSY",
      });
      expect(await fs.readFile(path.join(mounted, "run/kept"), "utf8")).toBe("kept");
      await removeConfinedDirectory(root, "above/mounted/gone");
    },
  );

  for (const [what, marker, body] of [
    [
      "the mount list names",
      'if (!["EACCES", "EPERM", "ENAMETOOLONG"]',
      (mounted: string) => mountedAt(mounted),
    ],
    [
      "only its own handle tells",
      "const seen = restoreOwnerAccess",
      (mounted: string) =>
        `const read = fs.readFileSync; fs.readFileSync = (file, ...rest) => file.startsWith("/proc/self/fdinfo/") && fs.readlinkSync(file.replace("fdinfo", "fd")) === ${quoted(mounted)} ? "mnt_id:\\t0\\n" : read(file, ...rest);`,
    ],
  ] as const) {
    linuxDeniedTest(
      deniedName(`changes no permission in a mount made after the first removal, which ${what}`),
      async () => {
        const root = await fs.realpath(await createWorktree());
        const mounted = path.join(root, "tree/mounted");
        const nested = path.join(mounted, "nested");
        await fs.mkdir(nested, { recursive: true });
        await fs.writeFile(path.join(nested, "kept"), "kept");
        await lock(nested, 0o500);
        await lock(mounted, 0o500);
        await instrumentHelper([marker, body(mounted)]);
        await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
          code: "EBUSY",
        });
        expect(await modeOf(mounted)).toBe(0o500);
        expect(await modeOf(nested)).toBe(0o500);
        expect(await fs.readFile(path.join(nested, "kept"), "utf8")).toBe("kept");
      },
    );
  }

  /** `tree/a/b` with a file in each folder. */
  async function createTree(root: string): Promise<string[]> {
    const levels = ["tree", "tree/a", "tree/a/b"].map((level) => path.join(root, level));
    await fs.mkdir(levels.at(-1)!, { recursive: true });
    for (const level of levels) await fs.writeFile(path.join(level, "file"), "x");
    return levels;
  }

  for (const [when, marker] of [
    ["before it is listed", AFTER_ENTRY],
    ["before anything in it is removed", BEFORE_LISTING],
  ] as const) {
    test(`removes nothing from a folder moved out of the target ${when}`, async () => {
      const root = await createWorktree();
      const outside = path.join(await createWorktree(), "outside");
      const [, folder] = await createTree(root);
      await asMacos([
        marker,
        `if (String(name) === "a") { fs.renameSync(${quoted(folder!)}, ${quoted(outside)}); fs.writeFileSync(${quoted(path.join(outside, "sentinel"))}, "kept"); }`,
      ]);
      await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
        code: "PATH_REPLACED",
      });
      expect((await fs.readdir(outside)).toSorted()).toEqual(["b", "file", "sentinel"]);
      expect(await fs.readFile(path.join(outside, "sentinel"), "utf8")).toBe("kept");
      expect(await fs.readFile(path.join(outside, "b/file"), "utf8")).toBe("x");
    });
  }

  deniedTest(
    deniedName("changes no permission in a folder moved out of the target, and removes none of it"),
    async () => {
      const root = await createWorktree();
      const outside = path.join(await createWorktree(), "outside");
      const [, folder, inner] = await createTree(root);
      await lock(inner!, 0o500);
      locked.push(path.join(outside, "b"));
      await instrumentHelper([
        BEFORE_LISTING,
        `if (String(name) === "a") fs.renameSync(${quoted(folder!)}, ${quoted(outside)});`,
      ]);
      await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
        code: "PATH_REPLACED",
      });
      expect(await modeOf(path.join(outside, "b"))).toBe(0o500);
      expect(await fs.readFile(path.join(outside, "b/file"), "utf8")).toBe("x");
    },
  );

  for (const emptied of ["tree", "tree/a/b"]) {
    for (const [what, body] of [
      ["replaced by an empty folder", "fs.mkdirSync(name);"],
      ["renamed", ""],
    ] as const) {
      test(`says replaced when the emptied ${emptied} was ${what}`, async () => {
        const root = await createWorktree();
        await createTree(root);
        const folder = path.join(root, emptied);
        const moved = path.join(root, "moved");
        await asMacos([
          BEFORE_RMDIR,
          `if (String(name) === ${quoted(path.basename(emptied))}) { fs.renameSync(name, ${quoted(moved)}); ${body} }`,
        ]);
        await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
          code: "PATH_REPLACED",
        });
        expect(await exists(moved)).toBe(true);
        expect(await exists(folder)).toBe(body !== "");
      });
    }
  }

  for (const [mode, volfs] of [
    [0o500, ""],
    [0o400, ""],
    [0o300, WITH_VOLFS],
    [0, WITH_VOLFS],
  ] as const) {
    deniedTest(
      deniedName(`macOS: removes a blocked folder of mode ${mode.toString(8).padStart(3, "0")}`),
      async () => {
        const root = await createWorktree();
        const outside = await createWorktree();
        await fs.writeFile(path.join(outside, "kept"), "kept", { mode: 0o440 });
        await lock(outside, 0o500);
        const [, , blocked] = await createTree(root);
        await fs.symlink(outside, path.join(blocked!, "link"));
        await fs.link(path.join(outside, "kept"), path.join(blocked!, "hard-link"));
        await lock(blocked!, mode);
        await instrumentHelper(standIn(AS_MACOS + volfs));

        await removeConfinedDirectory(root, "tree");

        expect(await fs.readdir(root)).toEqual([]);
        expect(await modeOf(outside)).toBe(0o500);
        expect(await modeOf(path.join(outside, "kept"))).toBe(0o440);
        expect(await fs.readFile(path.join(outside, "kept"), "utf8")).toBe("kept");
      },
    );
  }

  test("macOS: removes a tree with nothing blocked in it and changes no permission", async () => {
    const root = await createWorktree();
    await createTree(root);
    await fs.writeFile(path.join(root, "beside"), "kept");
    await instrumentHelper(
      standIn(`${AS_MACOS} fs.chmodSync = fs.fchmodSync = () => process.exit(89);`),
    );
    await removeConfinedDirectory(root, "tree");
    expect(await fs.readdir(root)).toEqual(["beside"]);
  });

  /** Runs `body` before the removal of the folder `b`, once it has been emptied. */
  const beforeRemovingB = (body: string) =>
    `const rmdir = fs.rmdirSync; fs.rmdirSync = (name) => { if (String(name) === "b") { ${body} } rmdir(name); };`;

  test("macOS: says not empty when something was added to a folder it had emptied", async () => {
    const root = await createWorktree();
    const [, , inner] = await createTree(root);
    await instrumentHelper(
      standIn(AS_MACOS + beforeRemovingB('fs.writeFileSync("b/added", "x");')),
    );
    await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
      code: "ENOTEMPTY",
      message: "Confined directory cleanup failed (ENOTEMPTY)",
    });
    expect(await fs.readdir(inner!)).toEqual(["added"]);
  });

  test("macOS: goes back into a folder until the files stop coming", async () => {
    const root = await createWorktree();
    await createTree(root);
    await instrumentHelper(
      standIn(
        `${AS_MACOS} let added = 0; ${beforeRemovingB('if (added++ < 20) { fs.mkdirSync("b/new" + added); fs.writeFileSync("b/new" + added + "/file", "x"); }')}`,
      ),
    );
    await removeConfinedDirectory(root, "tree");
    expect(await fs.readdir(root)).toEqual([]);
  });

  for (const [what, clock, removals] of [
    ["a fixed number of times", "performance.now = () => 0;", 501],
    ["for a fixed time", "let clock = 0; performance.now = () => (clock += 2_000);", 4],
  ] as const) {
    test(`macOS: goes back into a folder that never stays empty only ${what}`, async () => {
      const root = await createWorktree();
      const tried = path.join(await createWorktree(), "tried");
      const [, , inner] = await createTree(root);
      await instrumentHelper(
        standIn(
          `${AS_MACOS} ${clock} ${beforeRemovingB(`fs.writeFileSync("b/added", "x"); fs.appendFileSync(${quoted(tried)}, ".");`)}`,
        ),
      );
      await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
        code: "ENOTEMPTY",
      });
      expect((await fs.readFile(tried, "utf8")).length).toBe(removals);
      expect(await fs.readdir(inner!)).toEqual(["added"]);
    });
  }

  // Each folder stays within its own limits here; only those of the whole removal end it.
  for (const [what, clock, folders, each, removals] of [
    ["number of times", "performance.now = () => 0;", 2, 300, 501],
    ["time", "let clock = 0; performance.now = () => (clock += 2_000);", 10, 2, 9],
  ] as const) {
    test(`macOS: every folder together is gone back into only a fixed ${what}`, async () => {
      const root = await createWorktree();
      const tried = path.join(await createWorktree(), "tried");
      for (let index = 0; index < folders; index += 1) {
        await fs.mkdir(path.join(root, `tree/busy${index}`), { recursive: true });
      }
      await instrumentHelper(
        standIn(
          `${AS_MACOS} ${clock} const added = {}; const rmdir = fs.rmdirSync; fs.rmdirSync = (name) => { const at = String(name); if (at.startsWith("busy") && (added[at] = (added[at] ?? 0) + 1) <= ${each}) { fs.writeFileSync(at + "/added", "x"); fs.appendFileSync(${quoted(tried)}, "."); } rmdir(name); };`,
        ),
      );
      await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
        code: "ENOTEMPTY",
      });
      expect((await fs.readFile(tried, "utf8")).length).toBe(removals);
    });
  }

  for (const [what, code, body] of [
    [
      "a folder that took its place",
      "PATH_REPLACED",
      (outside: string, moved: string) =>
        `fs.renameSync(name, ${quoted(moved)}); fs.renameSync(${quoted(outside)}, name);`,
    ],
    [
      "a link that took its place",
      "PATH_REPLACED",
      (outside: string, moved: string) =>
        `fs.renameSync(name, ${quoted(moved)}); fs.symlinkSync(${quoted(outside)}, name);`,
    ],
    [
      "another filesystem mounted there since",
      "EBUSY",
      (outside: string) =>
        `fs.renameSync(${quoted(outside)}, "b/mounted"); const find = fs.lstatSync; fs.lstatSync = (at) => { const stat = find(at); if (String(at) === "mounted") stat.dev += 1; return stat; };`,
    ],
  ] as const) {
    test(`macOS: going back into a folder removes nothing from ${what}`, async () => {
      const root = await createWorktree();
      const holder = await createWorktree();
      const outside = path.join(holder, "outside");
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, "kept"), "kept");
      const [, , inner] = await createTree(root);
      // The folder is not empty the first time, and changes before it is entered again.
      await instrumentHelper(
        standIn(
          `${AS_MACOS} const rmdir = fs.rmdirSync; fs.rmdirSync = (name) => { if (String(name) !== "b") return rmdir(name); fs.writeFileSync("b/added", "x"); try { rmdir(name); } catch (error) { ${body(outside, path.join(root, "moved"))} throw error; } };`,
        ),
      );
      await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({ code });
      const kept = code === "EBUSY" ? path.join(inner!, "mounted/kept") : path.join(inner!, "kept");
      expect(await fs.readFile(kept, "utf8")).toBe("kept");
    });
  }

  // An access list or an immutable flag leaves the mode as it is and refuses the
  // entry itself. Neither can be set here, so these answer as the system does.
  for (const [what, code, stand] of [
    [
      "a file an access list protects",
      "EACCES",
      (inner: string) =>
        `const unlink = fs.unlinkSync; fs.unlinkSync = (name) => { if (fs.statSync(".").ino === fs.statSync(${quoted(inner)}).ino) throw Object.assign(new Error(), { code: "EACCES" }); unlink(name); };`,
    ],
    [
      "an immutable folder",
      "EPERM",
      () => beforeRemovingB('throw Object.assign(new Error(), { code: "EPERM" });'),
    ],
  ] as const) {
    test(`macOS: says ${code} for ${what}, not that the folder was not empty`, async () => {
      const root = await createWorktree();
      const [, , inner] = await createTree(root);
      await instrumentHelper(standIn(AS_MACOS + stand(inner!)));
      await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({ code });
      expect(await exists(inner!)).toBe(true);
    });
  }

  deniedTest(
    deniedName("macOS: says permission was denied when the folder above refuses"),
    async () => {
      const root = await createWorktree();
      await fs.mkdir(path.join(root, "parent/tree"), { recursive: true });
      await lock(path.join(root, "parent"), 0o555);
      await asMacos();
      await expect(removeConfinedDirectory(root, "parent/tree")).rejects.toMatchObject({
        code: "EACCES",
      });
      expect(await modeOf(path.join(root, "parent"))).toBe(0o555);
    },
  );

  /** `tree`, deeper than the longest path the system accepts, with `mode` on its last folder. */
  async function createDeepTree(root: string, mode: number): Promise<void> {
    const limit = process.platform === "linux" ? 4_096 : 1_024;
    const name = "d".repeat(200);
    const half = Array<string>(Math.floor((limit * 0.7) / (name.length + 1))).fill(name);
    const lower = path.join(root, "lower");
    const last = path.join(lower, ...half);
    await fs.mkdir(last, { recursive: true });
    await fs.writeFile(path.join(last, "file"), "x");
    await fs.chmod(last, mode);
    const upper = path.join(root, "tree", ...half);
    await fs.mkdir(upper, { recursive: true });
    // Joined last, since no path reaches the whole of it.
    await fs.rename(lower, path.join(upper, "lower"));
  }

  for (const [platform, stand] of [
    ["this platform", ""],
    ["macOS", AS_MACOS],
  ] as const) {
    deniedTest(
      deniedName(`removes a blocked tree deeper than the path limit on ${platform}`),
      async () => {
        const root = await createWorktree();
        await createDeepTree(root, 0o500);
        await instrumentHelper(standIn(stand));
        await removeConfinedDirectory(root, "tree");
        expect(await fs.readdir(root)).toEqual([]);
      },
    );
  }

  test("walks a tree whose path is too long for the recursive removal", async () => {
    const root = await createWorktree();
    await createTree(root);
    await instrumentHelper([
      FIRST_REMOVAL,
      'throw Object.assign(new Error("/private/path"), { code: "ENAMETOOLONG" });',
    ]);
    await removeConfinedDirectory(root, "tree");
    expect(await fs.readdir(root)).toEqual([]);
  });

  test("says the path is too long when only process.chdir is left and it refuses", async () => {
    const root = await createWorktree();
    const [, , inner] = await createTree(root);
    await asMacos([
      "systemChdir ??=",
      'systemChdir = () => false; if (String(name) === "b") throw Object.assign(new Error("/private/path"), { code: "ERANGE" });',
    ]);
    await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
      code: "ERANGE",
      message: "Confined directory cleanup failed (ERANGE)",
    });
    expect(await fs.readFile(path.join(inner!, "file"), "utf8")).toBe("x");
  });

  // Only Linux keeps names that are not text.
  linuxDeniedTest(deniedName("removes a blocked folder with a name that is not text"), async () => {
    const root = await createWorktree();
    const blocked = path.join(root, "tree/blocked");
    await fs.mkdir(blocked, { recursive: true });
    await fs.writeFile(Buffer.concat([Buffer.from(`${blocked}/`), Buffer.from([0xff])]), "x");
    await lock(blocked, 0o500);
    await removeConfinedDirectory(root, "tree");
    expect(await fs.readdir(root)).toEqual([]);
  });

  for (const code of ["EBUSY", "EROFS", "ENOTEMPTY"]) {
    test(`passes ${code} out without trying again`, async () => {
      const root = await createWorktree();
      await fs.mkdir(path.join(root, "tree"));
      await instrumentHelper(
        [FIRST_REMOVAL, `throw Object.assign(new Error("/private/path"), { code: "${code}" });`],
        ["const seen = restoreOwnerAccess", "process.exit(89);"],
      );
      await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
        code,
        message: `Confined directory cleanup failed (${code})`,
      });
    });
  }

  test("an ordinary tree is removed without looking at its permissions", async () => {
    const root = await createWorktree();
    await fs.mkdir(path.join(root, "tree/nested"), { recursive: true });
    await fs.writeFile(path.join(root, "tree/nested/read-only"), "x", { mode: 0o400 });
    await instrumentHelper(["const seen = restoreOwnerAccess", "process.exit(89);"]);
    await removeConfinedDirectory(root, "tree");
    expect(await fs.readdir(root)).toEqual([]);
  });

  test("an unknown failure keeps its exit status", async () => {
    const root = await createWorktree();
    await fs.mkdir(path.join(root, "tree"));
    await instrumentHelper([FIRST_REMOVAL, 'throw new Error("/private/path");']);
    await expect(removeConfinedDirectory(root, "tree")).rejects.toMatchObject({
      exitCode: 1,
      message: "Confined directory cleanup failed (exit 1)",
    });
  });
});

describe("mounts in a folder", () => {
  test("a mount list is read by whole names, with its octal codes", () => {
    const list = "36 25 0:31 / /work/my\\040tree/inner rw - btrfs /dev/sda rw\n";
    expect(listsMountWithin(list, "/work/my tree/inner")).toBe(true);
    expect(listsMountWithin(list, "/work/my tree")).toBe(true);
    expect(listsMountWithin(list, "/work/my")).toBe(false);
    expect(listsMountWithin(list, "/work/my tree/inner/below")).toBe(false);
    expect(listsMountWithin("", "/work")).toBe(false);
    expect(listsMountWithin(list, "/work/my tree/inner", false)).toBe(true);
    expect(listsMountWithin(list, "/work/my tree", false)).toBe(false);
  });

  /**
   * Answers as another system would: its name, its mount list (null when it cannot be
   * read), and a device of its own for everything in `apart`.
   */
  async function onSystem<T>(
    system: { platform: "linux" | "darwin"; mounts: string[] | null; apart?: string },
    body: () => Promise<T>,
  ): Promise<T> {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const { lstat, readFile } = fs;
    const mounts = () => {
      if (!system.mounts) throw Object.assign(new Error("unreadable"), { code: "ENOENT" });
      return system.mounts;
    };
    const spies = [
      spyOn(fs, "readFile").mockImplementation((async (file: string, ...rest: []) =>
        file === "/proc/self/mountinfo"
          ? mounts()
              .map((point) => `36 25 0:31 / ${point} rw - btrfs /dev/sda rw\n`)
              .join("")
          : readFile(file, ...rest)) as unknown as typeof fs.readFile),
      spyOn(fs, "lstat").mockImplementation((async (file: string) => {
        const stat = await lstat(file);
        if (system.apart && `${file}/`.startsWith(`${system.apart}/`)) stat.dev += 1;
        return stat;
      }) as typeof fs.lstat),
      spyOn(macosMounts, "macosMountPoints").mockImplementation(mounts),
    ];
    Object.defineProperty(process, "platform", { ...platform, value: system.platform });
    try {
      return await body();
    } finally {
      Object.defineProperty(process, "platform", platform);
      for (const spy of spies) spy.mockRestore();
    }
  }

  test("Linux: a device of its own is a mount only when the mount list has it", async () => {
    const root = await fs.realpath(await createWorktree());
    const folder = path.join(root, "subvolume");
    await fs.mkdir(folder);
    const holds = (mounts: string[], apart?: string) =>
      onSystem({ platform: "linux", mounts, apart }, () => holdsMount(folder));
    expect(await holds([], folder)).toBe(false);
    expect(await holds([path.join(root, "beside")], folder)).toBe(false);
    expect(await holds([folder], folder)).toBe(true);
    // A bind mount of the same device is one as well.
    expect(await holds([folder])).toBe(true);
  });

  test("a mount list that cannot be read counts as a mount", async () => {
    const root = await fs.realpath(await createWorktree());
    await fs.mkdir(path.join(root, "folder"));
    for (const platform of ["linux", "darwin"] as const) {
      expect(await onSystem({ platform, mounts: null }, () => holdsMount(root))).toBe(true);
      expect(await onSystem({ platform, mounts: [] }, () => holdsMount(root))).toBe(false);
    }
    expect(
      await onSystem({ platform: "linux", mounts: null }, () => crossesMount(root, "folder")),
    ).toBe(true);
  });

  test("a mount on the way down to a folder is crossed; one above, below or beside is not", async () => {
    const root = await fs.realpath(await createWorktree());
    await fs.mkdir(path.join(root, "a/b/c/d"), { recursive: true });
    await fs.symlink(path.join(root, "a"), path.join(root, "link"));
    const onLinux = (mount: string, relative = "a/b/c") =>
      onSystem({ platform: "linux", mounts: [path.join(root, mount)] }, () =>
        crossesMount(root, relative),
      );
    for (const mount of ["a", "a/b", "a/b/c"]) expect(await onLinux(mount)).toBe(true);
    for (const mount of ["", "a/b/c/d", "a/beside"]) expect(await onLinux(mount)).toBe(false);
    // What is missing may be missing on the volume.
    expect(await onLinux("a", "a/missing/c")).toBe(true);
    expect(await onLinux("a/b", "missing/b")).toBe(false);
    expect(await onLinux("a", "link/b")).toBe(false);

    const onMacos = (apart?: string) =>
      onSystem({ platform: "darwin", mounts: [], apart }, () => crossesMount(root, "a/b/c"));
    expect(await onMacos(path.join(root, "a/b"))).toBe(true);
    expect(await onMacos()).toBe(false);
  });

  test("a mount point holds one; an ordinary or missing folder does not", async () => {
    const root = await fs.realpath(await createWorktree());
    // `/dev` is mounted on Linux and macOS alike.
    expect(await holdsMount("/dev")).toBe(true);
    expect(await holdsMount(root)).toBe(false);
    expect(await holdsMount(path.join(root, "missing"))).toBe(false);
  });
});

describe("writeConfinedFile helper capture", () => {
  const realExecPath = process.execPath;

  afterEach(() => {
    process.execPath = realExecPath;
  });

  async function stubHelper(body: string): Promise<void> {
    const directory = await createWorktree();
    const script = path.join(directory, "fake-helper");
    await fs.writeFile(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    process.execPath = script;
  }

  for (const exclusive of [true, false]) {
    test(`production capture refuses an ancestor replaced after pinning (exclusive=${exclusive})`, async () => {
      const root = await createWorktree();
      const outside = await createWorktree();
      const destination = path.join(root, "notes");
      const renamed = path.join(root, "notes-renamed");
      await fs.mkdir(destination);
      await fs.writeFile(path.join(outside, "data.bin"), "outside-sentinel");
      // Instrument only the helper's race boundary. The caller still delivers
      // stdin and collects the real helper through production runCommandBuffer.
      const wrapper = path.join(await createWorktree(), "race-helper");
      const injection = `fs.renameSync(${JSON.stringify(destination)}, ${JSON.stringify(renamed)}); fs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(destination)});`;
      await fs.writeFile(
        wrapper,
        `#!${realExecPath}
const args = process.argv.slice(2);
args[1] = args[1].replace('if (readyToken)', ${JSON.stringify(injection)} + 'if (readyToken)');
const result = Bun.spawnSync([${JSON.stringify(realExecPath)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(result.exitCode);
`,
        { mode: 0o755 },
      );
      process.execPath = wrapper;
      await expect(
        writeConfinedFile(root, "notes/data.bin", Buffer.from("payload"), {
          exclusive,
          createAncestors: false,
        }),
      ).rejects.toThrow("ESTALE_DIRECTORY");
      expect(await fs.readFile(path.join(outside, "data.bin"), "utf8")).toBe("outside-sentinel");
      expect(await fs.readdir(renamed)).toEqual([]);
    });
  }

  test("delivers a payload far larger than a pipe buffer", async () => {
    const root = await createWorktree();
    const payload = Buffer.alloc(MAX_WRITE_FILE_BYTES, 0x61);
    await writeConfinedFile(root, "large.bin", payload);
    expect((await fs.readFile(path.join(root, "large.bin"))).equals(payload)).toBe(true);
  });

  test("an empty payload still publishes an empty file", async () => {
    const root = await createWorktree();
    await writeConfinedFile(root, "empty.bin", Buffer.alloc(0));
    expect((await fs.readFile(path.join(root, "empty.bin"))).length).toBe(0);
  });

  test("a helper refusing before it reads stdin reports its diagnostic, not a broken pipe", async () => {
    const root = await createWorktree();
    const outside = await createWorktree();
    await fs.symlink(outside, path.join(root, "link"));
    await expect(
      writeConfinedFile(root, "link/file.bin", Buffer.alloc(MAX_WRITE_FILE_BYTES, 0x61)),
    ).rejects.toThrow("Confined file write failed (symlink or non-directory ancestor)");
    expect(await fs.readdir(outside)).toEqual([]);
  });

  test("keeps the ancestor marker callers branch on", async () => {
    const root = await createWorktree();
    await expect(
      writeConfinedFile(root, "missing/file.bin", Buffer.from("x"), { createAncestors: false }),
    ).rejects.toThrow("(ENOENT_ANCESTOR)");
  });

  test("a silent failure reports the exit code", async () => {
    const root = await createWorktree();
    await stubHelper("exit 9");
    await expect(writeConfinedFile(root, "file.bin", Buffer.from("x"))).rejects.toThrow(
      "Confined file write failed (exit 9)",
    );
  });

  test("a helper killed by a signal fails, with no exit code to report", async () => {
    const root = await createWorktree();
    await stubHelper("kill -KILL $$");
    await expect(writeConfinedFile(root, "file.bin", Buffer.from("x"))).rejects.toThrow(
      "Confined file write failed (exit null)",
    );
  });

  test("a long diagnostic is clipped", async () => {
    const root = await createWorktree();
    await stubHelper(`head -c 4096 /dev/zero | tr '\\0' d >&2; exit 1`);
    const error = (await writeConfinedFile(root, "file.bin", Buffer.from("x")).catch(
      (reason: unknown) => reason,
    )) as Error;
    expect(error.message).toBe(`Confined file write failed (${"d".repeat(1_024)})`);
  });

  test("a helper that cannot start is not reported as a refused write", async () => {
    const root = await createWorktree();
    process.execPath = "/nonexistent/ork-helper-6060";
    const error = (await writeConfinedFile(root, "file.bin", Buffer.from("x")).catch(
      (reason: unknown) => reason,
    )) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).not.toContain("Confined file write failed");
    expect(error.message).not.toContain("PINNED");
  });

  test("arms no deadline: the write has always run until the helper exits", async () => {
    const root = await createWorktree();
    const timers = spyOn(globalThis, "setTimeout");
    try {
      await writeConfinedFile(root, "file.bin", Buffer.from("x"));
      expect(timers.mock.calls.map((call) => call[1])).not.toContain(60_000);
    } finally {
      timers.mockRestore();
    }
  });
});

describe("assertUnlinkedBelow", () => {
  test("allows folders and missing ones, and refuses a link or file at any depth", async () => {
    const root = await createWorktree();
    const parent = path.join(root, "data");
    const target = path.join(parent, "a/b");
    await fs.mkdir(path.join(root, "outside/b"), { recursive: true });
    await fs.mkdir(parent);
    await assertUnlinkedBelow(parent, target);
    await fs.mkdir(target, { recursive: true });
    await assertUnlinkedBelow(parent, target);
    await expect(assertUnlinkedBelow(parent, root)).rejects.toThrow("outside");

    await fs.rmdir(target);
    await fs.symlink(path.join(root, "outside/b"), target);
    await expect(assertUnlinkedBelow(parent, target)).rejects.toThrow("replaced by a link");
    await fs.rm(path.join(parent, "a"), { recursive: true });
    await fs.symlink(path.join(root, "outside"), path.join(parent, "a"));
    await expect(assertUnlinkedBelow(parent, target)).rejects.toThrow("replaced by a link");
    await fs.rm(path.join(parent, "a"));
    await fs.writeFile(path.join(parent, "a"), "");
    await expect(assertUnlinkedBelow(parent, target)).rejects.toThrow("replaced by a link");

    // A link above the trusted folder is the caller's to judge.
    await fs.symlink(root, path.join(root, "alias"));
    await assertUnlinkedBelow(path.join(root, "alias/outside"), path.join(root, "alias/outside/b"));
  });
});
