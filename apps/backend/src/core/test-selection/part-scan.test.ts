/**
 * Whether a change edits something that all tests of a file share, so that a part of it is
 * not enough (`parts` of the scan), from real Git repositories.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { commit, removeRepositories, repositoryOf, scan } from "./scan-test-support.js";

afterAll(removeRepositories);

/** What the scan says of one file after these edits. */
const sharedBy = (
  files: Record<string, string>,
  test: string,
  edits: Record<string, string>,
): { via: string | null; traced?: false } => {
  const { root } = repositoryOf(files);
  commit(root, edits);
  const { file, ...shared } = scan(root, { parts: [test] }).parts![0]!;
  expect(file).toBe(test);
  return shared;
};

describe("TypeScript", () => {
  const BIG = "src/big.test.ts";
  const files = {
    "package.json": '{"name":"made-up-shop"}',
    [BIG]:
      'import { total } from "./total";\nimport { open } from "./test-helper";\nimport { shelf } from "./shelf";\n',
    "src/total.ts": "export const total = 1;\n",
    "src/app.ts": 'import { total } from "./total";\n',
    "src/test-helper.ts": 'export { open } from "./opener";\n',
    "src/opener.ts": "export const open = 1;\n",
    "src/shelf.ts": "export const shelf = 1;\n",
    "src/other.test.ts": 'import "./other-helper";\n',
    "src/other-helper.ts": "export {};\n",
  };
  const after = (edits: Record<string, string>, more: Record<string, string> = {}) =>
    sharedBy({ ...files, ...more }, BIG, edits);

  test("a helper it uses, and what only that helper loads, concern all of it", () => {
    expect(after({ "src/test-helper.ts": 'export { open } from "./opener"; //\n' })).toEqual({
      via: "src/test-helper.ts",
    });
    expect(after({ "src/opener.ts": "export const open = 2;\n" })).toEqual({
      via: "src/opener.ts",
    });
    // Nothing but tests loads it, so it is a helper whatever its name is.
    expect(after({ "src/shelf.ts": "export const shelf = 2;\n" })).toEqual({
      via: "src/shelf.ts",
    });
  });

  test("the product's code, another test's helper and prose do not", () => {
    expect(
      after({
        "src/total.ts": "export const total = 2;\n",
        "src/other-helper.ts": "export const other = 1;\n",
        "docs/testing.md": "Tests.\n",
      }),
    ).toEqual({ via: null });
  });

  test("a file every test loads first does", () => {
    const preload = {
      "bunfig.toml": '[test]\npreload = ["./src/first.ts"]\n',
      "src/first.ts": "export {};\n",
    };
    expect(after({ "src/first.ts": "export const first = 1;\n" }, preload).via).toBe(
      "src/first.ts",
    );
    expect(after({ "bunfig.toml": '[test]\npreload = ["./src/total.ts"]\n' }, preload).via).toBe(
      "bunfig.toml",
    );
  });

  test("a changed fixture beside it may, because nothing shows who reads it", () => {
    for (const fixture of [
      "src/fixtures/orders.json",
      "src/fixtures/input.md",
      "src/__tests__/cases/input.rst",
    ])
      expect(after({ [fixture]: "[]\n", "src/total.ts": "export const total = 2;\n" })).toEqual({
        via: fixture,
        traced: false,
      });
  });

  test("a text for people does not, also in a folder of tests", () => {
    expect(
      after({
        "README.md": "A shop.\n",
        "docs/tests/flaky.md": "None.\n",
        "src/__tests__/README.md": "How to run them.\n",
      }),
    ).toEqual({ via: null });
  });
});

describe("other languages", () => {
  test("Python: a conftest of its folder and a helper do, its module under test does not", () => {
    const files = {
      "shop/__init__.py": "",
      "shop/orders.py": "def keep(): pass\n",
      "shop/main.py": "from shop import orders\n",
      "tests/__init__.py": "",
      "tests/conftest.py": "",
      "tests/support.py": "def open(): pass\n",
      "tests/test_orders.py": "from shop.orders import keep\nfrom tests.support import open\n",
    };
    const after = (edits: Record<string, string>) => sharedBy(files, "tests/test_orders.py", edits);
    expect(after({ "tests/conftest.py": "import os\n" }).via).toBe("tests/conftest.py");
    expect(after({ "tests/support.py": "def open(): return 1\n" }).via).toBe("tests/support.py");
    expect(after({ "shop/orders.py": "def keep(): return 1\n" })).toEqual({ via: null });
  });

  test("Rust: shared test code and the manifest do, the package's own code does not", () => {
    const files = {
      "Cargo.toml": '[package]\nname = "shelf"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "pub mod orders;\n",
      "src/orders.rs": "pub fn keep() {}\n",
      "tests/common/mod.rs": "pub fn open() {}\n",
      "tests/orders.rs": "mod common;\n#[test]\nfn keeps() { shelf::orders::keep(); }\n",
    };
    const after = (edits: Record<string, string>) => sharedBy(files, "tests/orders.rs", edits);
    expect(after({ "tests/common/mod.rs": "pub fn open() { }\n" }).via).toBe("tests/common/mod.rs");
    expect(
      after({
        "Cargo.toml": '[package]\nname = "shelf"\nversion = "0.2.0"\nedition = "2021"\n',
      }).via,
    ).toBe("Cargo.toml");
    expect(after({ "src/orders.rs": "pub fn keep() { }\n" })).toEqual({ via: null });
  });

  test("one that is not traced: whatever looks like shared test code may", () => {
    const files = {
      "go.mod": "module made.up/shop\n",
      "shop/orders.go": "package shop\n",
      "shop/orders_test.go": "package shop\n",
      "shop/helpers_test.go": "package shop\n",
    };
    const after = (edits: Record<string, string>) => sharedBy(files, "shop/orders_test.go", edits);
    expect(after({ "shop/helpers_test.go": "package shop\n\n" })).toEqual({
      via: "shop/helpers_test.go",
      traced: false,
    });
    expect(after({ "shop/orders.go": "package shop\n\n" })).toEqual({ via: null });
  });
});

test("a scan that was asked about no part says nothing of it", () => {
  const { root } = repositoryOf({ "src/a.test.ts": "" });
  commit(root, { "src/a.ts": "" });
  expect(scan(root)).not.toHaveProperty("parts");
});
