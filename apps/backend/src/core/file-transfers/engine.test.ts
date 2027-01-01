import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import { createLargeTempDir } from "../../../../../tests/large-temp-dir.js";
import type { TransferDestination } from "./ends.js";
import {
  failure,
  fileSha256,
  MIB,
  noise,
  sha256,
  TransferFixture,
  withMethods,
} from "./engine-test-support.js";
import { transient } from "./errors.js";
import type { DestinationFiles } from "./files.js";
import { FolderDestination } from "./folder-files.js";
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
    const size = 4 * 1024 * MIB + 5 * MIB + 3;
    // Sparse at the source only; the engine writes every byte, so keep it to
    // a file system with room, and off a `/tmp` other tests share. Without such
    // a place this fails: returning early would pass with nothing copied.
    const root = createLargeTempDir("ork-large-file-transfer-", size * 1.5);
    await fixture.dispose();
    fixture = new TransferFixture(root);
    writeFileSync(from("huge"), noise(MIB));
    truncateSync(from("huge"), size);
    appendFileSync(from("huge"), "end");
    const ends = await fixture.ends_(["huge"]);
    await pump({ ...ends, signal: never });
    expect(statSync(to("huge")).size).toBe(size + 3);
    // What is in place, read back: damage past 4 GiB would keep the size.
    const sent = await fileSha256(from("huge"));
    expect(await fileSha256(to("huge"))).toBe(sent);
    expect(fixture.journal.file("t", "destination", 0)?.sha256).toBe(sent);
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

  test("a scope that leads elsewhere during the transfer gets nothing written there", async () => {
    writeFileSync(from("a"), noise(3 * MIB));
    const elsewhere = path.join(fixture.root, "elsewhere");
    mkdirSync(elsewhere);
    let root = fixture.to;
    const ends = await fixture.ends_(["a"], {
      destination: () =>
        new FolderDestination(
          { root: async () => root },
          {
            beforePublish: async () => {
              root = elsewhere;
            },
          },
        ),
    });
    expect(await failure(pump({ ...ends, signal: never }))).toMatchObject({
      kind: "fatal",
      code: "path-changed",
    });
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(existsSync(to("a"))).toBe(false);
  });

  test("named paths lose repeats and what a named folder covers", () => {
    expect(outermost(["a/b", "./a/", "a", "ab", "c/d/e", "c/d"])).toEqual(["a", "ab", "c/d"]);
    expect(outermost(["a", "."])).toEqual(["."]);
    expect(outermost(["a//b", "a/./b/", "a\\b"])).toEqual(["a/b"]);
  });
});

describe("recovery", () => {
  const BLOCKS = 12;

  /** A destination that loses its connection after `count` blocks; which ones is up to timing. */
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

  /** A destination that gets exactly `blocks` and loses its connection for every other one. */
  function cutExcept(destination: TransferDestination, blocks: readonly number[]) {
    const left = new Set(blocks);
    const { promise: written, resolve } = Promise.withResolvers<void>();
    return withMethods(destination, {
      write: async (...args) => {
        const block = args[2];
        const signal = args[5];
        if (!blocks.includes(block)) {
          // Not before the others are there: this failure ends the pump. When one of
          // them fails for good, the pump stops, and must not wait here for it.
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
          await written;
          throw transient("lost", "gone");
        }
        await destination.write(...args);
        left.delete(block);
        if (left.size === 0) resolve();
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
    const held = [0, 1, 2, 3, 4];
    const cut = await failure(
      pump({
        source: first.source,
        destination: cutExcept(first.destination, held),
        signal: never,
      }),
    );
    // Any other error is one of a block that should have arrived.
    expect(cut).toMatchObject({ kind: "transient", code: "lost" });
    await fixture.restart();
    // The damage has to hit a block that is there: in a gap it would be none.
    expect(fixture.journal.blocks("t", 0, 0, 6)).toEqual(held);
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
    expect(sent.toSorted((a, b) => a - b)).toEqual([1, 5]);
    expect(sha256(readFileSync(to("a")))).toBe(sha256(data));
  });

  test("a temporary file cut short on disk gets everything past its end again", async () => {
    const data = noise(BLOCKS * BLOCK_BYTES);
    writeFileSync(from("a"), data);
    const first = await fixture.ends_(["a"]);
    await failure(
      pump({ source: first.source, destination: cutAfter(first.destination, 8), signal: never }),
    );
    await fixture.restart();
    const [temp] = temporaries(fixture.to);
    truncateSync(to(temp!), 3.5 * BLOCK_BYTES);
    const held = fixture.journal.blocks("t", 0, 0, 3);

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
    const missing = Array.from({ length: BLOCKS }, (_, block) => block).filter(
      (block) => !held.includes(block),
    );
    expect(sent.toSorted((a, b) => a - b)).toEqual(missing);
    expect(sha256(readFileSync(to("a")))).toBe(sha256(data));
  });

  test("a byte changed after the hash and before publishing never appears", async () => {
    const data = noise(3 * BLOCK_BYTES);
    writeFileSync(from("a"), data);
    let changes = 0;
    const { source, destination } = await fixture.ends_(["a"], {
      destination: () =>
        new FolderDestination(
          { root: async () => fixture.to },
          {
            beforePublish: async () => {
              if (changes++ > 0) return;
              // Later than the last block, also where file times are coarse.
              await Bun.sleep(20);
              const [temp] = temporaries(fixture.to);
              const file = openSync(to(temp!), "r+");
              writeSync(file, Buffer.from([data[BLOCK_BYTES + 9]! ^ 1]), 0, 1, BLOCK_BYTES + 9);
              closeSync(file);
            },
          },
        ),
    });
    const sent: number[] = [];
    await pump({
      source: withMethods(source, {
        block: (file, version, block) => {
          sent.push(block);
          return source.block(file, version, block);
        },
      }),
      destination,
      signal: never,
    });
    expect(changes).toBe(2);
    // Only the block with that byte went again.
    expect(sent.toSorted((a, b) => a - b)).toEqual([0, 1, 1, 2]);
    expect(sha256(readFileSync(to("a")))).toBe(sha256(data));
    expect(temporaries(fixture.to)).toEqual([]);
  });

  test("a name taken while a kept file was half sent stays with its owner", async () => {
    writeFileSync(from("a"), noise(BLOCKS * BLOCK_BYTES));
    const keep = { existing: "keep" as const };
    const first = await fixture.ends_(["a"], keep);
    await failure(
      pump({ source: first.source, destination: cutAfter(first.destination, 5), signal: never }),
    );
    await fixture.restart();
    writeFileSync(to("a"), "mine");
    const second = await fixture.ends_(["a"], keep);
    await pump({ ...second, signal: never });
    expect(readFileSync(to("a"), "utf8")).toBe("mine");
    expect(second.destination.progress()).toMatchObject({
      filesKept: 1,
      filesDone: 0,
      bytesOpen: 0,
    });
    expect(temporaries(fixture.to)).toEqual([]);
  });

  test("what follows a file being put in place is made up for after a crash", async () => {
    writeFileSync(from("a"), noise(3 * MIB));
    const told: string[] = [];
    const telling = {
      destination: () =>
        new FolderDestination({
          root: async () => fixture.to,
          published: async (name) => {
            told.push(name);
            if (told.length === 1) throw transient("crash", "crash");
          },
        }),
    };
    const first = await fixture.ends_(["a"], telling);
    await failure(pump({ ...first, signal: never }));
    expect(statSync(to("a")).size).toBe(3 * MIB);
    expect(told).toEqual(["a"]);
    await fixture.restart();
    const second = await fixture.ends_(["a"], telling);
    await pump({ ...second, signal: never });
    expect(told).toEqual(["a", "a"]);
    expect(second.destination.progress()).toMatchObject({ filesDone: 1, filesKept: 0 });
  });

  test("a publish whose answer was lost is recognised by the same open transfer", async () => {
    writeFileSync(from("large"), noise(3 * MIB));
    writeFileSync(from("small"), "small");
    const lost = new Set(["publish", "small"]);
    const { source, destination } = await fixture.ends_(["large", "small"], {
      destination: (files) =>
        withMethods(files, {
          publish: async (...args) => {
            const outcome = await files.publish(...args);
            if (lost.delete("publish")) throw transient("lost", "gone");
            return outcome;
          },
          writeSmall: async (small) => {
            const results = await files.writeSmall(small);
            if (lost.delete("small")) throw transient("lost", "gone");
            return results;
          },
        }),
    });
    // The file is closed after the failure, so the run starts again once.
    await pump({ source, destination, signal: never }).catch(() => undefined);
    await pump({ source, destination, signal: never });
    expect(lost.size).toBe(0);
    expect(destination.progress()).toMatchObject({ filesDone: 2, filesKept: 0 });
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
    withMethods(files, {
      space: async (paths) => paths.map(() => ({ free: bytes(), volume: "v" })),
    });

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
    const claim = async (id: string, bytes: number, volume = "v") =>
      space.claim(id, [{ free: 10, volume, remaining: () => bytes }]);
    await claim("one", 7);
    expect((await failure(claim("two", 4))).code).toBe("insufficient-space");
    await claim("two", 4, "another disk");
    space.release("one");
    await claim("two", 4);
  });

  test("a folder on another disk has to have the room itself", async () => {
    mkdirSync(from("tree/disk"), { recursive: true });
    writeFileSync(from("tree/disk/large"), noise(3 * MIB));
    writeFileSync(from("tree/small"), "small");
    let onDisk = MIB;
    const mounted = (files: DestinationFiles) =>
      withMethods(files, {
        space: async (paths) =>
          paths.map((name) =>
            name.startsWith("tree/disk/")
              ? { free: onDisk, volume: "disk" }
              : { free: 1024 * MIB, volume: "v" },
          ),
      });
    const refused = await failure(fixture.ends_(["tree"], { destination: mounted }));
    expect(refused.code).toBe("insufficient-space");
    expect(refused.message).toContain("needs 3.0 MiB, and 1.0 MiB is available");
    expect(readdirSync(fixture.to)).toEqual([]);
    await fixture.restart();
    onDisk = 4 * MIB;
    const ends = await fixture.ends_(["tree"], { destination: mounted });
    await pump({ ...ends, signal: never });
    expect(statSync(to("tree/disk/large")).size).toBe(3 * MIB);
  });

  test("a folder that does not exist yet is on the disk of the one above", async () => {
    const files = new FolderDestination({ root: async () => fixture.to });
    const [here, below] = await files.space(["a", "not/yet/there/a"]);
    expect(here!.free).toBeGreaterThan(0);
    expect(below!.volume).toBe(here!.volume);
    expect(existsSync(to("not"))).toBe(false);
  });
});
