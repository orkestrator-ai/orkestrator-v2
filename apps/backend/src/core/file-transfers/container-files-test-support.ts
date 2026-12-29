import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import path from "node:path";

import type { ContainerWorkspace } from "./container-channel.js";
import { ContainerDestination, ContainerSource } from "./container-files.js";
import type { TransferDestination } from "./ends.js";
import { MIB, noise, sha256, TransferFixture, withMethods } from "./engine-test-support.js";
import { asTransferError, transient } from "./errors.js";
import type { DestinationFiles } from "./files.js";
import { stopHashing } from "./hashing.js";
import { BLOCK_BYTES } from "./limits.js";
import { pump } from "./pump.js";

/** Test-only: what a container is, for tests that run in a real one and beside one. */
export interface TestContainer {
  workspace: ContainerWorkspace;
  /** Runs a shell script in the workspace as the container's normal user. */
  sh(script: string): Promise<string>;
  /** Every program in it ends; the files stay. */
  restart(): Promise<void>;
  /** Another container takes its place, with an empty workspace. */
  replace(): Promise<void>;
  dispose(): Promise<void>;
}

const never = new AbortController().signal;

/** Runs to the end the way `run.ts` does: a lost connection starts it again. */
async function toTheEnd(ends: Parameters<typeof pump>[0]): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await pump(ends);
    } catch (error) {
      if (asTransferError(error).kind !== "transient" || attempt === 20) throw error;
      await Bun.sleep(100);
    }
  }
}

/** The same checks for a real container and for the helper on this machine. */
export function containerFilesSuite(
  name: string,
  create: () => Promise<TestContainer>,
  options: { skip?: boolean } = {},
): void {
  describe.skipIf(options.skip === true)(name, () => {
    let fixture: TransferFixture;
    let container: TestContainer;
    beforeEach(async () => {
      fixture = new TransferFixture();
      container = await create();
    }, 60_000);
    afterEach(async () => {
      await fixture.dispose();
      await container.dispose();
    }, 60_000);
    afterAll(stopHashing);

    const into = (wrap: (files: DestinationFiles) => DestinationFiles = (files) => files) => ({
      destination: () => wrap(new ContainerDestination(container.workspace)),
    });
    const outOf = { source: () => new ContainerSource(container.workspace) };
    const from = (file: string) => path.join(fixture.from, file);
    const to = (file: string) => path.join(fixture.to, file);
    const hashOf = async (file: string) =>
      (await container.sh(`sha256sum '${file}'`)).split(" ")[0];

    test("files arrive in it with their structure and marks, as its normal user's", async () => {
      const large = noise(11 * MIB + 7);
      mkdirSync(from("deep/er"), { recursive: true });
      writeFileSync(from("large.bin"), large);
      writeFileSync(from("deep/er/run.sh"), "#!/bin/sh\necho ran\n");
      chmodSync(from("deep/er/run.sh"), 0o755);
      writeFileSync(from("empty"), "");
      for (let index = 0; index < 300; index += 1) writeFileSync(from(`deep/${index}`), `${index}`);

      const ends = await fixture.ends_(["deep", "large.bin", "empty"], into());
      await pump({ ...ends, signal: never });

      expect(await hashOf("large.bin")).toBe(sha256(large));
      expect(await container.sh("./deep/er/run.sh")).toBe("ran");
      expect(await container.sh("cat deep/299; ls deep | wc -l; wc -c < empty")).toBe("299301\n0");
      const [owner, me] = (
        await container.sh("stat -c %u large.bin deep deep/7 | sort -u; id -u")
      ).split("\n");
      expect(owner).toBe(me!);
      // The agent there can go on with the files.
      expect(await container.sh("echo more >> large.bin && rm deep/7 && echo ok")).toBe("ok");
      expect(await container.sh("find . -name '.orkestrator-upload-*' | wc -l")).toBe("0");
    }, 60_000);

    test("files come out of it whole, without Git data and links", async () => {
      await container.sh(
        "mkdir -p out/sub out/.git && head -c 7340033 /dev/urandom > out/large.bin && " +
          "echo hi > out/sub/small && chmod +x out/sub/small && echo x > out/.git/config && " +
          "ln -s /etc/passwd out/link",
      );
      const ends = await fixture.ends_(["out"], outOf);
      await pump({ ...ends, signal: never });
      expect(sha256(readFileSync(to("out/large.bin")))).toBe((await hashOf("out/large.bin"))!);
      expect(readFileSync(to("out/sub/small"), "utf8")).toBe("hi\n");
      expect(statSync(to("out/sub/small")).mode & 0o111).not.toBe(0);
      expect(fixture.journal.omitted("t").named).toEqual([
        { path: "out/.git", reason: "git" },
        { path: "out/link", reason: "link" },
      ]);
    }, 60_000);

    test("a link is not followed, as a source or on the way to a destination", async () => {
      await container.sh("ln -s /etc/passwd named && mkdir real && ln -s real linked");
      const source = new ContainerSource(container.workspace);
      const listed = source.list(
        ["named"],
        () => undefined,
        () => undefined,
        never,
      );
      expect(asTransferError(await listed.catch((error: unknown) => error)).code).toBe(
        "not-regular",
      );
      await source.close();
      writeFileSync(from("a"), "a");
      const files = new ContainerDestination(container.workspace);
      const rules = { overwrite: true, executable: false };
      const temp = ".orkestrator-upload-t-0";
      const prepared = files.prepare("linked/a", temp, 1, rules).catch((error: unknown) => error);
      expect(asTransferError(await prepared).code).toBe("path-changed");
      const git = files.prepare("real/.git/a", temp, 1, rules).catch((error: unknown) => error);
      expect(asTransferError(await git).code).toBe("git-metadata");
      await files.close();
    }, 60_000);

    test("a folder swapped for a link during the transfer gets nothing written outside", async () => {
      await container.sh("mkdir -p inside");
      const outside = await container.sh("mktemp -d");
      const data = noise(5 * MIB);
      mkdirSync(from("inside"));
      writeFileSync(from("inside/large.bin"), data);
      const ends = await fixture.ends_(
        ["inside"],
        into((files) =>
          withMethods(files, {
            publish: async (file, size, rules) => {
              await container.sh(`mv inside moved && ln -s ${outside} inside`);
              return files.publish(file, size, rules);
            },
          }),
        ),
      );
      const failed = await pump({ ...ends, signal: never }).catch((error: unknown) => error);
      expect(asTransferError(failed).code).toBe("path-changed");
      expect(await container.sh(`ls -A ${outside} | wc -l`)).toBe("0");
      expect(await container.sh("ls moved | wc -l")).toBe("0");
    }, 60_000);

    async function recorded(count: number): Promise<void> {
      const deadline = Date.now() + 30_000;
      while (fixture.journal.countBlocks("t", 0, 0, Number.MAX_SAFE_INTEGER) < count) {
        if (Date.now() > deadline) throw new Error("The blocks were not recorded.");
        await Bun.sleep(20);
      }
    }

    /** Runs `meanwhile` once, after `count` blocks were written and recorded. */
    function interrupted(
      destination: TransferDestination,
      count: number,
      meanwhile: () => Promise<void>,
    ) {
      const written: number[] = [];
      let happening: Promise<void> | null = null;
      const wrapped = withMethods(destination, {
        write: async (...args) => {
          if (written.length >= count) await (happening ??= recorded(count).then(meanwhile));
          await destination.write(...args);
          written.push(args[2]);
        },
      });
      return { wrapped, written };
    }

    test("a restart costs only the blocks that were not verified", async () => {
      const blocks = 40;
      const data = noise(blocks * BLOCK_BYTES);
      writeFileSync(from("a"), data);
      const { source, destination } = await fixture.ends_(["a"], into());
      const { wrapped, written } = interrupted(destination, 20, () => container.restart());
      await toTheEnd({ source, destination: wrapped, signal: never });
      expect(await hashOf("a")).toBe(sha256(data));
      // Those written before the pause were recorded; at most the lanes' blocks repeat.
      expect(written.length).toBeLessThanOrEqual(blocks + 16);
    }, 90_000);

    test("a new workspace gets the file from the start", async () => {
      const data = noise(20 * BLOCK_BYTES);
      writeFileSync(from("a"), data);
      const { source, destination } = await fixture.ends_(["a"], into());
      const { wrapped, written } = interrupted(destination, 10, () => container.replace());
      await toTheEnd({ source, destination: wrapped, signal: never });
      expect(await hashOf("a")).toBe(sha256(data));
      expect(written.length).toBeGreaterThan(20);
    }, 90_000);

    test("a new workspace also gets the files that were in the one before", async () => {
      const [first, second] = [noise(3 * MIB), noise(20 * BLOCK_BYTES)];
      writeFileSync(from("first"), first);
      writeFileSync(from("second"), second);
      writeFileSync(from("small"), "small");
      const { source, destination } = await fixture.ends_(["small", "first", "second"], into());
      let settled = 0;
      const wrapped = withMethods(destination, {
        commit: async (...args) => {
          const committed = await destination.commit(...args);
          if (committed.state === "settled" && ++settled === 1) await container.replace();
          return committed;
        },
      });
      await toTheEnd({ source, destination: wrapped, signal: never });
      expect(await hashOf("first")).toBe(sha256(first));
      expect(await hashOf("second")).toBe(sha256(second));
      expect(await container.sh("cat small")).toBe("small");
      expect(destination.progress()).toMatchObject({ files: 3, filesDone: 3, filesKept: 0 });
    }, 90_000);

    test("a publish whose answer was lost is recognised, not taken for another's file", async () => {
      const data = noise(3 * MIB);
      writeFileSync(from("a"), data);
      let lost = false;
      const { source, destination } = await fixture.ends_(
        ["a"],
        into((files) =>
          withMethods(files, {
            publish: async (...args) => {
              const outcome = await files.publish(...args);
              if (lost) return outcome;
              lost = true;
              throw transient("not-open", "The environment's container stopped or restarted.");
            },
          }),
        ),
      );
      await toTheEnd({ source, destination, signal: never });
      expect(lost).toBe(true);
      expect(await hashOf("a")).toBe(sha256(data));
      expect(destination.progress()).toMatchObject({ filesDone: 1, filesKept: 0 });
    }, 60_000);

    test("bytes changed after the hash and before publishing never appear", async () => {
      const data = noise(3 * BLOCK_BYTES);
      writeFileSync(from("a"), data);
      let publishes = 0;
      const { source, destination } = await fixture.ends_(
        ["a"],
        into((files) =>
          withMethods(files, {
            publish: async (...args) => {
              if (publishes++ === 0)
                await container.sh(
                  "printf changed-by-another | dd of=$(ls .orkestrator-upload-*) bs=1 seek=99 conv=notrunc",
                );
              return files.publish(...args);
            },
          }),
        ),
      );
      await toTheEnd({ source, destination, signal: never });
      expect(publishes).toBe(2);
      expect(await hashOf("a")).toBe(sha256(data));
    }, 60_000);

    test("a source in it survives a restart too", async () => {
      await container.sh("head -c 41943040 /dev/urandom > big");
      const { source, destination } = await fixture.ends_(["big"], outOf);
      const { wrapped } = interrupted(destination, 8, () => container.restart());
      await toTheEnd({ source, destination: wrapped, signal: never });
      expect(sha256(readFileSync(to("big")))).toBe((await hashOf("big"))!);
    }, 90_000);

    test("a file is replaced only while it is what was compared", async () => {
      await container.sh("echo old > a && chmod 640 a");
      const old = (await hashOf("a"))!;
      writeFileSync(from("a"), "new\n");
      const compared = { existing: "overwrite" as const, ...into() };
      const ends = await fixture.ends_(["a"], {
        ...compared,
        expectedDestination: { a: "0".repeat(64) },
      });
      const failed = await pump({ ...ends, signal: never }).catch((error: unknown) => error);
      expect(asTransferError(failed).code).toBe("changed");
      expect(await container.sh("cat a")).toBe("old");
      await fixture.restart();
      fixture.journal.removeEnd("t", "source");
      fixture.journal.removeEnd("t", "destination");
      const again = await fixture.ends_(["a"], { ...compared, expectedDestination: { a: old } });
      await pump({ ...again, signal: never });
      expect(await container.sh("cat a; stat -c %a a")).toBe("new\n640");
    }, 60_000);
  });
}
