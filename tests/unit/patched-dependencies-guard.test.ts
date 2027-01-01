import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPOSITORY_GUARDS } from "../../scripts/guards";
import {
  checkPatchedDependencies,
  parsePatchedDependencies,
} from "../source-guards/patched-dependencies";

// `mise run guards` checks the real install; these fixtures stand in for it.

const PATCH = [
  "diff --git a/dist/index.mjs b/dist/index.mjs",
  "--- a/dist/index.mjs",
  "+++ b/dist/index.mjs",
  "@@ -1,3 +1,5 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+",
  "+++counter;",
  " export { a };",
  "",
].join("\n");

const DELETION = [
  "diff --git a/dist/old.js b/dist/old.js",
  "deleted file mode 100644",
  "--- a/dist/old.js",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-gone();",
  "",
].join("\n");

const PATCHED = "const a = 1;\nconst b = 3;\n\n++counter;\nexport { a };\n";
const UNPATCHED = "const a = 1;\nconst b = 2;\nexport { a };\n";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A checkout with one patched dependency, linked from `apps/web` the way Bun's isolated store does. */
function fixture(options: { installed?: string | null; orphan?: string } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "patched-dependencies-"));
  roots.push(root);
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      workspaces: { packages: ["apps/*"] },
      patchedDependencies: { "@scope/lib@1.2.3": "patches/@scope%2Flib@1.2.3.patch" },
    }),
  );
  mkdirSync(path.join(root, "patches"));
  writeFileSync(path.join(root, "patches/@scope%2Flib@1.2.3.patch"), PATCH);
  mkdirSync(path.join(root, "apps/web/node_modules/@scope"), { recursive: true });
  writeFileSync(
    path.join(root, "apps/web/package.json"),
    JSON.stringify({ dependencies: { "@scope/lib": "1.2.3" } }),
  );
  const store = (entry: string, version: string, content: string) => {
    const directory = path.join(root, "node_modules/.bun", entry, "node_modules/@scope/lib");
    mkdirSync(path.join(directory, "dist"), { recursive: true });
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ version }));
    writeFileSync(path.join(directory, "dist/index.mjs"), content);
    return directory;
  };
  if (options.orphan !== undefined) store("@scope+lib@1.2.3+0000", "1.2.3", options.orphan);
  if (options.installed !== null) {
    const directory = store("@scope+lib@1.2.3+abcd", "1.2.3", options.installed ?? PATCHED);
    symlinkSync(directory, path.join(root, "apps/web/node_modules/@scope/lib"));
  }
  return root;
}

describe("patched dependency install guard", () => {
  test("reads scoped and plain manifest keys", () => {
    expect(
      parsePatchedDependencies({
        patchedDependencies: { "@scope/lib@1.2.3": "a.patch", "plain@4.0.0": "b.patch" },
      }),
    ).toEqual([
      { key: "@scope/lib@1.2.3", name: "@scope/lib", version: "1.2.3", patch: "a.patch" },
      { key: "plain@4.0.0", name: "plain", version: "4.0.0", patch: "b.patch" },
    ]);
  });

  test("matches the complete hunk, including blank lines and lines beginning with ++, with CRLF", () => {
    const root = fixture({ installed: PATCHED.replaceAll("\n", "\r\n") });
    writeFileSync(
      path.join(root, "patches/@scope%2Flib@1.2.3.patch"),
      PATCH.replaceAll("\n", "\r\n"),
    );
    expect(checkPatchedDependencies(root)).toEqual([]);
  });

  test.each([
    PATCHED.replace("const b = 3;", "const b = 2;") + "const b = 3;\n",
    PATCHED.replace("const b = 3;", "const b = 2;\nconst b = 3;"),
  ])("rejects a stale hunk even when its added lines appear in the file", (content) => {
    expect(checkPatchedDependencies(fixture({ installed: content }))[0]).toContain("patched hunks");
  });

  test.each([DELETION, PATCH + DELETION])("requires deleted files to be absent", (patch) => {
    const root = fixture();
    writeFileSync(path.join(root, "patches/@scope%2Flib@1.2.3.patch"), patch);
    expect(checkPatchedDependencies(root)).toEqual([]);

    writeFileSync(path.join(root, "apps/web/node_modules/@scope/lib/dist/old.js"), "gone();\n");
    const problems = checkPatchedDependencies(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("dist/old.js remains");
  });

  test("matches a hunk that only removes a line", () => {
    const root = fixture({ installed: "const a = 1;\nexport { a };\n" });
    writeFileSync(
      path.join(root, "patches/@scope%2Flib@1.2.3.patch"),
      "--- a/dist/index.mjs\n+++ b/dist/index.mjs\n@@ -1,3 +1,2 @@\n const a = 1;\n-const b = 2;\n export { a };\n",
    );
    expect(checkPatchedDependencies(root)).toEqual([]);
    writeFileSync(path.join(root, "apps/web/node_modules/@scope/lib/dist/index.mjs"), UNPATCHED);
    expect(checkPatchedDependencies(root)[0]).toContain("patched hunks");
  });

  test("reports a missing target and an unreadable patch", () => {
    const root = fixture();
    rmSync(path.join(root, "apps/web/node_modules/@scope/lib/dist/index.mjs"));
    expect(checkPatchedDependencies(root)[0]).toContain("has no dist/index.mjs");
    writeFileSync(path.join(root, "patches/@scope%2Flib@1.2.3.patch"), "not a unified diff");
    expect(checkPatchedDependencies(root)[0]).toContain("has no readable text hunks");
  });

  test("verifies an exact workspace pin even when the root copy is healthy", () => {
    const root = fixture();
    const manifest = path.join(root, "apps/web/package.json");
    const workspaceLink = path.join(root, "apps/web/node_modules/@scope/lib");
    const rootLink = path.join(root, "node_modules/@scope/lib");
    mkdirSync(path.dirname(rootLink), { recursive: true });
    symlinkSync(realpathSync(workspaceLink), rootLink);
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        workspaces: { packages: ["apps/*"] },
        dependencies: { "@scope/lib": "1.2.3" },
        patchedDependencies: { "@scope/lib@1.2.3": "patches/@scope%2Flib@1.2.3.patch" },
      }),
    );
    rmSync(workspaceLink);
    // The workspace pin can resolve through the healthy root link.
    expect(checkPatchedDependencies(root)).toEqual([]);

    mkdirSync(workspaceLink);
    writeFileSync(path.join(workspaceLink, "package.json"), JSON.stringify({ version: "1.2.2" }));
    const problems = checkPatchedDependencies(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("apps/web) resolves to version 1.2.2");

    writeFileSync(manifest, JSON.stringify({ dependencies: { "@scope/lib": "1.2.2" } }));
    expect(checkPatchedDependencies(root)).toEqual([]);
  });

  test("fails a copy installed with an older patch, naming the file and the remedy", () => {
    const problems = checkPatchedDependencies(fixture({ installed: UNPATCHED }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("@scope/lib@1.2.3");
    expect(problems[0]).toContain("dist/index.mjs does not match the patched hunks");
    expect(problems[0]).toContain("bun install");
  });

  test("ignores a stale store entry no workspace links (Bun does not prune the store)", () => {
    const root = fixture({ orphan: UNPATCHED });
    expect(checkPatchedDependencies(root)).toEqual([]);
  });

  test("fails when another package resolves an unpatched version beside the patched pin", () => {
    const root = fixture();
    const lock = (packages: string) =>
      writeFileSync(path.join(root, "bun.lock"), `{\n  "packages": {\n${packages}  },\n}\n`);
    const pinned = '    "@scope/lib": ["@scope/lib@1.2.3", "", {}, "sha512-a=="],\n';
    const other = '    "@scope/library": ["@scope/library@9.0.0", "", {}, "sha512-b=="],\n';
    lock(pinned + other);
    expect(checkPatchedDependencies(root)).toEqual([]);

    // The workspace still links the patched 1.2.3; only `@scope/menu` moved.
    lock(
      `${pinned}${other}    "@scope/menu/@scope/lib": ["@scope/lib@1.3.0", "", {}, "sha512-c=="],\n`,
    );
    const problems = checkPatchedDependencies(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("@scope/lib@1.3.0 (entry @scope/menu/@scope/lib)");
    // A focused run checks only what its suites link.
    expect(checkPatchedDependencies(root, { directories: ["apps/web"] })).toEqual([]);
  });

  test("fails a patched dependency that is not installed, or whose patch file is gone", () => {
    expect(checkPatchedDependencies(fixture({ installed: null }))[0]).toContain("is not installed");
    const root = fixture();
    rmSync(path.join(root, "patches"), { recursive: true });
    expect(checkPatchedDependencies(root)[0]).toContain("does not exist");
  });

  test("runs in the guard stage", () => {
    expect(REPOSITORY_GUARDS.map((guard) => guard.id)).toContain("patched-dependencies");
  });
});
