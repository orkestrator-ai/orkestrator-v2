import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { directoryZipEntries, zipArchive } from "../../scripts/zip-archive";

for (const store of [false, true]) {
  test(`a ${store ? "stored" : "deflated"} archive of a nested tree passes unzip's checks`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ork-zip-archive-"));
    try {
      const source = path.join(root, "source");
      const binary = Buffer.from(Array.from({ length: 1024 }, (_, index) => index % 256));
      const files: Array<[string, Uint8Array]> = [
        ["trace.network", Buffer.from("line\n".repeat(500))],
        ["resources/with a space.bin", binary],
        ["resources/deep/empty.txt", Buffer.alloc(0)],
      ];
      await mkdir(path.join(source, "resources/deep"), { recursive: true });
      for (const [name, data] of files) await writeFile(path.join(source, name), data);

      const archive = path.join(root, "tree.zip");
      const entries = await directoryZipEntries(source);
      expect(entries.map((entry) => entry.name).sort()).toEqual(files.map(([name]) => name).sort());
      await writeFile(archive, zipArchive(entries, { store }));

      expect(spawnSync("unzip", ["-tqq", archive]).status).toBe(0);
      const unpacked = path.join(root, "unpacked");
      expect(spawnSync("unzip", ["-qq", archive, "-d", unpacked]).status).toBe(0);
      for (const [name, data] of files)
        expect((await readFile(path.join(unpacked, name))).equals(data)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
