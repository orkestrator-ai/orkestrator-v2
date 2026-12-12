import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renamedButEqual } from "../../scripts/build-size-report";

test("release comparisons skip ambiguous manifest names and strip URL-safe hashes", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "renderer-size-report-"));
  const before = join(scratch, "before");
  const after = join(scratch, "after");

  async function writeBuild(dir: string, hash: string, value: number) {
    const shared = `_shared-${hash}.js`;
    const changed = `_changed-${hash}.js`;
    await mkdir(join(dir, ".vite"), { recursive: true });
    await writeFile(
      join(dir, ".vite/manifest.json"),
      JSON.stringify({
        [shared]: { file: shared },
        [changed]: { file: changed },
        [`_ambiguous-${hash}.js`]: { file: "not-readable.js" },
        [`_ambiguous-alt${hash.slice(3)}.js`]: { file: "also-not-readable.js" },
      }),
    );
    await writeFile(join(dir, shared), `export * from "./dep-${hash}.js";`);
    await writeFile(join(dir, changed), `export const value = ${value};`);
  }

  try {
    await Promise.all([writeBuild(before, "aB-c_D12", 1), writeBuild(after, "zY_x-W34", 2)]);
    const comparison = await renamedButEqual(before, after);
    expect(comparison.renamed).toMatchObject([
      { key: "_shared.js", before: "_shared-aB-c_D12.js", after: "_shared-zY_x-W34.js" },
    ]);
    expect(comparison.changed).toMatchObject([{ key: "_changed.js" }]);
  } finally {
    await rm(scratch, { force: true, recursive: true });
  }
});
