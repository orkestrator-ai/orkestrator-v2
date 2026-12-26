import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { CHANGE_TEST_SCAN_SCRIPT, scanChangeTests, type ChangeTestScanInput } from "./scanner.js";
import { isChangeTestScan, scanPayload } from "./scan-service.js";

const req = createRequire(import.meta.url);
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const git = (root: string, ...args: string[]): string => {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: root },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

function write(root: string, files: Record<string, string>): void {
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), contents);
  }
}

function commit(root: string, files: Record<string, string>): string {
  write(root, files);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "change");
  return git(root, "rev-parse", "HEAD");
}

/** A small workspace on `main`, checked out on a branch without commits. */
function repository(): { root: string; base: string } {
  const root = mkdtempSync(path.join(tmpdir(), "orkestrator-test-scan-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  const base = commit(root, {
    "package.json": JSON.stringify({ name: "root", workspaces: ["app"] }),
    "bun.lock": "{}",
    "app/package.json": JSON.stringify({ name: "app" }),
    "app/src/core.ts": "export const core = 1;\n",
    "app/src/feature.ts": 'import { core } from "./core";\nexport const feature = core;\n',
    "app/src/data.json": "{}\n",
    "app/src/core.test.ts": 'import { core } from "./core";\ntest("core", () => core);\n',
    "app/src/feature.test.ts":
      'import { feature } from "./feature";\ntest("feature", () => feature);\n',
    "app/src/other.test.ts": 'test("other", () => {});\n',
    "app/src/data.test.ts": 'const file = "app/src/data.json";\ntest("data", () => file);\n',
    "e2e/app.spec.ts": 'import { test } from "@playwright/test";\ntest("app", () => {});\n',
    "docs/guide.md": "# Guide\n",
  });
  git(root, "checkout", "-qb", "work");
  return { root, base };
}

const scan = (root: string, input: Partial<ChangeTestScanInput> = {}) =>
  scanChangeTests({ root, baseRef: "main", listed: [], since: [], ...input }, req);

describe("the scan for a change's tests", () => {
  test("finds the tests that use a changed file directly, and no further", () => {
    const { root } = repository();
    commit(root, { "app/src/core.ts": "export const core = 2;\n" });
    const found = scan(root);
    expect(found.direct).toEqual([
      { file: "app/src/core.test.ts", via: "app/src/core.ts", reason: "imports" },
    ]);
    expect(found.changedFiles).toEqual([{ path: "app/src/core.ts", deleted: false }]);
    expect(found).toMatchObject({
      testFileCount: 5,
      browserTestCount: 1,
      bunProject: true,
      globalChanges: [],
      untested: [],
      incomplete: false,
    });
    expect(found.files).toEqual([{ file: "app/src/core.test.ts", package: "app", runner: "bun" }]);
  });

  test("finds edited tests, tests that name a changed data file, and code no test uses", () => {
    const { root } = repository();
    commit(root, {
      "app/src/other.test.ts": 'test("other again", () => {});\n',
      "app/src/data.json": '{"a":1}\n',
      "app/src/lonely.ts": "export const lonely = 1;\n",
    });
    const found = scan(root);
    expect(found.direct).toEqual(
      expect.arrayContaining([
        { file: "app/src/other.test.ts", via: "app/src/other.test.ts", reason: "changed" },
        { file: "app/src/data.test.ts", via: "app/src/data.json", reason: "names-path" },
      ]),
    );
    expect(found.direct).toHaveLength(2);
    expect(found.untested).toEqual(["app/src/lonely.ts"]);
  });

  test("names shared settings, missing files and the tests under a listed directory", () => {
    const { root } = repository();
    commit(root, { "package.json": JSON.stringify({ name: "root", version: "2.0.0" }) });
    const found = scan(root, { listed: ["app/src/gone.test.ts", "e2e/", "app/src/core.test.ts"] });
    expect(found.globalChanges).toEqual(["package.json"]);
    expect(found.missing).toEqual(["app/src/gone.test.ts"]);
    expect(found.directories).toEqual([{ path: "e2e/", files: ["e2e/app.spec.ts"] }]);
    expect(found.files).toContainEqual({
      file: "e2e/app.spec.ts",
      package: ".",
      runner: "browser",
    });
  });

  test("says which earlier results a later commit may have changed", () => {
    const { root, base } = repository();
    const first = commit(root, { "app/src/feature.ts": "export const feature = 2;\n" });
    commit(root, {
      "app/src/feature.ts": 'import { core } from "./core";\nexport const feature = core;\n',
      "app/src/core.ts": "export const core = 3;\n",
    });
    const tests = ["app/src/core.test.ts", "app/src/feature.test.ts", "app/src/other.test.ts"];
    const [since] = scan(root, { since: [{ headRef: first, tests }] }).since;
    expect(since).toMatchObject({ headRef: first, ancestor: true });
    expect(since!.affected.map((entry) => entry.file)).toEqual([
      "app/src/core.test.ts",
      "app/src/feature.test.ts",
    ]);

    git(root, "reset", "-q", "--hard", base);
    commit(root, { "app/src/core.ts": "export const core = 4;\n" });
    expect(scan(root, { since: [{ headRef: first, tests }] }).since[0]).toMatchObject({
      ancestor: false,
    });
  });

  test("an indirect use affects a result; a later documentation commit does not", () => {
    const { root } = repository();
    const first = commit(root, { "app/src/lonely.ts": "export const lonely = 1;\n" });
    commit(root, { "docs/guide.md": "# Guide 2\n" });
    const tests = ["app/src/feature.test.ts"];
    expect(scan(root, { since: [{ headRef: first, tests }] }).since[0]!.affected).toEqual([]);
    commit(root, { "app/src/core.ts": "export const core = 5;\n" });
    expect(scan(root, { since: [{ headRef: first, tests }] }).since[0]!.affected).toEqual([
      { file: "app/src/feature.test.ts", via: "app/src/core.ts", reason: "reaches" },
    ]);
  });

  test("reads the rules of the merge base when the change edits them", () => {
    const { root } = repository();
    const rules = ".orkestrator-change-tests.json";
    commit(root, { [rules]: '{"checks":["new"]}' });
    expect(scan(root)).toMatchObject({
      config: { rules: '{"checks":["new"]}', scheduler: null },
      baseConfig: { rules: null, scheduler: null },
    });
    git(root, "checkout", "-q", "main");
    commit(root, { [rules]: '{"checks":["old"]}' });
    git(root, "checkout", "-qb", "next");
    commit(root, { "docs/guide.md": "# Guide 2\n" });
    expect(scan(root).baseConfig).toBeUndefined();
    commit(root, { [rules]: '{"checks":["newer"]}' });
    expect(scan(root)).toMatchObject({
      config: { rules: '{"checks":["newer"]}' },
      baseConfig: { rules: '{"checks":["old"]}', scheduler: null },
    });
    rmSync(path.join(root, rules));
    git(root, "commit", "-qam", "no rules");
    expect(scan(root)).toMatchObject({
      config: { rules: null },
      baseConfig: { rules: '{"checks":["old"]}' },
    });
  });

  test("runs as the script the environment executes", () => {
    const { root } = repository();
    commit(root, { "app/src/core.ts": "export const core = 2;\n" });
    const payload = scanPayload({ root, baseRef: "main", listed: [], since: [] });
    const result = Bun.spawnSync([process.execPath, "-e", CHANGE_TEST_SCAN_SCRIPT, payload], {
      cwd: root,
    });
    expect(result.stderr.toString()).toBe("");
    const found: unknown = JSON.parse(result.stdout.toString());
    expect(isChangeTestScan(found)).toBe(true);
    expect(found).toEqual(scan(root));
    expect(isChangeTestScan({ ...(found as object), direct: [{ file: 1 }] })).toBe(false);
  });
});
