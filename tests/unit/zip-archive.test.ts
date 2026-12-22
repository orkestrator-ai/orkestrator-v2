import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { filesUnder, writeZipArchive } from "../../scripts/zip-archive";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function sourceTree(files: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), "ork-zip-"));
  roots.push(root);
  const source = path.join(root, "source");
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(source, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return { root, source, archive: path.join(root, "out.zip") };
}

for (const compress of [true, false]) {
  test(`the system unzip reads back every file (${compress ? "deflated" : "stored"})`, async () => {
    const files = {
      "empty.txt": "",
      "resources/nested/page.html": "<p>hi</p>\n".repeat(5_000),
      "trace-é.trace": "one line\n",
    };
    const { root, source, archive } = await sourceTree(files);
    const names = await filesUnder(source);
    expect(names).toEqual(Object.keys(files).sort());

    await writeZipArchive(archive, source, names, { compress });

    // `-t` checks every header and CRC.
    expect(spawnSync("unzip", ["-tqq", archive]).status).toBe(0);
    const unpacked = path.join(root, "unpacked");
    expect(spawnSync("unzip", ["-qq", archive, "-d", unpacked]).status).toBe(0);
    expect(await filesUnder(unpacked)).toEqual(names);
    for (const [name, content] of Object.entries(files)) {
      expect(await readFile(path.join(unpacked, name), "utf8")).toBe(content);
    }
    const contentBytes = Object.values(files).join("").length;
    if (compress) expect((await stat(archive)).size).toBeLessThan(contentBytes / 10);
    else expect((await stat(archive)).size).toBeGreaterThan(contentBytes);
  });
}

test("an existing archive is never overwritten", async () => {
  const { source, archive } = await sourceTree({ "a.txt": "a" });
  await writeFile(archive, "kept");
  await expect(writeZipArchive(archive, source, ["a.txt"])).rejects.toThrow();
  expect(await readFile(archive, "utf8")).toBe("kept");
});
