/** The scan of Rust and Python projects. Neither tool has to be installed. */
import { afterAll, describe, expect, test } from "bun:test";
import { commit, found, git, removeRepositories, repositoryOf, scan } from "./scan-test-support.js";
import { selectTests } from "./selection.js";

afterAll(removeRepositories);

const crate = (name: string, rest = ""): string =>
  `[package]\nname = "${name}"\nversion = "0.1.0"\n${rest}`;
const UNIT = "#[cfg(test)]\nmod tests {\n  #[test]\n  fn works() {}\n}\n";

/** A workspace in a subfolder with four packages, one built from a folder outside it. */
const rustProject = () =>
  repositoryOf({
    "rust/Cargo.toml":
      '[workspace]\nmembers = ["core", "api", "tools/gen", "quiet"]\n[workspace.dependencies]\nserde = "1"\n',
    "rust/Cargo.lock":
      '[[package]]\nname = "core"\nversion = "0.1.0"\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\n',
    "rust/core/Cargo.toml": crate("core", "[dependencies]\nserde.workspace = true\n"),
    "rust/core/src/lib.rs": `mod parse;\n${UNIT}`,
    "rust/core/src/parse.rs": "pub fn parse() {}\n",
    "rust/core/tests/roundtrip.rs": "#[test]\nfn roundtrip() {}\n",
    "rust/core/tests/data/sample.txt": "sample\n",
    "rust/api/Cargo.toml": crate("api", '[dependencies]\ncore = { path = "../core" }\n'),
    "rust/api/src/lib.rs": UNIT,
    "rust/tools/gen/Cargo.toml": crate("gen", '[lib]\npath = "../../../shared/gen/lib.rs"\n'),
    "shared/gen/lib.rs": `mod emit;\n${UNIT}`,
    "shared/gen/emit.rs": "pub fn emit() {}\n",
    "rust/quiet/Cargo.toml": crate("quiet"),
    "rust/quiet/src/lib.rs": "pub fn quiet() {}\n",
  });

describe("a Rust workspace", () => {
  test("a changed source file reaches its package, and names the packages that depend on it", () => {
    const { root } = rustProject();
    commit(root, { "rust/core/src/parse.rs": "pub fn parse() { }\n" });
    const result = scan(root);
    expect(result.rust).toEqual([
      {
        name: "core",
        directory: "rust/core",
        workspace: "rust",
        command: "cd rust && cargo test -p core",
        via: "rust/core/src/parse.rs",
        hasTests: true,
        dependents: [{ name: "api", directory: "rust/api" }],
      },
    ]);
    expect(result).toMatchObject({ traced: ["rust"], untested: [], direct: [], testFileCount: 4 });
  });

  test("a changed integration test is listed by file, with how to run it alone", () => {
    const { root } = rustProject();
    commit(root, { "rust/core/tests/roundtrip.rs": "#[test]\nfn roundtrip_again() {}\n" });
    const result = scan(root);
    expect(found(result)).toEqual([
      "rust/core/tests/roundtrip.rs: changed rust/core/tests/roundtrip.rs",
    ]);
    expect(result.files).toEqual([
      {
        file: "rust/core/tests/roundtrip.rs",
        package: "rust",
        runner: "cargo",
        run: {
          command: "cargo test -p core {files}",
          cwd: "rust",
          args: ["--test", "roundtrip"],
          byDefault: true,
        },
      },
    ]);
  });

  test("a source folder outside the workspace belongs to the package built from it", () => {
    const { root } = rustProject();
    commit(root, { "shared/gen/emit.rs": "pub fn emit() { }\n" });
    expect(scan(root).rust).toMatchObject([
      { name: "gen", command: "cd rust && cargo test -p gen", via: "shared/gen/emit.rs" },
    ]);
  });

  test("test data reaches its package, and code of a package without tests is named", () => {
    const { root } = rustProject();
    commit(root, {
      "rust/core/tests/data/sample.txt": "other\n",
      "rust/quiet/src/lib.rs": "pub fn quieter() {}\n",
    });
    const result = scan(root);
    expect(result.rust!.map(({ name, hasTests }) => [name, hasTests])).toEqual([
      ["core", true],
      ["quiet", false],
    ]);
    expect(result.untested).toEqual(["rust/quiet/src/lib.rs"]);
  });

  test("a changed dependency reaches the packages that use it, a new version of a member none", () => {
    const { root } = rustProject();
    const lock = (core: string, serde: string) =>
      `[[package]]\nname = "core"\nversion = "${core}"\n\n[[package]]\nname = "serde"\nversion = "${serde}"\n`;
    commit(root, { "rust/Cargo.lock": lock("0.2.0", "1.0.0") });
    expect(scan(root).rust).toBeUndefined();
    commit(root, { "rust/Cargo.lock": lock("0.2.0", "1.0.1") });
    expect(scan(root).rust).toMatchObject([
      { name: "core", via: "rust/Cargo.lock", dependency: true },
    ]);
  });

  test("a later commit runs an integration test again only when it reaches its package", () => {
    const { root } = rustProject();
    const first = commit(root, { "rust/api/src/lib.rs": `${UNIT}// one\n` });
    const since = [{ headRef: first, tests: ["rust/core/tests/roundtrip.rs"] }];
    commit(root, { "rust/api/src/lib.rs": `${UNIT}// two\n` });
    expect(scan(root, { since }).since[0]!.affected).toEqual([]);
    commit(root, { "rust/core/src/parse.rs": "pub fn parse() { }\n" });
    expect(scan(root, { since }).since[0]!.affected).toMatchObject([
      { file: "rust/core/tests/roundtrip.rs", via: "rust/core/src/parse.rs" },
    ]);
  });

  test("an integration test with a harness of its own is a test", () => {
    const { root } = repositoryOf({
      "Cargo.toml": crate("solo", '[[test]]\nname = "golden"\nharness = false\n'),
      "src/lib.rs": "pub fn solo() {}\n",
      "tests/golden.rs": "fn main() {}\n",
    });
    commit(root, { "src/lib.rs": "pub fn solo() { }\n" });
    expect(scan(root).rust).toMatchObject([{ name: "solo", hasTests: true }]);
    commit(root, { "tests/golden.rs": "fn main() { }\n" });
    expect(scan(root).files).toMatchObject([
      { file: "tests/golden.rs", run: { args: ["--test", "golden"] } },
    ]);
  });

  test("packages of one name in two projects are kept apart", () => {
    const { root } = repositoryOf({
      "a/Cargo.toml": crate("core"),
      "a/src/lib.rs": UNIT,
      "b/Cargo.toml": '[workspace]\nmembers = ["core", "api"]\n',
      "b/core/Cargo.toml": crate("core"),
      "b/core/src/lib.rs": UNIT,
      "b/api/Cargo.toml": crate("api", '[dependencies]\ncore = { path = "../core" }\n'),
      "b/api/src/lib.rs": UNIT,
    });
    commit(root, { "a/src/lib.rs": `${UNIT}// a\n`, "b/core/src/lib.rs": `${UNIT}// b\n` });
    expect(
      scan(root).rust!.map(({ command, dependents }) => [
        command,
        dependents.map(({ directory }) => directory),
      ]),
    ).toEqual([
      ["cd a && cargo test -p core", []],
      ["cd b && cargo test -p core", ["b/api"]],
    ]);
  });

  test("a changed toolchain reaches every package it builds", () => {
    const crates = ["one", "two", "three", "four", "five"];
    const { root } = repositoryOf({
      "Cargo.toml": `[workspace]\nmembers = ${JSON.stringify(crates)}\n`,
      "rust-toolchain.toml": '[toolchain]\nchannel = "1.80"\n',
      ...Object.fromEntries(
        crates.flatMap((name) => [
          [`${name}/Cargo.toml`, crate(name)],
          [`${name}/src/lib.rs`, UNIT],
        ]),
      ),
    });
    commit(root, { "rust-toolchain.toml": '[toolchain]\nchannel = "1.81"\n' });
    const result = scan(root);
    expect(result.rust!.map(({ name, sample }) => [name, sample]).sort()).toEqual(
      crates.map((name) => [name, true] as [string, true]).sort(),
    );
    expect(result.setup).toEqual([{ file: "rust-toolchain.toml", packages: 5, tests: 5 }]);
  });

  test("a test target that starts at src/main.rs does not take in the sources beside it", () => {
    const { root } = repositoryOf({
      "Cargo.toml": crate("tool", '[[test]]\nname = "cli"\npath = "src/main.rs"\n'),
      "src/main.rs": `mod util;\n${UNIT}`,
      "src/util.rs": UNIT,
    });
    commit(root, { "src/util.rs": `${UNIT}// changed\n` });
    const result = scan(root, { listed: ["src/util.rs"] });
    expect(result.direct).toEqual([]);
    expect(result.rust).toMatchObject([{ command: "cargo test -p tool", via: "src/util.rs" }]);
    expect(result.files).toMatchObject([{ file: "src/util.rs", run: { args: [] } }]);
  });

  test("documentation examples count only where Cargo runs them", () => {
    const example = "//! ```\n//! assert!(true);\n//! ```\npub fn a() {}\n";
    for (const [lib, runs] of [
      ["", true],
      ["[lib]\ndoctest = false\n", false],
    ] as const) {
      const { root } = repositoryOf({ "Cargo.toml": crate("doc", lib), "src/lib.rs": example });
      commit(root, { "src/lib.rs": `${example}// changed\n` });
      const [reached] = scan(root).rust!;
      expect([reached!.hasTests, reached!.doctests === true]).toEqual([runs, runs]);
    }
  });
});

/** A package in `src/`, with a helper, a conftest and pytest set up in pyproject. */
const pythonProject = (extra: Record<string, string> = {}) =>
  repositoryOf({
    "svc/pyproject.toml":
      '[project]\nname = "svc"\nversion = "1"\ndependencies = ["httpx>=0.27", "attrs"]\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
    "svc/src/svc/__init__.py": "",
    "svc/src/svc/core.py": "def core():\n    return 1\n",
    "svc/src/svc/client.py": "import httpx\nfrom .core import core\n",
    "svc/src/svc/lonely.py": "x = 1\n",
    "svc/tests/conftest.py": "import pytest\n",
    "svc/tests/test_core.py": "from svc.core import core\n\ndef test_core():\n    assert core()\n",
    "svc/tests/test_client.py": "from svc import client\n\ndef test_client():\n    assert client\n",
    "svc/tests/test_other.py": "def test_other():\n    pass\n",
    ...extra,
  });

describe("a Python project", () => {
  test("a changed module lists the test files that import it, with the project's framework", () => {
    const { root } = pythonProject();
    commit(root, { "svc/src/svc/core.py": "def core():\n    return 2\n" });
    const result = scan(root);
    expect(found(result)).toEqual(["svc/tests/test_core.py: imports svc/src/svc/core.py"]);
    expect(result).toMatchObject({ traced: ["python"], testFileCount: 3, untested: [] });
    expect(result.files).toMatchObject([
      {
        file: "svc/tests/test_core.py",
        runner: "python",
        run: { cwd: "svc", args: ["tests/test_core.py"], byDefault: true },
      },
    ]);
    expect(result.files[0]!.run!.command).toMatch(/pytest \{files\}$/);
  });

  test("a changed conftest reaches every test under it, and code without a test is named", () => {
    const { root } = pythonProject();
    commit(root, {
      "svc/tests/conftest.py": "import os\n",
      "svc/src/svc/lonely.py": "x = 2\n",
    });
    const result = scan(root);
    expect(result.direct.map(({ file }) => file).sort()).toEqual([
      "svc/tests/test_client.py",
      "svc/tests/test_core.py",
      "svc/tests/test_other.py",
    ]);
    expect(result.untested).toEqual(["svc/src/svc/lonely.py"]);
  });

  test("a changed conftest is setup: many tests under it are sampled, not all listed", () => {
    const many = Array.from({ length: 40 }, (_, index) => [
      `svc/tests/test_many${index}.py`,
      "def test_many():\n    pass\n",
    ]);
    const { root } = pythonProject(Object.fromEntries(many));
    commit(root, { "svc/tests/conftest.py": "import os\n" });
    const result = scan(root);
    expect(new Set(result.direct.map(({ reason }) => reason))).toEqual(new Set(["setup"]));
    expect(result.setup).toEqual([{ file: "svc/tests/conftest.py", packages: 1, tests: 43 }]);
    expect(selectTests(result).tests).toHaveLength(3);
  });

  test("a deleted module lists the tests that still import it", () => {
    const { root } = pythonProject();
    git(root, "rm", "-q", "svc/src/svc/core.py");
    commit(root, {});
    expect(found(scan(root))).toEqual(["svc/tests/test_core.py: imports svc/src/svc/core.py"]);
  });

  test("a file the project's own pattern leaves out runs only when it is named", () => {
    const { root } = pythonProject({
      "svc/pyproject.toml":
        '[project]\nname = "svc"\nversion = "1"\n[tool.pytest.ini_options]\npython_files = ["check_*.py"]\n',
      "svc/tests/check_core.py": "from svc.core import core\n\ndef test_it():\n    core()\n",
    });
    commit(root, { "svc/src/svc/core.py": "def core():\n    return 2\n" });
    const runs = new Map(scan(root).files.map(({ file, run }) => [file, run!]));
    expect(runs.get("svc/tests/check_core.py")!.byDefault).toBe(true);
    expect(runs.get("svc/tests/test_core.py")).toMatchObject({
      byDefault: false,
      uncollected: true,
    });
  });

  test("a dependency group whose name uv refuses never reaches the command", () => {
    const run = (group: string) => {
      const { root } = pythonProject({
        "svc/uv.lock": "version = 1\n",
        "svc/pyproject.toml": `[project]\nname = "svc"\nversion = "1"\n[dependency-groups]\n"${group}" = ["pytest"]\n`,
      });
      commit(root, { "svc/src/svc/core.py": "def core():\n    return 2\n" });
      const { files, unread } = scan(root);
      return { command: files[0]!.run!.command, unread: unread?.join() ?? "" };
    };
    expect(run("test.all")).toEqual({
      command: "uv run --group test.all pytest {files}",
      unread: "",
    });
    const refused = run("x; touch owned #");
    expect(refused.command).toBe("uv run pytest {files}");
    expect(refused.unread).toContain("a group whose name uv does not accept");
  });

  test("a changed lock file reaches the members of its workspace that name the package", () => {
    const lock = (httpx: string, deep: string) =>
      `[[package]]\nname = "httpx"\nversion = "${httpx}"\n\n[[package]]\nname = "deep"\nversion = "${deep}"\n`;
    const member = (name: string, dependency: string) =>
      `[project]\nname = "${name}"\nversion = "1"\ndependencies = ["${dependency}"]\n`;
    const { root } = repositoryOf({
      "pyproject.toml": '[tool.uv.workspace]\nmembers = ["a", "b"]\n',
      "uv.lock": lock("1.0", "1.0"),
      "a/pyproject.toml": member("a", "httpx"),
      "a/tests/test_a.py": "import httpx\n\ndef test_a():\n    pass\n",
      "b/pyproject.toml": member("b", "attrs"),
      "b/tests/test_b.py": "def test_b():\n    pass\n",
    });
    commit(root, { "uv.lock": lock("1.1", "1.1") });
    const result = scan(root);
    expect(found(result)).toEqual(["a/tests/test_a.py: dependency uv.lock"]);
    expect(result.indirect).toEqual([{ file: "uv.lock", names: ["deep"] }]);
  });

  test("a project without pytest runs with unittest", () => {
    const { root } = repositoryOf({
      "app/__init__.py": "",
      "app/core.py": "def core():\n    return 1\n",
      "tests/__init__.py": "",
      "tests/test_core.py":
        "import unittest\nfrom app.core import core\n\nclass T(unittest.TestCase):\n    def test_it(self):\n        self.assertTrue(core())\n",
    });
    commit(root, { "app/core.py": "def core():\n    return 2\n" });
    const [file] = scan(root).files;
    expect(file!.run!.command).toMatch(/-m unittest \{files\}$/);
    expect(file!.run!.args).toEqual(["tests/test_core.py"]);
  });

  test("a changed dependency puts the tests that use it first; a new version alone reaches none", () => {
    const { root } = pythonProject();
    const manifest = (version: string, httpx: string) =>
      `[project]\nname = "svc"\nversion = "${version}"\ndependencies = ["httpx>=${httpx}", "attrs"]\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n`;
    commit(root, { "svc/pyproject.toml": manifest("2", "0.27") });
    expect(scan(root)).toMatchObject({ direct: [], globalChanges: [] });
    commit(root, { "svc/pyproject.toml": manifest("2", "0.28") });
    const result = scan(root);
    expect(result.globalChanges).toEqual(["svc/pyproject.toml"]);
    const uses = result.direct
      .flatMap(({ file, uses }) => uses!.map((use) => ({ file, ...use })))
      .sort((left, right) => left.distance - right.distance);
    expect(uses[0]).toMatchObject({
      file: "svc/tests/test_client.py",
      reason: "dependency",
      name: "httpx",
    });
  });
});

describe("shared files of a JavaScript project", () => {
  const manifest = (fields: object) => JSON.stringify({ name: "app", ...fields });
  const project = () =>
    repositoryOf({
      "package.json": manifest({ name: "root", workspaces: ["app", "web"], version: "1.0.0" }),
      "bun.lock":
        '{\n  "packages": {\n    "shape-kit": ["shape-kit@3.0.0", ""],\n    "deep": ["deep@1.0.0", ""],\n  }\n}\n',
      "app/package.json": manifest({
        version: "1.0.0",
        scripts: { "build:app": "one" },
        dependencies: { "shape-kit": "^3" },
        exports: { "./core": "./src/core.ts" },
      }),
      "app/src/core.ts": 'import { shape } from "shape-kit";\nexport const core = shape;\n',
      "app/src/core.test.ts": 'import { core } from "./core";\ntest("core", () => core);\n',
      "app/src/plain.test.ts": 'test("plain", () => {});\n',
      "app/src/tasks.test.ts": 'test("tasks", () => run("build:app"));\n',
      "web/package.json": manifest({ name: "web" }),
      "web/src/a.test.ts": 'test("a", () => {});\n',
      "web/src/b.test.ts": 'test("b", () => {});\n',
    });
  const changed = (fields: object) =>
    manifest({
      version: "1.0.0",
      scripts: { "build:app": "one" },
      dependencies: { "shape-kit": "^3" },
      exports: { "./core": "./src/core.ts" },
      ...fields,
    });

  test("a new version concerns no test and is no code change", () => {
    const { root } = project();
    commit(root, { "app/package.json": changed({ version: "1.0.1" }) });
    expect(scan(root)).toMatchObject({ direct: [], globalChanges: [], untested: [] });
  });

  test("a changed script reaches the tests that name it", () => {
    const { root } = project();
    commit(root, { "app/package.json": changed({ scripts: { "build:app": "two" } }) });
    expect(found(scan(root))).toEqual(["app/src/tasks.test.ts: script app/package.json"]);
  });

  test("a changed entry point reaches the tests of the file behind it", () => {
    const { root } = project();
    commit(root, { "app/package.json": changed({ exports: { "./main": "./src/core.ts" } }) });
    const [use] = scan(root).direct;
    expect(use).toMatchObject({ file: "app/src/core.test.ts", via: "app/package.json" });
    expect(use!.uses![0]!.name).toBe("app/src/core.ts");
  });

  test("a changed dependency reaches the package that uses it, nearest tests first", () => {
    const { root } = project();
    commit(root, {
      "bun.lock":
        '{\n  "packages": {\n    "shape-kit": ["shape-kit@3.0.1", ""],\n    "deep": ["deep@1.0.0", ""],\n  }\n}\n',
    });
    const result = scan(root);
    const order = result.direct
      .map(({ file, uses }) => ({ file, distance: uses![0]!.distance }))
      .sort((left, right) => left.distance - right.distance)
      .map(({ file }) => file);
    expect(order[0]).toBe("app/src/core.test.ts");
    expect(order.every((file) => file.startsWith("app/"))).toBe(true);
    expect(result.indirect).toBeUndefined();
  });

  test("a package nobody names is reported, not tested", () => {
    const { root } = project();
    commit(root, {
      "bun.lock":
        '{\n  "packages": {\n    "shape-kit": ["shape-kit@3.0.0", ""],\n    "deep": ["deep@1.1.0", ""],\n  }\n}\n',
    });
    expect(scan(root)).toMatchObject({
      direct: [],
      indirect: [{ file: "bun.lock", names: ["deep"] }],
    });
  });

  test("a changed test setup samples each package it reaches", () => {
    const { root } = project();
    commit(root, { "bunfig.toml": '[test]\npreload = ["./setup.ts"]\n' });
    const result = scan(root);
    expect(result.setup).toEqual([{ file: "bunfig.toml", packages: 2, tests: 5 }]);
    expect(new Set(result.direct.flatMap(({ uses }) => uses!.map(({ group }) => group)))).toEqual(
      new Set(["setup:app", "setup:web"]),
    );
  });
});

describe("tests that search source files", () => {
  const project = () =>
    repositoryOf({
      "src/ui/button.ts": "export const button = 1;\n",
      "src/api/route.ts": "export const route = 1;\n",
      "tests/style.test.ts":
        'import { readdirSync } from "node:fs";\nimport path from "node:path";\nconst ui = path.join(import.meta.dir, "../src/ui");\ntest("style", () => readdirSync(ui));\n',
      "tests/temporary.test.ts":
        'import { readdirSync } from "node:fs";\ntest("temporary", () => readdirSync(made()));\n',
      "tests/test_headers.py":
        'from pathlib import Path\nROOT = Path(__file__).parent.parent\n\ndef test_headers():\n    assert list(ROOT.glob("src/api/*.ts"))\n',
    });

  test("are listed when a file they search changes, and only then", () => {
    const { root } = project();
    commit(root, { "src/ui/button.ts": "export const button = 2;\n" });
    expect(found(scan(root))).toEqual(["tests/style.test.ts: searches src/ui/button.ts"]);
    commit(root, { "src/ui/button.ts": "export const button = 1;\n", "src/api/route.ts": "\n" });
    expect(found(scan(root))).toEqual(["tests/test_headers.py: searches src/api/route.ts"]);
  });

  test("run again when a later commit changes a file they search", () => {
    const { root } = project();
    const first = commit(root, { "src/api/route.ts": "export const route = 2;\n" });
    commit(root, { "src/ui/button.ts": "export const button = 3;\n" });
    const [since] = scan(root, {
      since: [{ headRef: first, tests: ["tests/style.test.ts", "tests/test_headers.py"] }],
    }).since;
    expect(since!.affected).toContainEqual({
      file: "tests/style.test.ts",
      via: "src/ui/button.ts",
      reason: "searches",
    });
  });
});

test("tests in a language the scan does not follow count towards the suite", () => {
  const { root } = repositoryOf({
    "a.test.ts": 'test("a", () => {});\n',
    "pkg/server_test.go": "package pkg\n",
    "ios/AppTests.swift": "\n",
  });
  commit(root, { "readme.md": "# Hello\n" });
  expect(scan(root).testFileCount).toBe(3);
});

test("a quoted sentence is found through its formatting and line breaks", () => {
  const { root } = repositoryOf({
    "AGENTS.md": "# Rules\n\n- Run the **full\n  suite** on every pull request.\n",
  });
  commit(root, { "a.ts": "export {};\n" });
  const quotes = ["Run the full suite on every pull request.", "Run everything twice."];
  expect(scan(root, { quotes }).quotes).toEqual([
    {
      text: quotes[0]!,
      file: "AGENTS.md",
      passages: [{ file: "AGENTS.md", text: "- Run the **full\n  suite** on every pull request." }],
    },
    { text: quotes[1]!, file: null },
  ]);
});

test("a quote comes back with the text around it, which may hold its condition", () => {
  const { root } = repositoryOf({
    "AGENTS.md": [
      "# Tests",
      "",
      "Keep it small. When the scheduler changes,",
      "run the full suite.",
      "",
      "For scheduler changes:",
      "",
      "- Lint.",
      "- Run the full suite.",
      "",
      "| Scheduler | Run the full suite |",
      "| Docs | Nothing |",
      "",
    ].join("\n"),
  });
  commit(root, { "a.ts": "export {};\n" });
  expect(scan(root, { quotes: ["Run the full suite"] }).quotes![0]!.passages).toEqual([
    { file: "AGENTS.md", text: "Keep it small. When the scheduler changes,\nrun the full suite." },
    { file: "AGENTS.md", text: "- Run the full suite.", intro: "For scheduler changes:" },
    { file: "AGENTS.md", text: "| Scheduler | Run the full suite |" },
  ]);
});

test("a quote comes back from every file that holds it, the instructions first", () => {
  const { root } = repositoryOf({
    "AGENTS.md": "Run the full suite.\n",
    "docs/guide.md": "For a release, run the full suite.\n",
    "packages/web/AGENTS.md": "When the scheduler changes, run\n\nthe full suite.\n",
  });
  commit(root, { "a.ts": "export {};\n" });
  const text = "run the full suite";
  expect(scan(root, { quotes: [text] }).quotes).toEqual([
    {
      text,
      file: "AGENTS.md",
      passages: [
        { file: "AGENTS.md", text: "Run the full suite." },
        // It runs over two paragraphs here, so only its own words are known.
        { file: "packages/web/AGENTS.md", text },
        { file: "docs/guide.md", text: "For a release, run the full suite." },
      ],
    },
  ]);
});

test("only a manifest whose dependencies changed counts as a dependency change", () => {
  const manifest = (fields: object) => JSON.stringify({ name: "a", ...fields });
  const { root } = repositoryOf({
    "package.json": manifest({ scripts: { build: "x" }, dependencies: { left: "1.0.0" } }),
  });
  commit(root, {
    "package.json": manifest({ scripts: { build: "y" }, dependencies: { left: "1.0.0" } }),
  });
  expect(scan(root).dependencyFiles).toBeUndefined();
  commit(root, {
    "package.json": manifest({ scripts: { build: "y" }, dependencies: { left: "2.0.0" } }),
  });
  expect(scan(root).dependencyFiles).toEqual(["package.json"]);
});
