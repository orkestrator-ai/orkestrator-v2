import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  GUARDED_DOM_GLOBALS,
  installNodeOnlyDomGuard,
  isDependencyAccess,
  NODE_ONLY_TEST_ENV,
  NodeOnlyDomAccessError,
} from "../node-only";
import { renderNodeTestFileList, rootTestFiles } from "../../scripts/classify-root-test-files";
import {
  isRootNodeTestFile,
  ROOT_NODE_TEST_ENV,
  ROOT_NODE_TEST_FILES,
} from "../../scripts/root-test-sets";

const repositoryRoot = path.resolve(import.meta.dir, "../..");

describe("the root group's node set (plan item 3004, V-7)", () => {
  test("lists existing root test files, sorted and once each", () => {
    const discovered = new Set(rootTestFiles(repositoryRoot));
    expect(ROOT_NODE_TEST_FILES.length).toBeGreaterThan(0);
    for (const file of ROOT_NODE_TEST_FILES) {
      expect({ file, exists: existsSync(path.join(repositoryRoot, file)) }).toEqual({
        file,
        exists: true,
      });
      expect({ file, discovered: discovered.has(file) }).toEqual({ file, discovered: true });
    }
    expect([...ROOT_NODE_TEST_FILES]).toEqual(Array.from(new Set(ROOT_NODE_TEST_FILES)).sort());
  });

  test("the list file is in the classifier's generated form", () => {
    expect(readFileSync(path.join(repositoryRoot, "scripts/root-node-test-files.ts"), "utf8")).toBe(
      renderNodeTestFileList(ROOT_NODE_TEST_FILES),
    );
  });

  test("membership ignores a leading ./ and a new file defaults to the DOM set", () => {
    const listed = ROOT_NODE_TEST_FILES[0]!;
    expect(isRootNodeTestFile(listed)).toBe(true);
    expect(isRootNodeTestFile(`./${listed}`)).toBe(true);
    expect(isRootNodeTestFile("tests/unit/a-file-nobody-classified-yet.test.ts")).toBe(false);
    expect(ROOT_NODE_TEST_ENV).toEqual({ [NODE_ONLY_TEST_ENV]: "1" });
  });

  test("classifies only files the root group discovers", () => {
    const files = rootTestFiles(repositoryRoot);
    expect(files).toContain("tests/unit/root-test-sets.test.ts");
    expect(files).toContain("test-fixtures/agent-project/server.test.ts");
    expect(files.some((file) => file.startsWith("apps/"))).toBe(false);
    expect(files.some((file) => file.endsWith(".spec.ts"))).toBe(false);
  });
});

describe("the node-only DOM guard", () => {
  test("a node-set file that touches the DOM fails with a message naming the fix", () => {
    const target: Record<string, unknown> = {};
    installNodeOnlyDomGuard(target);
    for (const name of GUARDED_DOM_GLOBALS) {
      let thrown: unknown;
      try {
        void target[name];
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(NodeOnlyDomAccessError);
      expect(thrown).toBeInstanceOf(ReferenceError);
      const message = (thrown as Error).message;
      expect(message).toContain(`\`${name}\` is not available`);
      expect(message).toContain("scripts/root-node-test-files.ts");
      expect(message).toContain("remove the file from that list");
      expect(message).toContain("bun scripts/classify-root-test-files.ts");
    }
  });

  test("a test's own stand-in replaces the guard", () => {
    const target: Record<string, unknown> = {};
    installNodeOnlyDomGuard(target);
    const standIn = { title: "stand-in" };
    target.document = standIn;
    expect(target.document).toBe(standIn);
  });

  test("never shadows a global that already exists", () => {
    const existing = { native: true };
    const target: Record<string, unknown> = { Node: existing };
    installNodeOnlyDomGuard(target);
    expect(target.Node).toBe(existing);
  });

  test("a dependency probing for a DOM reads undefined, repository code does not", () => {
    const frame = (file: string) => `    at probe (${file}:10:5)`;
    const guard = frame("/repo/tests/node-only.ts");
    expect(
      isDependencyAccess(
        ["Error", guard, frame("/repo/node_modules/.bun/lib/node_modules/lib/index.js")].join("\n"),
      ),
    ).toBe(true);
    expect(
      isDependencyAccess(["Error", guard, frame("/repo/tests/unit/a.test.ts")].join("\n")),
    ).toBe(false);
    expect(
      isDependencyAccess(["Error", guard, frame("/repo/apps/web/src/stores/a.ts")].join("\n")),
    ).toBe(false);
    expect(isDependencyAccess(undefined)).toBe(false);
  });
});
