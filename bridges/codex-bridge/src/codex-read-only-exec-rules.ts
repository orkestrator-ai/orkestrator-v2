/**
 * The exec-policy rules that let a sandbox-off read-only turn read.
 *
 * A read-only turn in a container runs without Codex's command sandbox under
 * the `untrusted` approval policy (`codex-read-only-sandbox.ts`), and the
 * bridge declines every approval that turn asks for. The pinned Codex
 * (0.169.0, and 0.177.1 by `live-read-only-exec-rules.test.ts`) has no list of
 * known-safe commands under `untrusted`: a command that matches no
 * exec-policy rule always asks
 * (`render_decision_for_unmatched_command` in `core/src/exec_policy.rs`). So
 * without a rule every read was declined and the reviewer read nothing.
 *
 * Codex runs a command that an `allow` rule matches without asking, so the
 * bridge keeps one rules file of its own in `CODEX_HOME/rules/`, which Codex
 * reads whenever a thread starts or resumes (`ExecPolicyManager::load` in
 * `Session::new`). The bridge still never approves anything: every command
 * these rules do not allow still asks and is still declined.
 *
 * A prefix rule matches the leading words of a command and lets any
 * arguments follow, so it can only allow a program none of whose options
 * writes a file or runs another program. That leaves out `rg` (`--pre`),
 * `sed` (`w`, `-i`), `find` (`-exec`, `-delete`), `awk` (`system`), `sort`
 * (`-o`), `xargs` and `env`, and Git's `diff`, `show` and `log`
 * (`--output=<file>`). The `diff` program is left out too: `diff -l` starts
 * the system's `pr`. A reviewer reads a diff from its review package with `cat`
 * instead. A command with a redirection, a subshell, a variable or an
 * unquoted file pattern is not split into plain commands by Codex, so it
 * matches no rule and is declined as a whole.
 *
 * `git <subcommand> --help` starts the manual viewer. Git reads it that way
 * only straight after the subcommand, where a second prefix rule forbids it;
 * the strictest matching rule wins. Later among the arguments it prints the
 * usage text, as `-h` does.
 *
 * Codex words the refusal its model reads, so a declined command cannot be
 * answered with the part that was refused. The model is told up front instead
 * ({@link codexReadOnlyExecRulesInstructions}), and the transcript names the
 * part ({@link codexReadOnlyDeclineDetail}).
 *
 * This is not an exec-policy amendment (`AGENTS.md` forbids offering one):
 * the bridge owns this file, rewrites it whenever its content differs, and
 * writes it only for a sandbox-off read-only turn, which happens only inside
 * an environment's container. Every other Codex session on that
 * `CODEX_HOME` also runs these programs without asking afterwards, which is
 * the meaning `untrusted` had before Codex dropped its known-safe list.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Codex reads every `*.rules` file in `CODEX_HOME/rules/`. */
export const CODEX_READ_ONLY_RULES_FILENAME = "orkestrator-read-only.rules";

/** Programs that run without asking, with any arguments. */
export const CODEX_READ_ONLY_ALLOWED_PROGRAMS: readonly string[] = [
  "basename",
  "cat",
  "cmp",
  "comm",
  "cut",
  "dirname",
  "echo",
  "grep",
  "head",
  "ls",
  "nl",
  "pwd",
  "readlink",
  "realpath",
  "stat",
  "tail",
  "wc",
];

/** `git <subcommand>` forms that run without asking, with any arguments but a leading `--help`. */
export const CODEX_READ_ONLY_ALLOWED_GIT_SUBCOMMANDS: readonly string[] = [
  "ls-files",
  "merge-base",
  "rev-parse",
  "status",
];

function starlarkList(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

/** The rules file's content, in Codex's Starlark rule language. */
export function codexReadOnlyExecRules(): string {
  return [
    "# Written by Orkestrator's Codex bridge for read-only turns that run without",
    "# Codex's command sandbox. The bridge rewrites this file; edits are lost.",
    "prefix_rule(",
    `    pattern = [${starlarkList(CODEX_READ_ONLY_ALLOWED_PROGRAMS)}],`,
    '    decision = "allow",',
    '    justification = "Reads only: no option of these programs writes a file or runs another program.",',
    ")",
    "prefix_rule(",
    `    pattern = ["git", ${starlarkList(CODEX_READ_ONLY_ALLOWED_GIT_SUBCOMMANDS)}],`,
    '    decision = "allow",',
    '    justification = "Git inspection subcommands with no option that writes a file.",',
    ")",
    "prefix_rule(",
    `    pattern = ["git", ${starlarkList(CODEX_READ_ONLY_ALLOWED_GIT_SUBCOMMANDS)}, "--help"],`,
    '    decision = "forbidden",',
    '    justification = "`--help` starts the manual viewer; `-h` prints the usage.",',
    ")",
    "",
  ].join("\n");
}

/**
 * Tells the model which commands run, so it does not spend the turn on
 * commands that are declined. Added to a sandbox-off read-only thread's
 * developer instructions.
 */
export function codexReadOnlyExecRulesInstructions(): string {
  const git = CODEX_READ_ONLY_ALLOWED_GIT_SUBCOMMANDS.map((sub) => `git ${sub}`).join(", ");
  return [
    "This read-only turn runs without a command sandbox, so only these commands run;",
    "every other command is declined:",
    `${CODEX_READ_ONLY_ALLOWED_PROGRAMS.join(", ")}, and ${git}.`,
    "They may be chained with pipes, && or ;. One part that is not allowed declines the whole command:",
    "an unquoted file pattern (*.ts), a redirection (also 2>/dev/null), a variable, a subshell or any other program.",
    "Name files exactly, and find their names with git ls-files or ls.",
    "Read a prepared diff file first when you were given one, with cat, head, tail or grep;",
    "diff, git diff, git show, git log, rg, sed and find are declined, and so is --help after a git command (use -h).",
    "For a range of lines use head -n 120 <file> | tail -n 40.",
  ].join(" ");
}

/** One piece of a quoted word: single-quoted, double-quoted, escaped or plain. */
const QUOTED_PIECE = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([^\n])|([A-Za-z0-9_@%+=:,./^-]+)/y;

/**
 * The script of `bash -lc '…'`, the form Codex reports a command in, or the
 * command itself. The script is one word, whose quoting may have several pieces
 * (`'sed -n '"'"'1p'"'"' a'`). Undefined when it cannot be read as one.
 */
function shellScript(command: string): string | undefined {
  const text = command.trim();
  const wrapper = /^\S*sh -l?c /.exec(text);
  if (!wrapper) return text;
  let script = "";
  QUOTED_PIECE.lastIndex = wrapper[0].length;
  while (QUOTED_PIECE.lastIndex < text.length) {
    const piece = QUOTED_PIECE.exec(text);
    if (!piece) return undefined;
    const [, single, double, escaped, plain] = piece;
    script += single ?? double?.replace(/\\([$`"\\])/g, "$1") ?? escaped ?? plain;
  }
  return script;
}

/**
 * Which part of a declined command the rules do not cover, and a form that
 * runs. For the transcript only: the decision is Codex's, and this reading of
 * the text never changes it. Undefined when nothing stands out.
 */
export function codexReadOnlyDeclineDetail(command: string): string | undefined {
  const script = shellScript(command);
  if (script === undefined) return undefined;
  // Outside quotes only: inside them these characters are text.
  const bare = script.replace(/'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]/g, (quoted) =>
    "_".repeat(quoted.length),
  );
  const part = (pattern: RegExp) => pattern.exec(bare)?.[0].trim().slice(0, 80);
  const redirection = part(/\d?(?:>>?&?|&>|<)\s*[^\s;|&]*/);
  if (redirection) return `It does not run the redirection \`${redirection}\`; leave it out.`;
  // Codex declines `2>&1` too, so a plain pipe is the form that runs.
  if (bare.includes("|&")) return "It does not run the pipe `|&`; write `|`.";
  if (/(?<!&)&(?!&)/.test(bare)) {
    return "It does not run a background command (`&`); leave the `&` out.";
  }
  if (/\$|`/.test(script.replace(/'[^']*'/g, ""))) {
    return "It does not run a variable or substitution (`$`); write the value out.";
  }
  if (/[(){}]/.test(bare)) {
    return "It does not run a group, subshell or brace list; write the commands and names out.";
  }
  const pattern = part(/[^\s;|&]*[*?[][^\s;|&]*/);
  if (pattern) {
    return `It does not run the unquoted file pattern \`${pattern}\`; name each file, found with \`git ls-files\` or \`ls\`.`;
  }
  for (const stage of bare.split(/[;|&\n]+/)) {
    const [program, subcommand] = stage.trim().split(/\s+/);
    if (!program || CODEX_READ_ONLY_ALLOWED_PROGRAMS.includes(program)) continue;
    if (program !== "git") {
      return `It does not run \`${program.slice(0, 80)}\`; these programs run: ${CODEX_READ_ONLY_ALLOWED_PROGRAMS.join(", ")}.`;
    }
    if (subcommand && CODEX_READ_ONLY_ALLOWED_GIT_SUBCOMMANDS.includes(subcommand)) continue;
    return `It does not run \`git ${(subcommand ?? "").slice(0, 80)}\`; read a prepared diff file with \`cat\`. These Git commands run: ${CODEX_READ_ONLY_ALLOWED_GIT_SUBCOMMANDS.join(", ")}.`;
  }
  return undefined;
}

/**
 * Writes the rules file into `codexHome` unless it already holds exactly this
 * content. The write goes to a temporary name Codex does not read (it ends in
 * `.tmp`, not `.rules`) and is renamed into place, so a thread starting
 * meanwhile never parses half a file: a rules file Codex cannot parse fails
 * every thread start.
 */
export async function ensureCodexReadOnlyExecRules(codexHome: string): Promise<void> {
  const directory = join(codexHome, "rules");
  const path = join(directory, CODEX_READ_ONLY_RULES_FILENAME);
  const content = codexReadOnlyExecRules();
  const current = await readFile(path, "utf8").catch(() => undefined);
  if (current === content) return;
  await mkdir(directory, { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o644 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
