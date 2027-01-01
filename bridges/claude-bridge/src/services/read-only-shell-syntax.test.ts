import { describe, expect, test } from "bun:test";
import {
  parseReadOnlyShell,
  quoteShellWord,
  serializeShellList,
  type ShellListItem,
} from "./read-only-shell-syntax.js";

/** The parsed list, or null when it is refused. */
function parse(command: string): ShellListItem[] | null {
  return parseReadOnlyShell(command).items ?? null;
}

/** The words of each command, flattened across the list, for compact expectations. */
function commands(items: ShellListItem[] | null): string[][] | null {
  return items ? items.flatMap((item) => item.pipeline) : null;
}

describe("parseReadOnlyShell", () => {
  test("quoted words decode to exactly the words the shell passes on", () => {
    const cases: [string, string[]][] = [
      [`grep -n "a\\|b" file`, ["grep", "-n", "a\\|b", "file"]],
      [`grep -n 'foo bar' x`, ["grep", "-n", "foo bar", "x"]],
      [`sed -n '1,$p' x`, ["sed", "-n", "1,$p", "x"]],
      [`grep "say \\"hi\\" \\\\ \\$x"`, ["grep", 'say "hi" \\ $x']],
      [`grep ''`, ["grep", ""]],
      [`git log --format=%h\\ %s`, ["git", "log", "--format=%h %s"]],
      [`git log "--format=%h %s"`, ["git", "log", "--format=%h %s"]],
      [`grep a'b'"c"d`, ["grep", "abcd"]],
      [`grep "*.ts [x] (y) {z} <w> ; && | ~"`, ["grep", "*.ts [x] (y) {z} <w> ; && | ~"]],
      [`git show HEAD~1:a.ts`, ["git", "show", "HEAD~1:a.ts"]],
      [`grep a#b c`, ["grep", "a#b", "c"]],
      // zsh would read a leading `=` as a program's path; it runs quoted.
      [`echo ===`, ["echo", "==="]],
      // A `$` that starts no expansion.
      [`grep "foo$" x`, ["grep", "foo$", "x"]],
      [`grep "a$|b$" x`, ["grep", "a$|b$", "x"]],
      [`grep foo$ x`, ["grep", "foo$", "x"]],
      [`find . ! -name x`, ["find", ".", "!", "-name", "x"]],
    ];
    for (const [command, words] of cases) {
      expect({ command, words: commands(parse(command)) }).toEqual({
        command,
        words: [words],
      });
    }
  });

  test("lists and pipelines keep their operators", () => {
    expect(parse("git diff a..b --stat; git log -1 && ls || pwd")).toEqual([
      { pipeline: [["git", "diff", "a..b", "--stat"]] },
      { operator: ";", pipeline: [["git", "log", "-1"]] },
      { operator: "&&", pipeline: [["ls"]] },
      { operator: "||", pipeline: [["pwd"]] },
    ]);
    expect(parse("git show a:b | grep -n x | wc -l\ncat y\n")).toEqual([
      {
        pipeline: [
          ["git", "show", "a:b"],
          ["grep", "-n", "x"],
          ["wc", "-l"],
        ],
      },
      { operator: ";", pipeline: [["cat", "y"]] },
    ]);
    // A newline after `&&`, `||` or `|` continues the command.
    expect(commands(parse("ls &&\n  pwd |\n wc"))).toEqual([["ls"], ["pwd"], ["wc"]]);
    expect(commands(parse("ls;"))).toEqual([["ls"]]);
  });

  test("a whole-command assignment is substituted into later commands and dropped", () => {
    expect(
      parse('D=.orkestrator/review; cat $D/a.txt "${D}/b c.txt"\nB=HEAD~1 && git diff $B..HEAD'),
    ).toEqual([
      { pipeline: [["cat", ".orkestrator/review/a.txt", ".orkestrator/review/b c.txt"]] },
      { operator: ";", pipeline: [["git", "diff", "HEAD~1..HEAD"]] },
    ]);
    // Single quotes do not expand.
    expect(commands(parse("D=x; grep '$D' f"))).toEqual([["grep", "$D", "f"]]);
  });

  test("anything whose words are not known before it runs is refused", () => {
    for (const command of [
      "cat a > b",
      "cat < a",
      "ls &",
      "ls & rm x",
      "cat a |& wc",
      "echo $(rm x)",
      "echo `rm x`",
      'echo "$(rm x)"',
      'echo "`rm x`"',
      "echo $HOME",
      "echo ${HOME}",
      'echo "$HOME"',
      "echo $1",
      "echo $?",
      "echo $[1+1]",
      "echo $'a'",
      "for f in a b",
      "if ls",
      "D=x; echo ${D:-y}",
      "(ls)",
      "{ ls; }",
      "echo {1..3}",
      "echo {a,b",
      "! ls",
      "ls # comment",
      "cat ~/.ssh/id",
      "cat --file=~/x",
      "cat a:~/x",
      "cat {~,x}/y",
      "ls \\\npwd",
      "cat 'unterminated",
      'cat "unterminated',
      "ls ;; pwd",
      "; ls",
      "ls && ",
      "ls ||",
      "ls |",
      "| ls",
      "ls | | wc",
      "ls\r",
      // Assignments only where they are certain to run, and never alone.
      "D=x",
      "ls && D=x; cat $D",
      "D=x || cat $D",
      "D='a b'; cat $D",
      "D=*; cat $D",
      "cat $D; D=x",
      "D=x cat $D",
    ]) {
      expect({ command, parsed: parse(command) }).toEqual({ command, parsed: null });
    }
  });

  test("an assignment that is not a whole command stays a word for the policy to judge", () => {
    expect(commands(parse("D=x cat y"))).toEqual([["D=x", "cat", "y"]]);
    expect(commands(parse('"D"=x'))).toEqual([["D=x"]]);
    expect(commands(parse("ls | D=x"))).toEqual([["ls"], ["D=x"]]);
  });
});

describe("brace lists, file patterns and redirections", () => {
  test("a brace list becomes its words, and braces without a comma are text", () => {
    const cases: [string, string[]][] = [
      ["cat src/{a,b}.ts", ["cat", "src/a.ts", "src/b.ts"]],
      ["cat {a,b}.{x,y}", ["cat", "a.x", "a.y", "b.x", "b.y"]],
      ["cat a{,.bak} {b,}", ["cat", "a", "a.bak", "b"]],
      ["cat {a,b{c,d}}", ["cat", "a", "bc", "bd"]],
      ["git show HEAD@{1}", ["git", "show", "HEAD@{1}"]],
      ["cat '{a,b}' \"{c,d}\" \\{e,f}", ["cat", "{a,b}", "{c,d}", "{e,f}"]],
    ];
    for (const [command, words] of cases) {
      expect({ command, words: commands(parse(command)) }).toEqual({ command, words: [words] });
    }
    // A small word may not become an unbounded command.
    const words = "{a,b}".repeat(9);
    expect(parseReadOnlyShell(`echo ${words}`).refused?.construct).toContain("more than 256 words");
    expect(parseReadOnlyShell(`echo ${"{".repeat(65)}`).refused).toBeDefined();
  });

  test("what variables and brace lists become is bounded before it is built", () => {
    const refused = (command: string) => parseReadOnlyShell(command).refused?.construct;
    const value = "x".repeat(1_000);
    // 256 words, which the word limit allows, of 1,008 characters each.
    expect(refused(`D=${value}; echo $D${"{a,b}".repeat(8)}`)).toContain("a brace list that");
    expect(refused(`D=${value}; echo {$D${"{a,b}".repeat(8)},c}`)).toContain("a brace list that");
    expect(refused(`D=${value}; echo ${"$D".repeat(100)}`)).toContain("variables that become");
    // The words and commands of one command share the budget.
    expect(refused(`D=${value}; ${"echo $D; ".repeat(100)}`)).toContain("variables that become");
    expect(refused(`echo ${`${value}{a,b,c,d} `.repeat(20)}`)).toContain("a brace list that");
    expect(refused(`D=${value}; cat $D/{a,b}{c,d} $D`)).toBeUndefined();
  });

  test("only an unquoted pattern is reported as one, and its text is kept", () => {
    expect(parse("cat a | grep -n x *.ts 'b*' c\\? [ab].md")).toEqual([
      {
        pipeline: [
          ["cat", "a"],
          ["grep", "-n", "x", "*.ts", "b*", "c?", "[ab].md"],
        ],
        patterns: [
          expect.objectContaining({ stage: 1, word: 3 }),
          expect.objectContaining({ stage: 1, word: 6 }),
        ],
      },
    ]);
    // An unclosed bracket is text, and so is a pattern nobody expanded.
    expect(parse("grep a[ x")?.[0]?.patterns).toBeUndefined();
    expect(serializeShellList(parse("cat *.ts")!)).toBe("cat '*.ts'");
  });

  test("output goes to /dev/null or the other stream, in one spelling", () => {
    const cases: [string, string][] = [
      ["ls x 2>/dev/null", "ls x 2>/dev/null"],
      ["ls x 2> /dev/null | wc -l", "ls x 2>/dev/null | wc -l"],
      ["ls x 2>&1 | head", "ls x 2>&1 | head"],
      ["ls x >/dev/null 2>&1 && pwd", "ls x >/dev/null 2>&1 && pwd"],
      ["ls x 1>>/dev/null;pwd", "ls x >/dev/null; pwd"],
      ["ls x &>/dev/null", "ls x >/dev/null 2>&1"],
      ["echo x >&2", "echo x >&2"],
      ["2>/dev/null ls x", "ls x 2>/dev/null"],
      // Only a bare digit names a stream; any other word is an argument.
      ["ls a2>/dev/null", "ls a2 >/dev/null"],
      ["ls '2'>/dev/null", "ls 2 >/dev/null"],
    ];
    for (const [command, runs] of cases) {
      const items = parse(command);
      expect({ command, runs: items && serializeShellList(items) }).toEqual({ command, runs });
    }
  });

  test("any other redirection is refused by name", () => {
    for (const [command, construct] of [
      ["ls > out", "`> out`"],
      ["ls >/dev/null2", "`>/dev/null2`"],
      ["ls >/dev/nullx", "`>/dev/nullx`"],
      ["ls >/dev/null/../x", "`>/dev/null/../x`"],
      ["ls >/dev/sda", "`>/dev/sda`"],
      ["ls >'/dev/null'x", "`>'/dev/null'x`"],
      ["ls 2>err", "`2>err`"],
      ["ls >>log", "`>>log`"],
      ["ls >|out", "`>|out`"],
      ["ls &>out", "`&>out`"],
      ["ls >&out", "`>&out`"],
      ["ls 2>&1x", "`2>&1x`"],
      ["ls 3>/dev/null", "`3>/dev/null`"],
      ["ls 2>&3", "`2>&3`"],
      ["ls 2>&-", "`2>&-`"],
      ["cat <in", "`<`"],
      ["cat <(ls)", "`<`"],
      ["cat <<EOF", "`<`"],
      ["ls |& cat", "`|&`"],
    ] as const) {
      expect({ command, construct: parseReadOnlyShell(command).refused?.construct }).toEqual({
        command,
        construct: expect.stringContaining(construct),
      });
    }
  });

  test("a refusal names what it found and a form that works", () => {
    for (const [command, construct, instead] of [
      ["cat $HOME/x", "`$HOME`", "Write its value out"],
      ["echo $(ls)", "command substitution", "Run the inner command by itself"],
      ["for f in a; do cat $f; done", "`for`", "joined with `;`"],
      ["cat ~/x", "`~`", "full path"],
      ["ls \\\nx", "a line continued", "on one line"],
      ["ls &", "a background command", "without `&`"],
      ["cat 'x", "unfinished single quote", "Close the quote"],
      ["ls && ", "an empty command", "on both sides"],
      ["D='a b'; cat $D", "the variable `D`", "plain path"],
      ["cat {1..3}", "`{1..3}`", "Write the words out"],
    ] as const) {
      const { refused } = parseReadOnlyShell(command);
      expect({ command, ...refused }).toEqual({
        command,
        construct: expect.stringContaining(construct),
        instead: expect.stringContaining(instead),
      });
    }
    expect(parseReadOnlyShell(`echo ${"a".repeat(40_000)}`).refused?.construct).toContain("long");
  });
});

describe("serializeShellList", () => {
  test("plain words run as written and anything else is single-quoted", () => {
    expect(quoteShellWord("HEAD~1..HEAD")).toBe("HEAD~1..HEAD");
    expect(quoteShellWord("--format=%h")).toBe("--format=%h");
    expect(quoteShellWord("a b")).toBe("'a b'");
    expect(quoteShellWord("it's")).toBe("'it'\\''s'");
    expect(quoteShellWord("")).toBe("''");
    expect(quoteShellWord("~x")).toBe("'~x'");
    expect(quoteShellWord("a=~x")).toBe("'a=~x'");
    expect(quoteShellWord("=ls")).toBe("'=ls'");
    expect(quoteShellWord("HEAD^")).toBe("'HEAD^'");
    expect(quoteShellWord("$x")).toBe("'$x'");
  });

  test("a parsed list serializes to text that parses back to the same list", () => {
    for (const command of [
      `git show a:b | grep -n "x\\|y" | wc -l; git diff a..b && ls`,
      `D=dir; cat "$D/it's here" || pwd`,
      `grep -nE 'FAIL|✗' f\nsed -n '1,$p' g`,
    ]) {
      const items = parse(command)!;
      expect(parse(serializeShellList(items))).toEqual(items);
    }
    expect(serializeShellList(parse("D=x\ncat $D/a; ls && pwd")!)).toBe("cat x/a; ls && pwd");
  });
});
