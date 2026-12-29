import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import type { TransferDestination } from "./ends.js";
import { MIB, fileSha256, noise, sha256, TransferFixture } from "./engine-test-support.js";
import { TransferError, transient } from "./errors.js";
import type { DestinationFiles } from "./files.js";
import { stopHashing } from "./hashing.js";
import { BLOCK_BYTES } from "./limits.js";
import { pump } from "./pump.js";
import { outermost } from "./source-end.js";
import { SpaceBook } from "./space.js";

let fixture: TransferFixture;
const never = new AbortController().signal;

beforeEach(() => {
  fixture = new TransferFixture();
});
afterEach(() => fixture.dispose());
afterAll(stopHashing);

const from = (name: string) => path.join(fixture.from, name);
const to = (name: string) => path.join(fixture.to, name);

/** Replaces some methods of an object whose methods live on its prototype. */
function withMethods<T extends object>(target: T, methods: Partial<T>): T {
  return new Proxy(target, {
    get(object, key) {
      const replaced = Reflect.get(methods, key) as unknown;
      if (replaced !== undefined) return replaced;
      const value = Reflect.get(object, key) as unknown;
      return typeof value === "function" ? (value.bind(object) as unknown) : value;
    },
  });
}

async function failure(run: Promise<unknown>): Promise<TransferError> {
  try {
    await run;
  } catch (error) {
    if (error instanceof TransferError) return error;
    throw error;
  }
  throw new Error("Expected a failure.");
}

function temporaries(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) =>
    name.includes(".orkestrator-upload-"),
  );
}

describe("copying", () => {
  test("a folder arrives with its structure and marks, and says what it left out", async () => {
    mkdirSync(from("tree/.git"), { recursive: true });
    mkdirSync(from("tree/deep/er"), { recursive: true });
    writeFileSync(from("tree/.git/config"), "no");
    writeFileSync(from("tree/empty"), "");
    writeFileSync(from("tree/run.sh"), "#!/bin/sh\n");
    chmodSync(from("tree/run.sh"), 0o755);
    const large = noise(5 * MIB + 17);
    writeFileSync(from("tree/deep/er/large.bin"), large);
    for (let index = 0; index < 700; index += 1)
      writeFileSync(from(`tree/deep/${index}.txt`), `file ${index}`);
    symlinkSync("run.sh", from("tree/link"));

    const ends = await fixture.ends_(["tree"]);
    await pump({ ...ends, signal: never });

    expect(sha256(readFileSync(to("tree/deep/er/large.bin")))).toBe(sha256(large));
    expect(readFileSync(to("tree/deep/699.txt"), "utf8")).toBe("file 699");
    expect(statSync(to("tree/empty")).size).toBe(0);
    expect(statSync(to("tree/run.sh")).mode & 0o100).toBe(0o100);
    expect(statSync(to("tree/deep/0.txt")).mode & 0o111).toBe(0);
    expect(existsSync(to("tree/.git"))).toBe(false);
    expect(existsSync(to("tree/link"))).toBe(false);
    expect(fixture.journal.omitted("t")).toEqual({
      count: 2,
      named: [
        { path: "tree/.git", reason: "git" },
        { path: "tree/link", reason: "link" },
      ],
    });
    expect(ends.destination.progress()).toMatchObject({ files: 703, filesDone: 703, bytesOpen: 0 });
    expect(temporaries(fixture.to)).toEqual([]);
  });

  test("a sparse file past 4 GiB arrives whole", async () => {
    // Sparse at the source only; the engine writes every byte, so keep it to
    // a file system with room.
    const { bavail, bsize } = await import("node:fs/promises").then((fs) =>
      fs.statfs(fixture.root),
    );
    const size = 4 * 1024 * MIB + 5 * MIB + 3;
    if (bavail * bsize < size * 1.5) {
      console.warn("Skipped: not enough free space for a file past 4 GiB.");
      return;
    }
    writeFileSync(from("huge"), noise(MIB));
    truncateSync(from("huge"), size);
    appendFileSync(from("huge"), "end");
    const ends = await fixture.ends_(["huge"]);
    await pump({ ...ends, signal: never });
    expect(statSync(to("huge")).size).toBe(size + 3);
    expect(fixture.journal.file("t", "destination", 0)?.sha256).toBe(
      await fileSha256(from("huge")),
    );
  }, 120_000);

  test("nothing is written when a file is there and may not be replaced", async () => {
    writeFileSync(from("a"), "new a");
    writeFileSync(from("b"), "new b");
    writeFileSync(to("b"), "old b");
    const error = await failure(fixture.ends_(["a", "b"]));
    expect(error).toMatchObject({ kind: "fatal", code: "exists" });
    expect(existsSync(to("a"))).toBe(false);
  });

  test("a file that appears meanwhile is kept, never replaced", async () => {
    writeFileSync(from("small"), "new");
    writeFileSync(from("large"), noise(3 * MIB));
    const ends = await fixture.ends_(["small", "large"], {
      existing: "keep",
      destination: (files) =>
        withMethods(files, {
          publish: async (...args) => {
            writeFileSync(to("large"), "mine");
            return files.publish(...args);
          },
          writeSmall: async (small) => {
            writeFileSync(to("small"), "mine too");
            return files.writeSmall(small);
          },
        }),
    });
    await pump({ ...ends, signal: never });
    expect(readFileSync(to("large"), "utf8")).toBe("mine");
    expect(readFileSync(to("small"), "utf8")).toBe("mine too");
    expect(ends.destination.progress()).toMatchObject({ filesKept: 2, filesDone: 0 });
    expect(temporaries(fixture.to)).toEqual([]);
  });

  test("overwriting replaces the file and keeps the mode it had", async () => {
    writeFileSync(from("small"), "new");
    writeFileSync(from("large"), noise(3 * MIB));
    writeFileSync(to("small"), "old");
    writeFileSync(to("large"), "old");
    chmodSync(to("small"), 0o640);
    chmodSync(to("large"), 0o664);
    const ends = await fixture.ends_(["small", "large"], { existing: "overwrite" });
    await pump({ ...ends, signal: never });
    expect(readFileSync(to("small"), "utf8")).toBe("new");
    expect(statSync(to("large")).size).toBe(3 * MIB);
    expect(statSync(to("small")).mode & 0o777).toBe(0o640);
    expect(statSync(to("large")).mode & 0o777).toBe(0o664);
  });

  test("a compared file is replaced only while both sides are what was compared", async () => {
    const before = "old";
    writeFileSync(from("a"), noise(3 * MIB));
    writeFileSync(to("a"), before);
    const compared = {
      existing: "overwrite" as const,
      expectedSource: { a: await fileSha256(from("a")) },
      expectedDestination: { a: sha256(Buffer.from(before)) },
    };
    const ends = await fixture.ends_(["a"], {
      ...compared,
      destination: (files) =>
        withMethods(files, {
          publish: async (...args) => {
            writeFileSync(to("a"), "edited");
            return files.publish(...args);
          },
        }),
    });
    expect(await failure(pump({ ...ends, signal: never }))).toMatchObject({ code: "changed" });
    expect(readFileSync(to("a"), "utf8")).toBe("edited");
  });

  test("a source that is not what was compared is refused, large and small", async () => {
    for (const size of [10, 3 * MIB]) {
      await fixture.dispose();
      fixture = new TransferFixture();
      writeFileSync(from("a"), noise(size));
      const ends = await fixture.ends_(["a"], { expectedSource: { a: "0".repeat(64) } });
      expect(await failure(pump({ ...ends, signal: never }))).toMatchObject({ code: "changed" });
      expect(existsSync(to("a"))).toBe(false);
    }
  });
});

describe("paths", () => {
  test.each(["../out", "/etc/hosts", ".git/config", "a/.GIT/x"])("refuses %s", async (name) => {
    expect((await failure(fixture.ends_([name]))).kind).toBe("fatal");
  });

  test("a link out of the source is refused, one inside it is followed", async () => {
    writeFileSync(path.join(fixture.root, "secret"), "secret");
    writeFileSync(from("real"), "inside");
    symlinkSync("../secret", from("out"));
    symlinkSync("real", from("in"));
    expect(await failure(fixture.ends_(["out"]))).toMatchObject({ code: "outside-scope" });
    fixture.journal.removeEnd("t", "source");
    fixture.journal.removeEnd("t", "destination");
    const ends = await fixture.ends_(["in"]);
    await pump({ ...ends, signal: never });
    expect(readFileSync(to("in"), "utf8")).toBe("inside");
  });

  test("a destination folder swapped for a link gets nothing written outside", async () => {
    mkdirSync(from("sub"));
    writeFileSync(from("sub/large"), noise(3 * MIB));
    writeFileSync(from("sub/small"), "x");
    const outside = path.join(fixture.root, "outside");
    mkdirSync(outside);
    const swap = () => {
      if (!existsSync(to("moved"))) {
        renameSync(to("sub"), to("moved"));
        symlinkSync(outside, to("sub"));
      }
    };
    const ends = await fixture.ends_(["sub"], {
      destination: (files) =>
        withMethods(files, {
          publish: async (...args) => {
            swap();
            return files.publish(...args);
          },
        }),
    });
    expect((await failure(pump({ ...ends, signal: never }))).kind).toBe("fatal");
    expect(readdirSync(outside)).toEqual([]);
    // From the start through the link: refused as well.
    await ends.destination.discard();
    expect(readdirSync(outside)).toEqual([]);
  });

  test("named paths lose repeats and what a named folder covers", () => {
    expect(outermost(["a/b", "./a/", "a", "ab", "c/d/e", "c/d"])).toEqual(["a", "ab", "c/d"]);
    expect(outermost(["a", "."])).toEqual(["."]);
  });
});

describe("recovery", () => {
  const BLOCKS = 12;

  /** A destination that loses its connection after `count` blocks. */
  function cutAfter(destination: TransferDestination, count: number) {
    let written = 0;
    return withMethods(destination, {
      write: async (...args) => {
        if (written >= count) throw transient("lost", "gone");
        written += 1;
        await destination.write(...args);
      },
    });
  }

  test("after a restart only the blocks that were not verified are sent", async () => {
    const data = noise(BLOCKS * BLOCK_BYTES);
    writeFileSync(from("a"), data);
    const first = await fixture.ends_(["a"]);
    await failure(
      pump({
        source: first.source,
        destination: cutAfter(first.destination, 7),
        signal: never,
      }),
    );
    expect(existsSync(to("a"))).toBe(false);
    await fixture.restart();

    const second = await fixture.ends_(["a"]);
    expect(second.destination.progress().bytesOpen).toBe(7 * BLOCK_BYTES);
    const sent: number[] = [];
    await pump({
      source: withMethods(second.source, {
        block: (file, version, block) => {
          sent.push(block);
          return second.source.block(file, version, block);
        },
      }),
      destination: second.destination,
      signal: never,
    });
    expect(sent).toHaveLength(BLOCKS - 7);
    expect(sha256(readFileSync(to("a")))).toBe(sha256(data));
    expect(temporaries(fixture.to)).toEqual([]);
  });

  test("a crash between putting a file in place and recording it is recognised", async () => {
    writeFileSync(from("large"), noise(3 * MIB));
    writeFileSync(from("small"), "small");
    const crash = (files: DestinationFiles) =>
      withMethods(files, {
        publish: async (...args) => {
          await files.publish(...args);
          throw transient("crash", "crash");
        },
        writeSmall: async (small) => {
          await files.writeSmall(small);
          throw transient("crash", "crash");
        },
      });
    const first = await fixture.ends_(["large", "small"], { destination: crash });
    await failure(pump({ ...first, signal: never }));
    await fixture.restart();
    const second = await fixture.ends_(["large", "small"]);
    await pump({ ...second, signal: never });
    expect(second.destination.progress()).toMatchObject({ filesDone: 2, filesKept: 0 });
    expect(statSync(to("large")).size).toBe(3 * MIB);
  });

  test("a damaged block is the only one sent again", async () => {
    const data = noise(5 * BLOCK_BYTES);
    writeFileSync(from("a"), data);
    const { source, destination } = await fixture.ends_(["a"]);
    const sent: number[] = [];
    let damage = true;
    await pump({
      source: withMethods(source, {
        block: async (file, version, block) => {
          sent.push(block);
          const good = await source.block(file, version, block);
          if (block !== 2 || !damage) return good;
          damage = false;
          const bad = Buffer.from(good.data);
          bad[100]! ^= 1;
          return { ...good, data: bad };
        },
      }),
      destination,
      signal: never,
    });
    expect(sent.toSorted((a, b) => a - b)).toEqual([0, 1, 2, 2, 3, 4]);
    expect(sha256(readFileSync(to("a")))).toBe(sha256(data));
  });

  test("a temporary file damaged on disk never appears; its bad block is sent again", async () => {
    const data = noise(6 * BLOCK_BYTES);
    writeFileSync(from("a"), data);
    const first = await fixture.ends_(["a"]);
    await failure(
      pump({ source: first.source, destination: cutAfter(first.destination, 5), signal: never }),
    );
    await fixture.restart();
    const [temp] = temporaries(fixture.to);
    const staged = readFileSync(to(temp!));
    staged[BLOCK_BYTES + 5]! ^= 0xff;
    writeFileSync(to(temp!), staged);

    const second = await fixture.ends_(["a"]);
    const sent: number[] = [];
    await pump({
      source: withMethods(second.source, {
        block: (file, version, block) => {
          sent.push(block);
          return second.source.block(file, version, block);
        },
      }),
      destination: second.destination,
      signal: never,
    });
    expect(sent).toHaveLength(2);
    expect(sent).toContain(1);
    expect(sha256(readFileSync(to("a")))).toBe(sha256(data));
  });

  test("a source that changes is sent as one version, never a mix", async () => {
    writeFileSync(from("a"), noise(8 * BLOCK_BYTES));
    const later = noise(7 * BLOCK_BYTES + 11);
    const { source, destination } = await fixture.ends_(["a"]);
    let blocks = 0;
    await pump({
      source: withMethods(source, {
        block: async (file, version, block) => {
          if (++blocks === 5) writeFileSync(from("a"), later);
          return source.block(file, version, block);
        },
      }),
      destination,
      signal: never,
    });
    expect(sha256(readFileSync(to("a")))).toBe(sha256(later));
    expect(destination.restarted).toBeGreaterThan(0);
  });

  test("a source that keeps changing fails with that reason", async () => {
    writeFileSync(from("a"), noise(3 * BLOCK_BYTES));
    const { source, destination } = await fixture.ends_(["a"]);
    const error = await failure(
      pump({
        source: withMethods(source, {
          block: async (file, version, block) => {
            appendFileSync(from("a"), "more");
            return source.block(file, version, block);
          },
        }),
        destination,
        signal: never,
      }),
    );
    expect(error).toMatchObject({ kind: "fatal", code: "source-changed" });
    expect(existsSync(to("a"))).toBe(false);
  });

  test("a found file that is gone is left out; a named one fails", async () => {
    mkdirSync(from("tree"));
    writeFileSync(from("tree/a"), "a");
    writeFileSync(from("tree/b"), noise(MIB));
    const ends = await fixture.ends_(["tree"]);
    rmSync(from("tree/a"));
    rmSync(from("tree/b"));
    await pump({ ...ends, signal: never });
    expect(fixture.journal.omitted("t").named).toEqual([
      { path: "tree/a", reason: "gone" },
      { path: "tree/b", reason: "gone" },
    ]);

    await fixture.dispose();
    fixture = new TransferFixture();
    writeFileSync(from("named"), "a");
    const named = await fixture.ends_(["named"]);
    rmSync(from("named"));
    expect(await failure(pump({ ...named, signal: never }))).toMatchObject({ code: "not-found" });
  });

  test("stopping ends the run and keeps what was verified", async () => {
    writeFileSync(from("a"), noise(20 * BLOCK_BYTES));
    const { source, destination } = await fixture.ends_(["a"]);
    const stop = new AbortController();
    let blocks = 0;
    const running = pump({
      source: withMethods(source, {
        block: async (file, version, block) => {
          if (++blocks === 6) stop.abort();
          return source.block(file, version, block);
        },
      }),
      destination,
      signal: stop.signal,
    });
    expect(await failure(running)).toMatchObject({ kind: "transient" });
    expect(destination.progress().bytesOpen).toBeGreaterThan(0);
    await destination.discard();
    expect(temporaries(fixture.to)).toEqual([]);
  });
});

describe("free space", () => {
  const free = (bytes: () => number) => (files: DestinationFiles) =>
    withMethods(files, { space: async () => ({ free: bytes(), volume: "v" }) });

  test("a transfer that does not fit is refused before any data, with both sizes", async () => {
    writeFileSync(from("a"), "");
    truncateSync(from("a"), 3 * MIB);
    const error = await failure(
      fixture.ends_(["a"], {
        space: new SpaceBook({ reserve: 10 * MIB }),
        destination: free(() => 12 * MIB),
      }),
    );
    expect(error).toMatchObject({ kind: "fatal", code: "insufficient-space" });
    expect(error.message).toContain("needs 3.0 MiB");
    expect(error.message).toContain("2.0 MiB is available");
    expect(readdirSync(fixture.to)).toEqual([]);
  });

  test("a running transfer stops before the reserve and keeps what arrived", async () => {
    writeFileSync(from("a"), noise(8 * BLOCK_BYTES));
    let left = 100 * MIB;
    const { source, destination } = await fixture.ends_(["a"], {
      space: new SpaceBook({ reserve: 10 * MIB, checkBytes: BLOCK_BYTES }),
      destination: free(() => left),
    });
    const error = await failure(
      pump({
        source: withMethods(source, {
          block: async (file, version, block) => {
            if (destination.verified > 0) left = 10 * MIB + 100;
            return source.block(file, version, block);
          },
        }),
        destination,
        signal: never,
      }),
    );
    expect(error.code).toBe("insufficient-space");
    expect(destination.progress().bytesOpen).toBeGreaterThan(0);
    left = 100 * MIB;
    await fixture.restart();
    const again = await fixture.ends_(["a"]);
    await pump({ ...again, signal: never });
    expect(statSync(to("a")).size).toBe(8 * BLOCK_BYTES);
  });

  test("transfers into one file system count each other's room", async () => {
    const space = new SpaceBook({ reserve: 0 });
    const files = { space: async () => ({ free: 10, volume: "v" }) } as unknown as DestinationFiles;
    await space.claim("one", files, () => 7);
    expect((await failure(space.claim("two", files, () => 4))).code).toBe("insufficient-space");
    space.release("one");
    await space.claim("two", files, () => 4);
  });
});
