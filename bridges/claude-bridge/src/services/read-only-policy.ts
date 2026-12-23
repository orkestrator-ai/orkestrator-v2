import { BUG_REPORT_WORKSPACE_ENV } from "@orkestrator/protocol/bug-report";
import type { HookCallback, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import {
  coordinatorCapabilityPolicy,
  coordinatorResearchMcpServersFromEnv,
  coordinatorWebResearchFromEnv,
} from "@orkestrator/protocol/coordinator-web-research";
import {
  nativeAgentDeniedCapabilities,
  nativeAgentMcpServer,
  nativeAgentPolicyDeniesWebSearch,
  nativeAgentUserMcpGrant,
  type NativeAgentCapability,
  type NativeAgentExecutionPolicy,
} from "@orkestrator/protocol/native-agent";
import {
  ORKESTRATOR_HOME_PROCESS_ENV,
  coordinatorWorkOffer,
  COORDINATOR_PROTECTED_DATA_DIR_ENV,
  type CoordinatorCommandSandbox,
} from "@orkestrator/protocol/coordinator";
import { claudeMcpToolPrefix } from "./mcp-tool-prefix.js";
import {
  claudeReadOnlyWorkspacePaths,
  coordinatorReadBoundary,
  directoriesWithin,
  gitDirectoriesWithinCheckout,
  readToolRefused,
  shellCommandRefused,
  type ReadBoundary,
} from "./read-only-path-boundary.js";
import { parseReadOnlyShell, serializeShellList } from "./read-only-shell-syntax.js";

/**
 * Translation of the coordinator's read-only policy into this SDK's terms.
 *
 * The policy's `toolPolicy` cannot serve here: its strings are Codex's tool
 * names, and handing them to `disallowedTools` produces a rule that matches
 * nothing at all. The `capabilityPolicy` names the operation instead, and this
 * module is the only place that decides what Claude calls it.
 */

// A tool missing from the coordinator allowlist normally reaches `canUseTool`,
// which a `deny` policy refuses. A skill's or plugin command's `allowed-tools`
// grants its tools without that step, so every built-in that writes, runs an
// unvetted shell or reaches the network is named here too: the hook refuses
// it whatever granted it.
const CAPABILITY_TOOLS: ReadonlyMap<NativeAgentCapability, readonly string[]> = new Map([
  // A worktree is a checkout and a branch written into the repository.
  ["file.write", ["Write", "NotebookEdit", "EnterWorktree", "ExitWorktree"]],
  ["file.patch", ["Edit", "MultiEdit", "ApplyPatch"]],
  ["shell", ["Bash", "BashOutput", "KillShell", "PowerShell"]],
  // Bash itself stays available for reads; the hook is what separates a
  // `git log` from a `git commit`, which no tool-name rule can express. The
  // hook vets Bash commands only, so PowerShell is refused outright.
  ["shell.mutate", ["PowerShell"]],
  // WebSearch runs on Anthropic's servers and WebFetch from the CLI process,
  // so the sandbox's network allowlist reaches neither. A `network` denial
  // takes both, unless the policy's `allow` names `web.search`. RemoteTrigger
  // creates scheduled cloud agents.
  ["network", ["WebFetch", "WebSearch", "RemoteTrigger"]],
  ["web.search", ["WebSearch"]],
  // The CLI's sub-agent tool, under both of its names.
  ["subagents", ["Task", "Agent"]],
  // Command rules: Bash stays, and a call matching the pattern as written is
  // denied in every permission mode. Another spelling (`git -C x push`, a
  // script) still runs, which is why the enforcement matrix rates these
  // advisory and the post-hoc guards hold the rest. `gh` goes whole for
  // `github.write`: no pattern separates its reading commands from its writes.
  ["git.commit", ["Bash(git commit)", "Bash(git commit *)"]],
  ["git.push", ["Bash(git push)", "Bash(git push *)"]],
  ["github.write", ["Bash(gh)", "Bash(gh *)"]],
]);

/** Tools a read-only coordinator turn may use, before MCP is added. */
export const READ_ONLY_TOOLS = Object.freeze([
  "Read",
  "Glob",
  "Grep",
  "Bash",
  "Task",
  "Agent",
  "TodoWrite",
  "AskUserQuestion",
]);

/**
 * Tools whose purpose is to make a turn last longer.
 *
 * The allowlist above already excludes them, so this is not what stops them —
 * it is what explains them. A coordinator reaching for `Monitor` or
 * `ScheduleWakeup` has misunderstood the delegation contract, and an
 * unexplained "tool not available" invites it to try the next one on the list
 * rather than to finish its turn. Named separately so the refusal can say why.
 */
export const WAITING_TOOLS: ReadonlySet<string> = new Set([
  "Monitor",
  "ScheduleWakeup",
  "CronCreate",
  "CronList",
  "CronDelete",
  "SendMessage",
]);

/**
 * Commands whose whole purpose is to read.
 *
 * An allowlist rather than a denylist of dangerous verbs: a denylist has to
 * anticipate every way to write, and the first one it misses is a write that
 * happened. Anything not listed here is refused with an explanation, which is
 * recoverable — the user can delegate it to a worker.
 *
 * A program that runs another program does not belong here whatever it is
 * called, because the allowlist would then be checking the launcher rather than
 * the thing that runs: `env` is absent for exactly that reason.
 */
const READ_ONLY_COMMANDS = Object.freeze(
  new Set([
    "basename",
    "cat",
    "cksum",
    "column",
    "comm",
    "cut",
    "date",
    "diff",
    "dirname",
    "du",
    "echo",
    "file",
    "find",
    "fd",
    "grep",
    "head",
    "hostname",
    "jq",
    "ls",
    "md5sum",
    "nl",
    "od",
    "printf",
    "pwd",
    "readlink",
    "realpath",
    "rg",
    "sha1sum",
    "sha256sum",
    "sort",
    "stat",
    "tail",
    "tr",
    "true",
    "uniq",
    "wc",
    "which",
    "whoami",
    "xxd",
  ]),
);

/**
 * Arguments that turn an otherwise-reading program into a writing one.
 *
 * The program name alone is not the whole command: `find . -delete` removes
 * files, `sort -o` writes output, and `fd -x` / `rg --pre` run a
 * program of the model's choosing. Each of those is refused by argument, so the
 * reading forms of the same tools stay available. A one-letter flag also
 * matches inside a cluster or with its value attached (`-ofile`, `-iP`), which
 * is how getopt reads it.
 */
const MUTATING_ARGUMENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["date", new Set(["-s", "--set"])],
  ["fd", new Set(["-x", "-X", "--exec", "--exec-batch"])],
  // `-C` compiles a magic file into `<name>.mgc` beside it.
  ["file", new Set(["-C", "--compile"])],
  [
    "find",
    new Set([
      "-delete",
      "-exec",
      "-execdir",
      "-fls",
      "-fprint",
      "-fprint0",
      "-fprintf",
      "-ok",
      "-okdir",
    ]),
  ],
  ["hostname", new Set(["-F", "--file", "-b", "--boot"])],
  ["rg", new Set(["--hostname-bin", "--pre"])],
  // `-T` puts temporary files where the model says; `--compress-program` runs one.
  ["sort", new Set(["-o", "--output", "-T", "--temporary-directory", "--compress-program"])],
]);

/**
 * Programs that write a positional argument rather than a flagged one.
 *
 * `uniq in out` and `xxd in out` write `out`, with no flag and no shell
 * metacharacter to refuse. Each may take at most `max` positionals. Options
 * that consume the next token are named, so their values are not counted; an
 * unlisted option's value is counted, which can only refuse a reading command,
 * never admit a writing one.
 */
const POSITIONAL_LIMITS: ReadonlyMap<
  string,
  { max: number; valueOptions: ReadonlySet<string>; stopAtFirstOperand?: boolean }
> = new Map([
  ["hostname", { max: 0, valueOptions: new Set<string>() }],
  ["uniq", { max: 1, valueOptions: new Set(["-f", "-s", "-w"]) }],
  [
    "xxd",
    {
      max: 1,
      // xxd stops parsing options at its input; even `-out.bin` then names output.
      stopAtFirstOperand: true,
      valueOptions: new Set([
        "-c",
        "-cols",
        "-g",
        "-groupsize",
        "-l",
        "-len",
        "-n",
        "-name",
        "-o",
        "-offset",
        "-s",
        "-seek",
      ]),
    },
  ],
]);

/**
 * Git's own options that may come before the subcommand, matched exactly.
 *
 * An allowlist, because the options in that position choose what Git runs
 * against rather than what it prints: `--git-dir=<dir>` and `--work-tree=<dir>`
 * point an admitted `git status` at a repository whose `config` the checkout
 * supplies. `--namespace`, `--attr-source` and `-c` likewise change what Git
 * sees. `-C` is handled separately and checks the directories Git can use.
 * Git does not abbreviate these options.
 */
const GIT_GLOBAL_OPTIONS: ReadonlySet<string> = new Set([
  "-P",
  "--literal-pathspecs",
  "--no-optional-locks",
  "--no-pager",
]);

/** Git options that redirect output to a file or choose a program to run. */
const GIT_MUTATING_ARGUMENTS: ReadonlySet<string> = new Set([
  "--config-env",
  "--exec-path",
  "--ext-diff",
  "--filters",
  "--output",
  "--textconv",
]);

/** Per-subcommand git options with the same effect. */
const GIT_SUBCOMMAND_MUTATING_ARGUMENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["grep", new Set(["-O", "--open-files-in-pager"])],
]);

/**
 * Arguments a hardened Git command (`gitWithoutSandbox: "harden"`) gets
 * inserted after its subcommand.
 *
 * Without the command sandbox, the helpers a repository's attributes select by
 * driver name (`diff.<driver>.command`, `diff.<driver>.textconv`) and
 * `diff.external` cannot be turned off through configuration, because the
 * driver names are the checkout's to choose. These flags turn them off for the
 * commands that render diffs, which is where Git runs them. `git diff` honours
 * `diff.external` by default, and `log`, `show` and `blame` textconv by default.
 *
 * The flags reach only this Git process. An inline submodule diff
 * (`--submodule=diff`, or `diff.submodule=diff` in the checkout's config)
 * runs a second `git diff` inside the submodule without them, where the
 * submodule's own `diff.external` runs. `--submodule=short` (Git's own
 * default) pins the rendering to commit ids, and a user `--submodule` is
 * refused (`HARDENED_GIT_REFUSED_ARGUMENTS`) so it cannot be put back.
 *
 * The remaining configured programs (`core.fsmonitor`, hooks, GPG, lazy
 * fetches, `log.diffMerges`) are outranked by the turn's environment
 * (`withReadOnlyGitConfig`), which also reaches Git's submodule children.
 */
const HARDENED_DIFF_ARGUMENTS: readonly string[] = [
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
];
const HARDENED_GIT_ARGUMENTS: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
  ["blame", ["--no-textconv"]],
  ["diff", HARDENED_DIFF_ARGUMENTS],
  ["log", HARDENED_DIFF_ARGUMENTS],
  ["show", HARDENED_DIFF_ARGUMENTS],
  ["whatchanged", HARDENED_DIFF_ARGUMENTS],
]);

/**
 * Forms of admitted subcommands a hardened Git command still refuses, because
 * they run a program no inserted flag reaches:
 *
 * - `git status -v` prints the staged diff through the same machinery as
 *   `git diff`.
 * - `--submodule` in any form would override the inserted `--submodule=short`,
 *   and `--submodule=diff` diffs inside the submodule, outside the flags.
 * - A remerge diff (`--remerge-diff`, `--diff-merges=remerge`/`r`) re-runs the
 *   merge, which runs the `merge.<driver>.driver` program the checkout's
 *   attributes name. `remergeDiffSelected` catches the `--diff-merges` forms;
 *   `log.diffMerges` (what `-m` and `--diff-merges=on` use) is pinned by the
 *   turn's environment.
 */
const HARDENED_LOG_REFUSED_ARGUMENTS: ReadonlySet<string> = new Set([
  "--submodule",
  "--remerge-diff",
]);
const HARDENED_GIT_REFUSED_ARGUMENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["diff", new Set(["--submodule"])],
  ["log", HARDENED_LOG_REFUSED_ARGUMENTS],
  ["show", HARDENED_LOG_REFUSED_ARGUMENTS],
  ["status", new Set(["-v", "--verbose"])],
  ["whatchanged", HARDENED_LOG_REFUSED_ARGUMENTS],
]);

/** Subcommands that take revision options, `--diff-merges` among them. */
const HARDENED_LOG_SUBCOMMANDS: ReadonlySet<string> = new Set(["log", "show", "whatchanged"]);

/** `--diff-merges` values that re-run the merge (`HARDENED_GIT_REFUSED_ARGUMENTS`). */
const REMERGE_DIFF_MERGES_VALUES: ReadonlySet<string> = new Set(["r", "remerge"]);

/**
 * Whether `args` select a remerge diff through `--diff-merges`, given as
 * `--diff-merges=r` or `--diff-merges r`. Git matches this option exactly, but
 * an abbreviation is refused too, as `hasFlag` does for every long option.
 */
function remergeDiffSelected(args: readonly string[]): boolean {
  return args.some((arg, index) => {
    const equals = arg.indexOf("=");
    const name = equals >= 0 ? arg.slice(0, equals) : arg;
    if (name.length <= 2 || !"--diff-merges".startsWith(name)) return false;
    const value = equals >= 0 ? arg.slice(equals + 1) : args[index + 1];
    return value === undefined || REMERGE_DIFF_MERGES_VALUES.has(value.toLowerCase());
  });
}

/**
 * Git subcommands that only inspect, whatever arguments they are given.
 *
 * `difftool` is deliberately absent even though it reads: its whole purpose is
 * to launch `diff.tool`, an arbitrary command the checkout's own git config can
 * name. Even these inspection commands can launch configured helpers, so Git
 * is only admitted with an explicit required command sandbox.
 */
const READ_ONLY_GIT_SUBCOMMANDS = Object.freeze(
  new Set([
    "blame",
    "cat-file",
    "describe",
    "diff",
    "grep",
    "log",
    "ls-files",
    "ls-tree",
    "merge-base",
    "name-rev",
    "rev-list",
    "rev-parse",
    "shortlog",
    "show",
    "show-ref",
    "status",
    "whatchanged",
  ]),
);

/** Flags that make `git branch` or `git tag` change a ref rather than list it. */
const GIT_REF_WRITE_FLAGS = Object.freeze(
  new Set([
    "-C",
    "-D",
    "-M",
    "-c",
    "-d",
    "-f",
    "-m",
    "-u",
    "--copy",
    "--delete",
    "--edit-description",
    "--force",
    "--move",
    "--set-upstream-to",
    "--unset-upstream",
  ]),
);

/** Flags that make `git branch` or `git tag` list rather than create. */
const GIT_REF_LIST_FLAGS = Object.freeze(
  new Set([
    "-l",
    "--list",
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--show-current",
  ]),
);

const GIT_CONFIG_READ_FLAGS = Object.freeze(
  new Set(["-l", "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list"]),
);

const GIT_CONFIG_WRITE_FLAGS = Object.freeze(
  new Set([
    "-e",
    "--add",
    "--edit",
    "--remove-section",
    "--rename-section",
    "--replace-all",
    "--set",
    "--set-all",
    "--unset",
    "--unset-all",
  ]),
);

const GIT_CONFIG_READ_SUBCOMMANDS = Object.freeze(new Set(["get", "list"]));
const GIT_CONFIG_WRITE_SUBCOMMANDS = Object.freeze(
  new Set(["edit", "remove-section", "rename-section", "set", "unset"]),
);

/** `git remote` operations that only report. Everything else rewrites remotes. */
const GIT_REMOTE_READ_SUBCOMMANDS = Object.freeze(new Set(["get-url"]));

function hasFlag(args: readonly string[], flags: ReadonlySet<string>): boolean {
  // A one-letter flag can be clustered (`-no out` is `-n -o out`) or carry its
  // value (`-oout`), so any short-option token holding the letter counts. That
  // can refuse a reading cluster whose value happens to contain the letter;
  // it cannot admit a writing one.
  const letters = [...flags].flatMap((flag) => (/^-[A-Za-z0-9]$/.test(flag) ? [flag[1]!] : []));
  return args.some(
    (arg) =>
      // `--output=x` is the same flag as `--output x`, so match the prefix too.
      flags.has(arg) ||
      flags.has(arg.split("=", 1)[0] ?? arg) ||
      // GNU and Git parsers accept unambiguous long-option abbreviations. A
      // bare `--` ends the options rather than abbreviating every one of them:
      // reading it as a prefix refused `git diff a..b -- path` as a write.
      (arg.startsWith("--") &&
        arg.split("=", 1)[0]!.length > 2 &&
        [...flags].some(
          (flag) => flag.startsWith("--") && flag.startsWith(arg.split("=", 1)[0]!),
        )) ||
      (/^-[^-]/.test(arg) && letters.some((letter) => arg.slice(1).includes(letter))),
  );
}

/**
 * `git branch` and `git tag` list with no positional and create with one.
 *
 * Admitting the subcommand alone is what let `git branch -D feature` and
 * `git tag -d v1` through: both name a subcommand this file called read-only.
 */
function listsRefsOnly(args: readonly string[]): boolean {
  if (hasFlag(args, GIT_REF_WRITE_FLAGS)) return false;
  const positionals = args.filter((arg) => !arg.startsWith("-"));
  return positionals.length === 0 || hasFlag(args, GIT_REF_LIST_FLAGS);
}

/**
 * `git config <name>` reads; `git config <name> <value>` writes.
 *
 * A second positional is the value, which is the whole difference — including
 * for `--global`, where the write lands outside the checkout entirely.
 */
function readsConfigOnly(args: readonly string[]): boolean {
  if (hasFlag(args, GIT_CONFIG_WRITE_FLAGS)) return false;
  const positionals = args.filter((arg) => !arg.startsWith("-"));
  const first = positionals[0];
  if (first && GIT_CONFIG_WRITE_SUBCOMMANDS.has(first)) return false;
  if (hasFlag(args, GIT_CONFIG_READ_FLAGS)) return true;
  if (first && GIT_CONFIG_READ_SUBCOMMANDS.has(first)) return true;
  return positionals.length <= 1;
}

/**
 * Git subcommands whose effect depends on their arguments.
 *
 * Previously these sat in the flat read-only set, so the subcommand name alone
 * admitted every mutating form of it. A `Map` rather than an object literal
 * because the key comes from the model: a plain-object lookup for `constructor`
 * or `toString` returns an inherited function, and calling it yields a truthy
 * value — an allow decision reached without any rule matching.
 */
const CONDITIONAL_GIT_SUBCOMMANDS: ReadonlyMap<string, (args: readonly string[]) => boolean> =
  new Map([
    ["branch", listsRefsOnly],
    ["config", readsConfigOnly],
    [
      "remote",
      (args: readonly string[]) => {
        const first = args.find((arg) => !arg.startsWith("-"));
        return first === undefined || GIT_REMOTE_READ_SUBCOMMANDS.has(first);
      },
    ],
    ["tag", listsRefsOnly],
  ]);

/**
 * Programs whose only purpose here is the network.
 *
 * Coordinator commands run with the network off, so these fail inside the
 * sandbox anyway. Where the sandbox cannot start they are worse than useless:
 * `gh api -f` writes to GitHub, and `git ls-remote <url>` reaches any host the
 * model names, with `--upload-pack` choosing a program to run.
 */
const NETWORK_COMMANDS: ReadonlySet<string> = new Set(["curl", "gh", "wget"]);
const NETWORK_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set(["fetch", "ls-remote", "pull"]);

/*
 * A read-only allowlist is only worth anything if the thing checked is the
 * thing that runs. Redirection and command substitution both defeat that:
 * `cat x > y` writes, and `echo $(rm -rf .)` runs something the check never
 * saw. `read-only-shell-syntax.ts` admits only the part of the shell whose
 * words are known before it runs (quoted words, `;`, newlines, `&&`, `||` and
 * plain pipes) and refuses the rest; every command of a list or pipeline is
 * then judged here as a command of its own. Whatever the model wrote, what
 * runs is the serialization of the words judged (`isReadOnlyShellCommand`).
 */

export function isCoordinatorReadOnlyPolicy(
  policy: NativeAgentExecutionPolicy | undefined,
): boolean {
  return policy?.id === "coordinator-read-only";
}

/**
 * Provider tool names and rules for the capabilities this policy denies, in
 * either wire form (`nativeAgentDeniedCapabilities`). A denied `mcp:<server>`
 * becomes a deny rule for every tool of that server, which the CLI matches on
 * its normalised name.
 */
export function claudeDeniedTools(policy: NativeAgentExecutionPolicy | undefined): string[] {
  const tools = new Set<string>();
  if (process.env[ORKESTRATOR_HOME_PROCESS_ENV] === "1") {
    // No command or native search can consult the target machine's switch.
    for (const name of ["Bash", "Grep", "Glob", "Task", "Agent", "Skill"]) tools.add(name);
  }
  for (const capability of nativeAgentDeniedCapabilities(policy)) {
    const server = nativeAgentMcpServer(capability);
    if (server) {
      tools.add(`${claudeMcpToolPrefix(server)}*`);
      continue;
    }
    for (const tool of CAPABILITY_TOOLS.get(capability) ?? []) tools.add(tool);
  }
  if (!nativeAgentPolicyDeniesWebSearch(policy)) tools.delete("WebSearch");
  return [...tools];
}

/**
 * `disallowedTools` for a turn that is not a read-only coordinator turn.
 *
 * The override's own names, plus Claude's names for every capability the
 * policy denies. A policy that denies `network` therefore loses WebFetch and
 * WebSearch whatever its id: WebSearch runs on Anthropic's servers, so the
 * command sandbox's network allowlist never sees it. Without a capability
 * denial this is exactly `toolPolicy.deny`, so ordinary sessions are unchanged.
 */
export function claudeDisallowedTools(
  policy: NativeAgentExecutionPolicy | undefined,
): string[] | undefined {
  const denied = claudeDeniedTools(policy);
  if (denied.length === 0) return policy?.toolPolicy?.deny;
  return [...new Set([...(policy?.toolPolicy?.deny ?? []), ...denied])];
}

/**
 * The allowlist for a read-only turn.
 *
 * `mcp__orkestrator__*` has to be in here explicitly. Supplying an allowlist
 * replaces the SDK's default one, and the coordinator's `deny` policy refuses
 * anything that reaches the callback step (`canUseTool`) — so omitting it would
 * leave the coordinator unable to delegate, which is the one thing it exists
 * to do.
 */
export function claudeReadOnlyAllowedTools(options: {
  agentMcpServerNames?: readonly string[];
  /** The turn's policy; WebSearch is allowed only when it is not denied. */
  policy?: NativeAgentExecutionPolicy;
  /** Remote research servers the launcher named and the session loaded. */
  researchMcpServerNames?: readonly string[];
  /** User servers a graph node was granted and the session loaded (item 404). */
  grantedMcpServerNames?: readonly string[];
  /**
   * The coordinator's mirrored skills (`coordinator-skills.ts`), allowed by
   * exact name. Loading one only adds its text to the conversation: the
   * mirror carries no hooks or tool grants. Other plugins' skills still reach
   * `canUseTool`, which refuses them.
   */
  skillNames?: readonly string[];
}): string[] {
  return [
    ...READ_ONLY_TOOLS,
    ...(options.skillNames ?? []).map((name) => `Skill(${name})`),
    ...(options.policy && !nativeAgentPolicyDeniesWebSearch(options.policy) ? ["WebSearch"] : []),
    ...(options.agentMcpServerNames ?? []).map((name) => `${claudeMcpToolPrefix(name)}*`),
    ...(options.researchMcpServerNames ?? []).map((name) => `${claudeMcpToolPrefix(name)}*`),
    ...(options.grantedMcpServerNames ?? []).map((name) => `${claudeMcpToolPrefix(name)}*`),
  ];
}

export function claudeReadOnlySandbox(
  policy: NativeAgentExecutionPolicy,
  options: {
    /**
     * The checkout and every directory the session may read. The sandbox's
     * default lets a command write its working directory, so without this an
     * allowed reading command with an output argument (`uniq in out`) wrote
     * the user's checkout.
     */
    workspaces?: readonly string[];
    /** The launcher's probe result; see `COORDINATOR_COMMAND_SANDBOX_ENV`. */
    commandSandbox?: CoordinatorCommandSandbox;
    /** What the turn's commands may not read; see `read-only-path-boundary.ts`. */
    readBoundary?: ReadBoundary | null;
  } = {},
): {
  enabled: boolean;
  failIfUnavailable: boolean;
  autoAllowBashIfSandboxed: true;
  allowUnsandboxedCommands: false;
  excludedCommands: string[];
  filesystem: { denyWrite: string[]; denyRead?: string[]; allowRead?: string[] };
  network: {
    allowLocalBinding: boolean;
    strictAllowlist: true;
    allowedDomains: string[];
  };
} {
  return {
    // Off where the launcher's probe found no working sandbox. The CLI decides
    // availability from the programs alone, so on a host whose bubblewrap
    // starts but cannot nest the namespace its seccomp helper needs (Ubuntu's
    // AppArmor bwrap profile) a requested sandbox starts and every command
    // then fails. Where it is genuinely absent, asking for it changes nothing.
    // The hook is the boundary either way, as the tier says.
    enabled: options.commandSandbox !== "unavailable",
    // Fail rather than silently running unsandboxed where the platform was
    // qualified on the sandbox. A host the launcher's probe found without one
    // was offered at a weaker tier, with the hook as its boundary; requiring
    // the sandbox there would fail every turn.
    failIfUnavailable: options.commandSandbox !== "unavailable",
    // The hook has already vetted the command by the time the sandbox sees it,
    // and a `deny` policy refuses every prompt, so a prompt here would deny a
    // command the policy allows.
    autoAllowBashIfSandboxed: true,
    // Closes the model's own escape hatch: with this on, it could set
    // `dangerouslyDisableSandbox` and fall back to the permission system.
    allowUnsandboxedCommands: false,
    excludedCommands: [],
    // Denials win over the sandbox's own write allowance, which includes the
    // working directory. Temporary directories stay writable for the shell.
    filesystem: {
      denyWrite: [...new Set(options.workspaces ?? [])],
      // `allowRead` wins over `denyRead`, which is how the conversation's own
      // runtime stays readable inside the denied data directory.
      ...(options.readBoundary
        ? { denyRead: options.readBoundary.deny, allowRead: options.readBoundary.allow }
        : {}),
    },
    network: {
      allowLocalBinding: policy.networkAccess === "full",
      strictAllowlist: true,
      allowedDomains: [],
    },
  };
}

/** One command of an admitted list or pipeline, as it will run. */
export interface ReadOnlyStage {
  /** The words the program receives, its name first. */
  words: string[];
  /**
   * The directories it may run in, when the caller named one (`cwd`): more
   * than one after a `cd` that may have failed (`cd sub; ls`).
   */
  directories?: string[];
}

interface CommandVerdict {
  allowed: boolean;
  reason?: string;
  /**
   * The command to run instead: the serialization of the words judged, when
   * that differs from what the model wrote (quoting, a newline, a hardened Git
   * command's inserted arguments). Absent when it runs as written.
   */
  command?: string;
  /** An admitted command's stages, each judged as a command of its own. */
  stages?: ReadOnlyStage[];
}

/** What one stage's check returns: the verdict and, when it changed them, the words to run. */
interface StageVerdict {
  allowed: boolean;
  reason?: string;
  words?: string[];
  /** Where the program resolves its paths, when not the shell's directory (`git -C`). */
  directories?: string[];
}

/**
 * Who a read-only turn's refusals speak to. A coordinator delegates what it
 * cannot do to a worker environment; any other read-only turn (a graph
 * reviewer, a build pipeline review) has no worker to hand work to, and
 * calling it a coordinator misleads the model about its own role.
 */
export type ReadOnlyRefusalRole = "coordinator" | "read-only";

/**
 * The role a turn's refusals use: a coordinator when this process was
 * launched as one, or when an ordinary (not `readOnly`) turn runs under the
 * coordinator policy; every other read-only turn is neutral.
 */
export function readOnlyRefusalRole(
  sessionPolicy: NativeAgentExecutionPolicy | undefined,
  readOnlyTurn: boolean,
  env: NodeJS.ProcessEnv = process.env,
): ReadOnlyRefusalRole {
  if (processExecutionPolicyIsCoordinator(env)) return "coordinator";
  return !readOnlyTurn && isCoordinatorReadOnlyPolicy(sessionPolicy) ? "coordinator" : "read-only";
}

/**
 * The refusal sentences, per role. Only the wording differs; the decisions are the same.
 * A coordinator is offered what its conversation can do instead (`coordinatorWorkOffer`).
 */
const REFUSALS = {
  coordinator: (offer: string) => ({
    composition:
      "Coordinator shells cannot use globs, variables, redirection, substitution, backslash escapes outside quotes or background `&`, because the command that runs would not be the one checked. Quoted arguments, `;`, `&&`, `||` and plain pipes between reading commands are allowed, as is `cd` within this checkout. " +
      offer,
    byPath: (program: string) =>
      `Coordinator shells run reading programs by name only, so \`${program}\` is not available here. Use the program name. ${offer}`,
    gitSandbox: `Coordinator Git commands require the command sandbox because Git configuration can run helpers. Use reading tools when possible. ${offer}`,
    gitRepository: `Coordinator Git commands must use the session's checkout repository. ${offer}`,
    unavailable: (described: string) =>
      `Coordinator is read-only, so \`${described}\` is not available here. ${offer}`,
    gitArgument: (described: string) =>
      `Coordinator is read-only, so \`${described}\` cannot be used with an argument that writes a file or runs another program. ${offer}`,
    gitGlobalOption: (option: string) =>
      `Coordinator Git commands run against this checkout only, so the Git option \`${option}\` is not available before the subcommand. ${offer}`,
    directory: (described: string) =>
      `Coordinator commands run within this checkout only, so \`${described}\` is not available here: name an existing directory inside the checkout. ${offer}`,
    argument: (program: string) =>
      `Coordinator is read-only, so \`${program}\` cannot be used with an argument that writes or runs another program. ${offer}`,
    program: (program: string) =>
      `Coordinator is read-only, so \`${program}\` is not available here. ${offer}`,
    network: (described: string) =>
      `Coordinator commands have no network access, so \`${described}\` is not available here. ${offer}`,
    tool: (tool: string) => `Coordinator is read-only, so ${tool} is not available. ${offer}`,
    waiting: (tool: string) =>
      `Coordinator turns do not wait, so ${tool} is not available. Delegated work reports back by waking this conversation with a message when it finishes; end your turn instead.`,
    mcp: (tool: string) => `This coordinator cannot use ${tool}. ${offer}`,
    unsandboxed: `Coordinator commands may not run outside the sandbox. ${offer}`,
    dataDirectory:
      "Coordinators cannot read Orkestrator's data directory, which holds credentials with wider authority than this conversation. A search or listing rooted at a directory that contains it (such as the home directory) is refused too: give Grep or Glob a path to a specific subdirectory instead. This conversation's own tool results, memory and attachments stay readable.",
  }),
  "read-only": {
    composition:
      "Shell commands in this session cannot use globs, variables, redirection, substitution, backslash escapes outside quotes or background `&`, because the command that runs would not be the one checked. Quoted arguments, `;`, `&&`, `||` and plain pipes between reading commands are allowed, as is `cd` within this checkout.",
    byPath: (program: string) =>
      `This session runs reading programs by name only, so \`${program}\` is not available here. Use the program name.`,
    gitSandbox:
      "Git commands in this session require the command sandbox because Git configuration can run helpers. Use reading tools instead.",
    gitRepository: "Git commands in this session must use the session's checkout repository.",
    unavailable: (described: string) =>
      `This session is read-only, so \`${described}\` is not available here.`,
    gitArgument: (described: string) =>
      `This session is read-only, so \`${described}\` cannot be used with an argument that writes a file or runs another program.`,
    gitGlobalOption: (option: string) =>
      `Git commands in this session run against this checkout only, so the Git option \`${option}\` is not available before the subcommand.`,
    directory: (described: string) =>
      `Commands in this session run within this checkout only, so \`${described}\` is not available here: name an existing directory inside the checkout.`,
    argument: (program: string) =>
      `This session is read-only, so \`${program}\` cannot be used with an argument that writes or runs another program.`,
    program: (program: string) =>
      `This session is read-only, so \`${program}\` is not available here. It may read the checkout but not change it.`,
    network: (described: string) =>
      `Commands in this session have no network access, so \`${described}\` is not available here.`,
    tool: (tool: string) => `This session is read-only, so ${tool} is not available.`,
    waiting: (tool: string) =>
      `This session's turns do not wait, so ${tool} is not available. End your turn instead.`,
    mcp: (tool: string) =>
      `This session may only use Orkestrator's own tools and the MCP servers granted to it, so ${tool} is not available.`,
    unsandboxed: "Commands in this session may not run outside the sandbox.",
    dataDirectory:
      "This session cannot read Orkestrator's data directory, which holds credentials with wider authority than this session. Its own tool results, memory and attachments stay readable.",
  },
} as const satisfies Record<ReadOnlyRefusalRole, unknown>;

function refusalsFor(role: ReadOnlyRefusalRole) {
  return role === "coordinator"
    ? REFUSALS.coordinator(coordinatorWorkOffer(process.env))
    : REFUSALS["read-only"];
}

/**
 * What a turn without the command sandbox does with an admitted Git read.
 *
 * `refuse` (the default, and every coordinator's) keeps Git behind the
 * sandbox. `harden` admits it with the flags in `HARDENED_GIT_ARGUMENTS`
 * inserted, for a `readOnly` turn outside a coordinator process (a Multi
 * Review reviewer, a build pipeline review, a graph reviewer): such a turn
 * reads an environment's own worktree, whose Git configuration only that
 * environment's writers can have changed, and checking the reviewed commit is
 * its whole job. `withReadOnlyGitConfig` outranks the configured programs no
 * flag reaches. A filter driver the checkout's own config names
 * (`filter.<driver>.clean`) can still run when a command reads worktree files;
 * nothing short of the sandbox stops that.
 */
export type ReadOnlyGitWithoutSandbox = "refuse" | "harden";

interface ReadOnlyCommandOptions {
  commandSandbox?: CoordinatorCommandSandbox;
  /** Whose refusals these are; default `coordinator`. */
  role?: ReadOnlyRefusalRole;
  /** Tests name one; a bridge reads the launcher's from its environment. */
  readBoundary?: ReadBoundary | null;
  /** Git where the sandbox is not `required`; default `refuse`. */
  gitWithoutSandbox?: ReadOnlyGitWithoutSandbox;
  /**
   * The shell's working directory. Without it, `cd` and `git -C` are refused:
   * there is nothing to resolve their directory against.
   */
  cwd?: string;
  /** The checkout `cd` and `git -C` may not leave; default `cwd`. */
  workspaceRoot?: string;
}

/** Where a stage runs, for the checks that resolve a directory. */
interface StageContext {
  directories: readonly string[];
  root: string | undefined;
}

/** Where `target` leads from each of the stage's directories, or null when it leaves the checkout. */
function stageDirectories(target: string, context: StageContext): string[] | null {
  if (!context.root || context.directories.length === 0) return null;
  return directoriesWithin(target, context.directories, context.root);
}

/**
 * Whether one shell command only reads. Exported for its own tests.
 *
 * A list or pipeline is admitted when every command in it is: each is judged
 * exactly as a command of its own, so `git show a:b | grep -n "x y" | wc -l`
 * runs only programs this file admits, with arguments it checked. A `cd` is
 * admitted on its own in a list, to an existing directory inside the checkout,
 * and the commands after it are judged in every directory they may run in.
 */
export function isReadOnlyShellCommand(
  command: string,
  options: ReadOnlyCommandOptions = {},
): CommandVerdict {
  const refusals = refusalsFor(options.role ?? "coordinator");
  const trimmed = command.trim();
  if (!trimmed) return { allowed: true, stages: [] };
  const items = parseReadOnlyShell(trimmed);
  if (!items) return { allowed: false, reason: refusals.composition };
  const root = options.workspaceRoot ?? options.cwd;
  let success = options.cwd ? [options.cwd] : [];
  let failure: string[] = [];
  const stages: ReadOnlyStage[] = [];
  const runs: typeof items = [];
  for (const item of items) {
    // && and || are left-associative. A skipped item retains the previous
    // status and directory, which can matter for the next operator.
    const { operator } = item;
    const directories =
      operator === "&&"
        ? success
        : operator === "||"
          ? failure
          : [...new Set([...success, ...failure])];
    const context: StageContext = { directories, root };
    const [first, ...rest] = item.pipeline;
    let successfulDirectories = directories;
    if (first?.[0] === "cd") {
      // In a pipeline `cd` runs in a subshell and moves nothing; alone, it
      // takes one directory operand (no `-`, `-P`, or bare `cd` to `$HOME`).
      const target = first[1];
      if (rest.length > 0 || first.length !== 2 || !target || target.startsWith("-")) {
        return { allowed: false, reason: refusals.directory(first.join(" ")) };
      }
      const moved = stageDirectories(target, context);
      if (!moved) return { allowed: false, reason: refusals.directory(first.join(" ")) };
      successfulDirectories = moved;
      // Use the checked absolute destination when possible. For multiple
      // destinations ./ bypasses CDPATH and -P uses the same physical lookup.
      runs.push({
        ...item,
        pipeline: [["cd", "-P", "--", moved.length === 1 ? moved[0]! : `./${target}`]],
      });
    } else {
      const pipeline: string[][] = [];
      for (const words of item.pipeline) {
        const verdict = isReadOnlyCommandStage(words, options, context);
        if (!verdict.allowed) return { allowed: false, reason: verdict.reason };
        const run = verdict.words ?? words;
        const stageCwds = verdict.directories ?? directories;
        pipeline.push(run);
        stages.push({
          words: run,
          ...(stageCwds.length > 0 ? { directories: [...stageCwds] } : {}),
        });
      }
      runs.push({ ...item, pipeline });
    }
    success =
      operator === "||"
        ? [...new Set([...success, ...successfulDirectories])]
        : successfulDirectories;
    // A cd failure can also come from updating PWD after the directory moved.
    failure = [
      ...new Set([...(operator === "&&" ? failure : []), ...directories, ...successfulDirectories]),
    ];
  }
  const serialized = serializeShellList(runs);
  return {
    allowed: true,
    stages,
    ...(serialized !== trimmed ? { command: serialized } : {}),
  };
}

/** One command of a list or pipeline, as the words its program receives. */
function isReadOnlyCommandStage(
  tokens: readonly string[],
  options: ReadOnlyCommandOptions,
  context: StageContext,
): StageVerdict {
  const refusals = refusalsFor(options.role ?? "coordinator");
  const first = tokens[0] ?? "";
  if (!first) return { allowed: false, reason: refusals.program(first) };
  // `bin/cat` is whatever the checkout put at that path, not `cat`.
  if (first.includes("/") || first.includes("\\")) {
    return { allowed: false, reason: refusals.byPath(first) };
  }
  const program = first;
  if (NETWORK_COMMANDS.has(program)) return { allowed: false, reason: refusals.network(program) };
  if (program === "git") {
    // Even inspection can invoke repository/ambient helpers (diff.external,
    // textconv, fsmonitor, pagers). Admit Git behind an OS sandbox, or
    // hardened where the turn opted into that (`ReadOnlyGitWithoutSandbox`).
    const sandboxed = options.commandSandbox === "required";
    if (!sandboxed && options.gitWithoutSandbox !== "harden") {
      return { allowed: false, reason: refusals.gitSandbox };
    }
    let subcommandIndex = 1;
    let gitDirectories: string[] | undefined;
    const globalOptions: string[] = [];
    while (subcommandIndex < tokens.length && tokens[subcommandIndex]!.startsWith("-")) {
      const option = tokens[subcommandIndex]!;
      if (option === "-C" && subcommandIndex + 1 < tokens.length) {
        // Each -C is relative to Git's directory after the preceding -C.
        const target = tokens[subcommandIndex + 1]!;
        const moved = stageDirectories(target, {
          ...context,
          directories: gitDirectories ?? context.directories,
        });
        if (!moved) return { allowed: false, reason: refusals.directory(`git -C ${target}`) };
        gitDirectories = moved;
        globalOptions.push(option, moved.length === 1 ? moved[0]! : target);
        subcommandIndex += 2;
        continue;
      }
      if (!GIT_GLOBAL_OPTIONS.has(option)) {
        return { allowed: false, reason: refusals.gitGlobalOption(option) };
      }
      globalOptions.push(option);
      subcommandIndex += 1;
    }
    const subcommand = tokens[subcommandIndex];
    const args = tokens.slice(subcommandIndex + 1);
    // Git resolves its own path arguments from `-C`'s directory.
    const effectiveDirectories = gitDirectories ?? context.directories;
    if (
      context.root &&
      effectiveDirectories.some((directory) => directory !== context.root) &&
      !gitDirectoriesWithinCheckout(effectiveDirectories, context.root)
    ) {
      return { allowed: false, reason: refusals.gitRepository };
    }
    if (
      subcommand &&
      (NETWORK_GIT_SUBCOMMANDS.has(subcommand) ||
        (subcommand === "remote" && args.some((arg) => arg === "show")))
    ) {
      return { allowed: false, reason: refusals.network(`git ${subcommand}`) };
    }
    const permitted =
      subcommand !== undefined &&
      (READ_ONLY_GIT_SUBCOMMANDS.has(subcommand) ||
        (CONDITIONAL_GIT_SUBCOMMANDS.get(subcommand)?.(args) ?? false));
    const described = ["git", subcommand].filter(Boolean).join(" ");
    if (!permitted) {
      return { allowed: false, reason: refusals.unavailable(described) };
    }
    if (
      hasFlag(tokens.slice(1), GIT_MUTATING_ARGUMENTS) ||
      hasFlag(args, GIT_SUBCOMMAND_MUTATING_ARGUMENTS.get(subcommand) ?? new Set())
    ) {
      return { allowed: false, reason: refusals.gitArgument(described) };
    }
    if (
      !sandboxed &&
      (hasFlag(args, HARDENED_GIT_REFUSED_ARGUMENTS.get(subcommand) ?? new Set()) ||
        (HARDENED_LOG_SUBCOMMANDS.has(subcommand) && remergeDiffSelected(args)))
    ) {
      return { allowed: false, reason: refusals.gitArgument(described) };
    }
    const hardening = sandboxed ? undefined : HARDENED_GIT_ARGUMENTS.get(subcommand);
    // Straight after the subcommand, so a `--` among the arguments cannot turn
    // the flags into pathspecs.
    return {
      allowed: true,
      ...(gitDirectories || hardening
        ? { words: [program, ...globalOptions, subcommand, ...(hardening ?? []), ...args] }
        : {}),
      ...(gitDirectories ? { directories: gitDirectories } : {}),
    };
  }
  if (program === "awk" || program === "yq") {
    const args = tokens.slice(1);
    const reads = program === "awk" ? awkPrintsFields(args) : yqSelectsField(args);
    return reads ? { allowed: true } : { allowed: false, reason: refusals.argument(program) };
  }
  if (program === "sed") {
    return sedPrintsLines(tokens.slice(1))
      ? { allowed: true }
      : { allowed: false, reason: refusals.argument(program) };
  }
  if (READ_ONLY_COMMANDS.has(program)) {
    const args = tokens.slice(1);
    const mutating = MUTATING_ARGUMENTS.get(program);
    const limit = POSITIONAL_LIMITS.get(program);
    if (
      (mutating && hasFlag(args, mutating)) ||
      (limit && positionalCount(args, limit.valueOptions, limit.stopAtFirstOperand) > limit.max)
    ) {
      return { allowed: false, reason: refusals.argument(program) };
    }
    return { allowed: true };
  }
  return { allowed: false, reason: refusals.program(program) };
}

/** Options that change how `sed` reads or prints, never what it writes or runs. */
const SED_READING_OPTIONS: ReadonlySet<string> = new Set([
  "-n",
  "--quiet",
  "--silent",
  "-s",
  "--separate",
  "-u",
  "--unbuffered",
]);

/** Line ranges to print (`10,20p`, `1,$p`, `5p;40,60p`), or a line to stop at (`50q`). */
const SED_PRINT_SCRIPT =
  /^(?:(?:\d+|\$)(?:,(?:\d+|\$))?p(?:;(?:\d+|\$)(?:,(?:\d+|\$))?p)*;?|\d+q)$/;

/**
 * Whether `sed` is only printing lines of its input.
 *
 * sed's own script language writes files (`w`, `s///w`), runs commands (`e`,
 * `s///e`) and edits in place (`-i`), so a script is admitted only when it is
 * nothing but line-number ranges to print: `sed -n 120,180p file` is how a
 * reviewer reads part of a blob from `git show`. The script is the first
 * operand; the rest name the files read.
 */
function sedPrintsLines(args: readonly string[]): boolean {
  let script: string | undefined;
  let optionsEnded = false;
  for (const arg of args) {
    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && arg.startsWith("-") && arg !== "-") {
      if (!SED_READING_OPTIONS.has(arg)) return false;
      continue;
    }
    if (script === undefined) {
      if (!SED_PRINT_SCRIPT.test(arg)) return false;
      script = arg;
    }
  }
  return script !== undefined;
}

function ordinaryFileOperand(arg: string): boolean {
  return arg === "-" || (arg !== "" && !arg.startsWith("-"));
}

/** Only field printing and selecting a line by number, with an optional literal separator. */
function awkPrintsFields(args: readonly string[]): boolean {
  const first = args[0] ?? "";
  const scriptIndex =
    first === "-F" && /^[!-~]$/.test(args[1] ?? "") ? 2 : /^-F[!-~]$/.test(first) ? 1 : 0;
  const script = args[scriptIndex] ?? "";
  return (
    /^(?:NR[ \t]*==[ \t]*\d+|\{[ \t]*print[ \t]+\$\d+(?:[ \t]*,[ \t]*\$\d+)*[ \t]*\})$/.test(
      script,
    ) &&
    // AWK also interprets a `name=value` operand as an assignment.
    args
      .slice(scriptIndex + 1)
      .every((arg) => ordinaryFileOperand(arg) && !/^[a-zA-Z_][a-zA-Z0-9_]*=/.test(arg))
  );
}

/** Field selection only, across yq implementations with different option sets. */
function yqSelectsField(args: readonly string[]): boolean {
  const [selector = "", ...files] = args;
  return (
    /^(?:\.|(?:\.[a-zA-Z_][a-zA-Z0-9_]*)+)$/.test(selector) && files.every(ordinaryFileOperand)
  );
}

/** Positional arguments, not counting the values of `valueOptions`. */
function positionalCount(
  args: readonly string[],
  valueOptions: ReadonlySet<string>,
  stopAtFirstOperand = false,
): number {
  let count = 0;
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!optionsEnded && arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && arg.startsWith("-") && arg !== "-") {
      if (valueOptions.has(arg)) index += 1;
      continue;
    }
    count += 1;
    if (stopAtFirstOperand) optionsEnded = true;
  }
  return count;
}

function deny(reason: string): HookJSONOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

/**
 * The enforcement point for a read-only turn: a coordinator's, or any
 * `readOnly` turn (a graph reviewer, a pipeline review). `options.role`
 * picks only the refusal wording (`readOnlyRefusalRole`).
 *
 * Registered programmatically and never from settings, so a workspace cannot
 * remove it. Hooks run before deny rules, ask rules and the permission mode,
 * and a hook denial is final — which is what makes this, rather than
 * `canUseTool`, the place the boundary can actually be held.
 */
export function createCoordinatorReadOnlyHook(
  policy: NativeAgentExecutionPolicy,
  researchMcpServerNames: readonly string[] = coordinatorResearchMcpServersFromEnv(process.env).map(
    (server) => server.name,
  ),
  options: ReadOnlyCommandOptions = {},
): HookCallback {
  const refusals = refusalsFor(options.role ?? "coordinator");
  const deniedTools = new Set(claudeDeniedTools(policy));
  const deniedMcpPrefixes = [...deniedTools]
    .filter((tool) => tool.startsWith("mcp__") && tool.endsWith("__*"))
    .map((tool) => tool.slice(0, -1));
  const allowedMcpPrefixes = [
    claudeMcpToolPrefix("orkestrator"),
    ...researchMcpServerNames.map(claudeMcpToolPrefix),
    // A graph node's granted user servers (item 404). The coordinator's own
    // policy never carries a grant.
    ...(nativeAgentUserMcpGrant(policy) ?? []).map(claudeMcpToolPrefix),
  ];
  const readBoundary = (cwd: string) =>
    options.readBoundary !== undefined
      ? options.readBoundary
      : process.env[COORDINATOR_PROTECTED_DATA_DIR_ENV]
        ? coordinatorReadBoundary(claudeReadOnlyWorkspacePaths(cwd))
        : null;
  return async (input): Promise<HookJSONOutput> => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const toolName = input.tool_name;
    if (deniedTools.has(toolName)) {
      return deny(refusals.tool(toolName));
    }
    if (WAITING_TOOLS.has(toolName)) {
      return deny(refusals.waiting(toolName));
    }
    if (deniedMcpPrefixes.some((prefix) => toolName.startsWith(prefix))) {
      return deny(`This session's policy denies the MCP server behind ${toolName}.`);
    }
    if (toolName.startsWith("mcp__")) {
      // Project MCP servers are arbitrary programs. Only Orkestrator's own
      // scoped server is reachable, which is also the only one whose
      // capabilities the coordinator credential bounds, plus the remote
      // research servers the launcher named.
      if (!allowedMcpPrefixes.some((prefix) => toolName.startsWith(prefix))) {
        return deny(refusals.mcp(toolName));
      }
      return {};
    }
    if (toolName === "Bash") {
      const toolInput = input.tool_input as
        { command?: unknown; dangerouslyDisableSandbox?: unknown } | undefined;
      if (toolInput?.dangerouslyDisableSandbox === true) {
        return deny(refusals.unsandboxed);
      }
      const command = typeof toolInput?.command === "string" ? toolInput.command : "";
      const verdict = isReadOnlyShellCommand(command, {
        ...options,
        cwd: input.cwd,
        workspaceRoot: options.workspaceRoot ?? input.cwd,
      });
      if (!verdict.allowed) return deny(verdict.reason!);
      const boundary = readBoundary(input.cwd);
      // Per stage and per directory it may run in: the boundary reads each
      // stage's own program and arguments, relative to where they resolve.
      if (
        boundary &&
        (verdict.stages ?? []).some((stage) =>
          (stage.directories ?? [input.cwd]).some((directory) =>
            shellCommandRefused(boundary, stage.words, directory, {
              traversal: options.commandSandbox === "unavailable",
            }),
          ),
        )
      ) {
        return deny(refusals.dataDirectory);
      }
      if (verdict.command !== undefined) {
        // No decision: the rewritten command still goes through the turn's
        // allowlist and deny policy, exactly as the original would have.
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            updatedInput: {
              ...(input.tool_input as Record<string, unknown>),
              command: verdict.command,
            },
          },
        };
      }
      return {};
    }
    // The CLI runs these itself, outside the sandbox, so only this stops them.
    if (toolName === "Read" || toolName === "Grep" || toolName === "Glob") {
      const boundary = readBoundary(input.cwd);
      const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
      if (boundary && readToolRefused(boundary, toolName, toolInput, input.cwd)) {
        return deny(refusals.dataDirectory);
      }
    }
    return {};
  };
}

/**
 * Process-level policy authority, matching the codex bridge's own.
 *
 * The launcher starts a coordinator bridge with this set, so every session in
 * this process is a coordinator session whatever a request body says. Without
 * it, a permissive policy persisted before an upgrade — or supplied by any
 * caller that reached the port — would survive a restart and quietly widen the
 * boundary on a live conversation.
 */
export const BRIDGE_EXECUTION_POLICY_ENV = "ORKESTRATOR_BRIDGE_EXECUTION_POLICY";

export function processExecutionPolicyIsCoordinator(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[BRIDGE_EXECUTION_POLICY_ENV] === "coordinator-read-only";
}

/** The policy a coordinator process runs under, regardless of the request. */
export function coordinatorProcessPolicy(
  env: NodeJS.ProcessEnv = process.env,
): NativeAgentExecutionPolicy {
  return {
    id: "coordinator-read-only",
    sandbox: "provider",
    approvals: "deny",
    projectResources: false,
    capabilityPolicy: coordinatorCapabilityPolicy(coordinatorWebResearchFromEnv(env)),
    networkAccess: "restricted",
  };
}

/**
 * Resolve the policy actually in force for a session in this process.
 *
 * Returns the caller's policy unchanged outside a coordinator process, and the
 * coordinator policy inside one — including when the caller supplied none,
 * which is the case a restored session hits.
 */
export function effectiveExecutionPolicy(
  requested: NativeAgentExecutionPolicy | undefined,
  env: NodeJS.ProcessEnv = process.env,
): NativeAgentExecutionPolicy | undefined {
  if (processExecutionPolicyIsCoordinator(env)) return coordinatorProcessPolicy();
  if (!env[BUG_REPORT_WORKSPACE_ENV]) return requested;
  return {
    id: requested?.id ?? "interactive-host",
    approvals: requested?.approvals ?? "ask",
    networkAccess: requested?.networkAccess ?? "full",
    ...requested,
    sandbox: "provider",
    projectResources: false,
  };
}
