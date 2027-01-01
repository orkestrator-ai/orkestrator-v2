import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPOSITORY_GUARDS, runGuards } from "../../scripts/guards";
import {
  checkPrivateNames,
  DEFAULT_PRIVATE_NAMES_FILE,
  findPrivateNames,
  parsePrivateNames,
  PRIVATE_NAMES_FILE_ENV,
  readPrivateNames,
} from "../source-guards/private-names";
import { RepositoryIndex, type CommitIndex } from "../source-guards/repository-index";

// The guard reads this file too, so planted home folders and tailnet addresses
// are put together from parts. The listed names are invented.
const HOME = "/home/";
const USERS = "/Users/";
const TAILNET = ".ts.net";
const ADDRESS = ["100", "71", "20", "9"].join(".");
const ADDRESS_V6 = ["fd7a:115c:a1e0", "ab12:4843:cd96:6258:1f2e"].join(":");

/** An in-memory listing with no links and nothing staged; real ones need Git (below). */
function index(files: Record<string, string | null>): CommitIndex {
  return {
    files: Object.keys(files).sort(),
    read: (relative) => files[relative] ?? null,
    exists: (relative) => typeof files[relative] === "string",
    linkTarget: () => null,
    staged: () => new Map(),
  };
}

const NAMES = parsePrivateNames("# my machines\n\nquillfen\nquillfen2\nplum-desk\nthe otter\n");
const found = (files: Record<string, string | null>) =>
  findPrivateNames(index(files), NAMES).map(({ file, line, what }) => `${file}:${line} ${what}`);
const foundIn = (text: string) => found({ "a.md": text }).length > 0;

let root: string;
let config: string;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "private-names-root-"));
  config = mkdtempSync(path.join(os.tmpdir(), "private-names-config-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(config, { recursive: true, force: true });
});

describe("listed names", () => {
  test("a list holds one name per line, with comments and blank lines skipped", () => {
    expect(NAMES).toEqual([
      { name: "quillfen", line: 3 },
      { name: "quillfen2", line: 4 },
      { name: "plum-desk", line: 5 },
      { name: "the otter", line: 6 },
    ]);
    expect(parsePrivateNames("A-Host\r\na-host\r\n")).toEqual([{ name: "a-host", line: 1 }]);
  });

  test("a finding gives the file, the line and the list's line, never the name", () => {
    const problems = checkPrivateNames(
      index({ "docs/run.md": "# Run\n\nMeasured on Quillfen.\n", "src/a.ts": "const host = 1;\n" }),
      root,
      undefined,
      { [PRIVATE_NAMES_FILE_ENV]: writeList("quillfen\n") },
    );
    expect(problems).toEqual(["docs/run.md:3 holds a private name (line 1 of the private list)"]);
  });

  test("two names on one line are two findings, and one name twice is one", () => {
    expect(found({ "a.md": "quillfen and plum-desk, then quillfen\n" })).toEqual([
      "a.md:1 a private name (line 3 of the private list)",
      "a.md:1 a private name (line 5 of the private list)",
    ]);
  });

  test("a name in a path is found, and the path is printed without it", () => {
    expect(found({ "docs/plum-desk-run.md": "fine\nquillfen\n" })).toEqual([
      "docs/[private name]-run.md:0 a private name (line 5 of the private list)",
      "docs/[private name]-run.md:2 a private name (line 3 of the private list)",
    ]);
    const [problem] = checkPrivateNames(index({ "logs/quillfen.txt": "" }), root, undefined, {
      [PRIVATE_NAMES_FILE_ENV]: writeList("quillfen\n"),
    });
    expect(problem).toBe(
      "logs/[private name].txt: the path holds a private name (line 1 of the private list)",
    );
  });

  test("listed names that overlap in a path share one mask, whatever their order", () => {
    for (const list of ["birch\nbirch-hq\n", "birch-hq\nbirch\n"])
      expect(
        findPrivateNames(index({ "docs/birch-hq.md": "" }), parsePrivateNames(list)).map(
          ({ file, line }) => `${file}:${line}`,
        ),
      ).toEqual(["docs/[private name].md:0", "docs/[private name].md:0"]);
  });

  test("a name twice in a path is one finding, with both masked", () => {
    expect(found({ "quillfen/quillfen.md": "" })).toEqual([
      "[private name]/[private name].md:0 a private name (line 3 of the private list)",
    ]);
  });

  test("hyphens, underscores, capitals and escapes end a word", () => {
    for (const text of [
      "id: quillfen-1",
      "quillfen_seen",
      "quillfenSeen = true",
      "onQuillfen()",
      "#quillfens-disk",
      '"first\\nquillfen"',
      "path%2Fquillfen",
      "\x1b[31mquillfen",
      "\\x1b[31mquillfen",
      "\\u001b[1;31mquillfen",
      "\\u{1b}[38;2;255;255;255mquillfen",
      "\\033[0mquillfen",
      "QUILLFEN",
    ])
      expect({ text, hit: foundIn(text) }).toEqual({ text, hit: true });
  });

  test("a longer word that contains a name is not the name", () => {
    for (const text of ["quillfenny", "aquillfen", "quillfen3", "plum desk", "the otterhound"])
      expect({ text, hit: foundIn(text) }).toEqual({ text, hit: false });
    expect(found({ "a.md": "quillfen2" })).toEqual([
      "a.md:1 a private name (line 4 of the private list)",
    ]);
  });

  test("a name of several words is found across a line break", () => {
    expect(found({ "a.md": "ran on the\notter, twice\n" })).toEqual([
      "a.md:1 a private name (line 6 of the private list)",
    ]);
  });

  test("binary files, files with NUL bytes and deleted files are not read", () => {
    expect(found({ "a.png": "quillfen", "b.dat": "\0quillfen", "quillfen-gone.md": null })).toEqual(
      [],
    );
  });
});

describe("forms that need no list", () => {
  const forms = (text: string) =>
    findPrivateNames(index({ "a.md": text }), []).map(({ line, what }) => `${line} ${what}`);

  test("home folders with an account name", () => {
    for (const text of [
      `cd ${HOME}quill/project`,
      `"${USERS}quill/Library"`,
      `file://${HOME}quill`,
      ["C:", "Users", "quill"].join("\\"),
      ["c:", "users", "quill"].join("\\"),
      ["C:", "USERS", "quill"].join("\\\\"),
      ["c:", "uSeRs", "quill"].join("/"),
      // Straight after an escape, whose last letter is no part of the path.
      `"first\\n${HOME}quill"`,
      `"first\\t${USERS}quill"`,
      `"first\\n${["C:", "Users", "quill"].join("\\\\")}"`,
      `\\x1b[32m${HOME}quill`,
    ])
      expect({ text, forms: forms(text) }).toEqual({
        text,
        forms: ["1 a home folder with an account name"],
      });
  });

  test("example home folders, and folders that are not homes, pass", () => {
    for (const text of [
      "/home/me/x",
      "/Users/me",
      "/home/bun/app",
      "~/projects",
      "a/home/quill",
      "/users/quill",
    ])
      expect({ text, forms: forms(text) }).toEqual({ text, forms: [] });
    expect(forms(`${HOME}<you>/x ${HOME}$USER ${HOME}`)).toEqual([]);
  });

  test("tailnet addresses and names", () => {
    expect(forms(`\nhttp://${ADDRESS}:3000`)).toEqual(["2 a tailnet address"]);
    expect(forms(`[${ADDRESS_V6}]`)).toEqual(["1 a tailnet address"]);
    expect(forms(`https://box.tail1a2b3${TAILNET}/`)).toEqual(["1 a tailnet name"]);
  });

  test("a form in a path is found and masked, in the findings of the text too", () => {
    const inPath = (file: string, text: string) =>
      checkPrivateNames(index({ [file]: text }), root, undefined, { HOME: config });
    expect(inPath(`logs/${ADDRESS}.txt`, "clean\n")).toEqual([
      "logs/[private name].txt: the path holds a tailnet address",
    ]);
    expect(inPath(`logs/${ADDRESS}.txt`, `\n${HOME}quill\n`)).toEqual([
      "logs/[private name].txt: the path holds a tailnet address",
      "logs/[private name].txt:2 holds a home folder with an account name",
    ]);
    expect(inPath(`logs/${ADDRESS_V6}.txt`, "")).toEqual([
      "logs/[private name].txt: the path holds a tailnet address",
    ]);
    // The machine's own name in front of the tailnet's goes too.
    expect(inPath(`logs/box.tail1a2b3${TAILNET}.txt`, "")).toEqual([
      "logs/[private name].txt: the path holds a tailnet name",
    ]);
    expect(inPath("logs/100.64.0.7.txt", "clean\n")).toEqual([]);
  });

  test("example addresses, and addresses outside the tailnet range, pass", () => {
    for (const text of [
      "100.64.0.7",
      "100.64.0.0/10",
      "100.100.100.100",
      "100.63.1.1",
      "100.128.1.1",
      "1.100.71.20.9",
      "fd7a:115c:a1e0::/48",
      "fd7a:115c:a1e0::1",
      "box.example.ts.net",
      "*.ts.net",
    ])
      expect({ text, forms: forms(text) }).toEqual({ text, forms: [] });
  });
});

describe("a file that cannot be read", () => {
  const denied = (what: string) =>
    Object.assign(new Error(`EACCES: permission denied, ${what} '${HOME}quill/quillfen.md'`), {
      code: "EACCES",
    });

  test("fails the guard with a masked path and the error's code alone", () => {
    for (const method of ["exists", "linkTarget", "read"] as const) {
      const problems = checkPrivateNames(
        {
          ...index({ "docs/quillfen.md": "" }),
          [method]: () => {
            throw denied(method);
          },
        },
        root,
        undefined,
        { [PRIVATE_NAMES_FILE_ENV]: writeList("quillfen\n") },
      );
      expect({ method, problems }).toEqual({
        method,
        problems: [
          "docs/[private name].md: the path holds a private name (line 1 of the private list)",
          "docs/[private name].md could not be checked: EACCES",
        ],
      });
    }
  });

  test("a failed look at the staged versions fails too, and the files are still checked", () => {
    const problems = checkPrivateNames(
      {
        ...index({ "a.md": `${HOME}quill\n` }),
        staged: () => {
          throw new Error(`git diff failed in ${HOME}quill/project`);
        },
      },
      root,
      undefined,
      { HOME: config },
    );
    expect(problems).toEqual([
      "the staged versions could not be checked: unknown error",
      "a.md:1 holds a home folder with an account name",
    ]);
  });
});

describe("what Git would commit", () => {
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  };
  const write = (file: string, text: string) => writeFileSync(path.join(root, file), text);
  const check = (list = "quillfen\n") =>
    checkPrivateNames(RepositoryIndex.fromGit(root), root, undefined, {
      [PRIVATE_NAMES_FILE_ENV]: writeList(list),
    });
  beforeEach(() => git("init", "-q", "-b", "main"));

  test("a name that is staged and gone from the working copy is found until it is staged again", () => {
    write("a.md", "first\nran on quillfen\n");
    write("other.md", "clean\n");
    git("add", ".");
    write("a.md", "first\nran on a laptop\n");
    write("other.md", "still clean\n");
    expect(check()).toEqual(["a.md:2 (staged) holds a private name (line 1 of the private list)"]);
    git("add", ".");
    expect(check()).toEqual([]);
  });

  test("a match in both versions is reported once, and one on another line as well", () => {
    write("a.md", "quillfen\nclean\nquillfen\n");
    git("add", ".");
    write("a.md", "quillfen\nclean\nedited\n");
    expect(check()).toEqual([
      "a.md:1 holds a private name (line 1 of the private list)",
      "a.md:3 (staged) holds a private name (line 1 of the private list)",
    ]);
  });

  test("a staged file deleted from the working tree is still read, and its path masked", () => {
    write("quillfen.md", `${HOME}quill\n`);
    write("quillfen.png", "quillfen");
    git("add", ".");
    for (const file of ["quillfen.md", "quillfen.png"]) rmSync(path.join(root, file));
    expect(check()).toEqual([
      "[private name].md: the path holds a private name (line 1 of the private list)",
      "[private name].md:1 (staged) holds a home folder with an account name",
      "[private name].png: the path holds a private name (line 1 of the private list)",
    ]);
  });

  test("a symbolic link's target is read, dangling, untracked or only staged", () => {
    const link = path.join(root, "tools.png");
    symlinkSync(`${HOME}quill/tools`, link);
    const problem = "the link's target holds a home folder with an account name";
    expect(check("")).toEqual([`tools.png: ${problem}`]);
    git("add", ".");
    expect(check("")).toEqual([`tools.png: ${problem}`]);
    rmSync(link);
    symlinkSync("../quillfen", link);
    expect(check()).toEqual([
      "tools.png: the link's target holds a private name (line 1 of the private list)",
      `tools.png (staged): ${problem}`,
    ]);
    rmSync(link);
    symlinkSync("docs", link);
    git("add", ".");
    expect(check()).toEqual([]);
  });
});

describe("where the list is read from", () => {
  const plantedRoot = () =>
    index({ "a.md": `quillfen\n${HOME}quill\n`, "b.md": `ssh ${ADDRESS}\n` });

  test("without a list the guard says so once and still reports the forms", () => {
    const notes: string[] = [];
    const problems = checkPrivateNames(plantedRoot(), root, (line) => notes.push(line), {
      HOME: config,
    });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("machine names were not checked");
    expect(notes[0]).toContain(DEFAULT_PRIVATE_NAMES_FILE);
    expect(problems).toEqual([
      "a.md:2 holds a home folder with an account name",
      "b.md:1 holds a tailnet address",
    ]);
  });

  test("the default is under XDG_CONFIG_HOME, or ~/.config without it", () => {
    const inXdg = path.join(config, "orkestrator-dev");
    const inHome = path.join(config, "home", ".config", "orkestrator-dev");
    for (const directory of [inXdg, inHome]) mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(inXdg, "private-names.txt"), "from-xdg\n");
    writeFileSync(path.join(inHome, "private-names.txt"), "from-home\n");
    const home = path.join(config, "home");
    expect(readPrivateNames(root, { HOME: home, XDG_CONFIG_HOME: config }).names).toEqual([
      { name: "from-xdg", line: 1 },
    ]);
    expect(readPrivateNames(root, { HOME: home }).names).toEqual([{ name: "from-home", line: 1 }]);
  });

  test("an empty list counts as no list", () => {
    const list = readPrivateNames(root, { [PRIVATE_NAMES_FILE_ENV]: writeList("# later\n\n") });
    expect(list.names).toEqual([]);
    expect(list.missing).toContain("holds no names");
  });

  test("a list inside the repository fails, without printing where it is", () => {
    // A folder whose name starts with two dots is not the parent folder.
    mkdirSync(path.join(root, "..local"));
    for (const name of ["names.txt", "..names.txt", "..local/names.txt"]) {
      const inside = path.join(root, name);
      writeFileSync(inside, "quillfen\n");
      const problems = checkPrivateNames(index({}), root, undefined, {
        [PRIVATE_NAMES_FILE_ENV]: inside,
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("is inside the repository");
      expect(problems[0]).not.toContain(root);
    }
  });

  test("a list beside the repository is outside it, whatever its folder is called", () => {
    const repository = path.join(root, "repository");
    const beside = path.join(root, "..local");
    for (const directory of [repository, beside]) mkdirSync(directory);
    writeFileSync(path.join(beside, "names.txt"), "quillfen\n");
    expect(
      readPrivateNames(repository, { [PRIVATE_NAMES_FILE_ENV]: path.join(beside, "names.txt") }),
    ).toEqual({ names: [{ name: "quillfen", line: 1 }] });
  });

  test("a list that cannot be read fails instead of passing unchecked", () => {
    const list = writeList("quillfen\n");
    // A directory fails to read for every user; file modes do not stop root.
    for (const unreadable of process.getuid?.() === 0 ? [config] : [config, list]) {
      if (unreadable === list) chmodSync(list, 0o000);
      const problems = checkPrivateNames(index({}), root, undefined, {
        [PRIVATE_NAMES_FILE_ENV]: unreadable,
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("cannot be read");
      expect(problems[0]).not.toContain(config);
    }
  });
});

test("the guard stage runs the check and prints its note as a NOTE line", async () => {
  expect(REPOSITORY_GUARDS.map((guard) => guard.id)).toContain("private-names");
  const lines: string[] = [];
  const status = await runGuards({
    guards: [
      {
        id: "private-names",
        description: "names",
        advice: "advice",
        run: ({ note }) => checkPrivateNames(index({}), root, note, { HOME: config }),
      },
    ],
    registerTests: false,
    log: (line) => lines.push(line),
  });
  expect(status).toBe(0);
  expect(lines.filter((line) => line.startsWith("NOTE private-names: "))).toHaveLength(1);
});

function writeList(text: string): string {
  const file = path.join(config, "list.txt");
  writeFileSync(file, text);
  return file;
}
