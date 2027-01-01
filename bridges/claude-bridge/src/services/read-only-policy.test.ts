import {
  COORDINATOR_WORKER_OFFER,
  ORKESTRATOR_HOME_PROCESS_ENV,
  ORKESTRATOR_WORK_OFFER,
} from "@orkestrator/protocol/coordinator";
import { describe, expect, test } from "bun:test";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import {
  BRIDGE_EXECUTION_POLICY_ENV,
  claudeDeniedTools,
  claudeReadOnlyAllowedTools,
  claudeReadOnlySandbox,
  coordinatorProcessPolicy,
  createCoordinatorReadOnlyHook,
  effectiveExecutionPolicy,
  isReadOnlyShellCommand,
  readOnlyRefusalRole,
} from "./read-only-policy.js";

const coordinatorPolicy: NativeAgentExecutionPolicy = coordinatorProcessPolicy();

async function decide(toolName: string, toolInput: Record<string, unknown> = {}, cwd?: string) {
  const hook = createCoordinatorReadOnlyHook(coordinatorPolicy, undefined, {
    commandSandbox: "required",
  });
  const output = await hook(
    {
      hook_event_name: "PreToolUse",
      cwd,
      tool_name: toolName,
      tool_input: toolInput,
    } as never,
    undefined as never,
    { signal: new AbortController().signal } as never,
  );
  return (
    output as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    }
  ).hookSpecificOutput;
}

describe("Claude coordinator read-only policy", () => {
  test("capabilities translate to Claude's own tool names", () => {
    // The policy's `toolPolicy` carries Codex's names, which match nothing
    // here; this is the mapping that makes one policy work on both.
    expect(claudeDeniedTools(coordinatorPolicy).toSorted()).toEqual([
      "ApplyPatch",
      "Edit",
      "EnterWorktree",
      "ExitWorktree",
      "MultiEdit",
      "NotebookEdit",
      "PowerShell",
      "RemoteTrigger",
      "WebFetch",
      "WebSearch",
      "Write",
    ]);
  });

  test("the allowlist includes Orkestrator's tools, because a deny policy refuses the rest", () => {
    const allowed = claudeReadOnlyAllowedTools({ agentMcpServerNames: ["orkestrator"] });
    expect(allowed).toContain("Read");
    expect(allowed).toContain("mcp__orkestrator__*");
    expect(allowed).not.toContain("Write");
    expect(allowed).not.toContain("Edit");
    // Without a server there is nothing to allow, and no wildcard is emitted
    // that could match some other server.
    expect(claudeReadOnlyAllowedTools({ agentMcpServerNames: [] })).not.toContain(
      "mcp__orkestrator__*",
    );
  });

  test("the sandbox closes the model's own escape hatch", () => {
    const sandbox = claudeReadOnlySandbox(coordinatorPolicy);
    expect(sandbox.enabled).toBe(true);
    expect(sandbox.allowUnsandboxedCommands).toBe(false);
    expect(sandbox.failIfUnavailable).toBe(true);
    expect(sandbox.excludedCommands).toEqual([]);
    expect(sandbox.network).toMatchObject({ strictAllowlist: true, allowedDomains: [] });
    expect(sandbox.network.allowLocalBinding).toBe(false);
    // Without a named checkout there is nothing to deny; the bridge always names one.
    expect(sandbox.filesystem.denyWrite).toEqual([]);
  });

  test("the sandbox denies writes to the checkout, which its default would allow", () => {
    const sandbox = claudeReadOnlySandbox(coordinatorPolicy, {
      workspaces: ["/work/repo", "/private/work/repo", "/work/repo"],
    });
    expect(sandbox.filesystem.denyWrite).toEqual(["/work/repo", "/private/work/repo"]);
    expect(sandbox.failIfUnavailable).toBe(true);
  });

  test("a host the launcher found without a working sandbox does not ask for one", () => {
    // The launcher's probe covers bubblewrap that cannot nest the CLI's
    // namespace (Ubuntu's AppArmor profile), where the CLI would start a
    // requested sandbox and every command would fail.
    const sandbox = claudeReadOnlySandbox(coordinatorPolicy, { commandSandbox: "unavailable" });
    expect(sandbox.enabled).toBe(false);
    expect(sandbox.failIfUnavailable).toBe(false);
    // The escape hatch stays closed whether or not the sandbox starts.
    expect(sandbox.allowUnsandboxedCommands).toBe(false);
    expect(claudeReadOnlySandbox(coordinatorPolicy, { commandSandbox: "required" })).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
    });
  });

  test("write and network tools are denied by the hook", async () => {
    // Also the tools a skill's or plugin command's `allowed-tools` could grant
    // past `canUseTool`: a worktree is a write, PowerShell is a shell the hook
    // cannot vet, and RemoteTrigger reaches the network.
    for (const tool of [
      "Write",
      "Edit",
      "MultiEdit",
      "NotebookEdit",
      "WebFetch",
      "EnterWorktree",
      "ExitWorktree",
      "PowerShell",
      "RemoteTrigger",
    ]) {
      const decision = await decide(tool, {});
      expect(decision?.permissionDecision).toBe("deny");
      expect(decision?.permissionDecisionReason).toContain("read-only");
      expect(decision?.permissionDecisionReason).toContain("offer to create a worker environment");
    }
  });

  test("waiting tools are refused with the reason, not just refused", async () => {
    for (const tool of ["Monitor", "ScheduleWakeup", "CronCreate", "CronList", "CronDelete"]) {
      const decision = await decide(tool, {});
      expect(decision?.permissionDecision).toBe("deny");
      // The allowlist would refuse these anyway. What matters is that the model
      // is told why, so it ends its turn instead of trying the next tool that
      // might let it wait.
      expect(decision?.permissionDecisionReason).toContain("do not wait");
      expect(decision?.permissionDecisionReason).toContain("end your turn");
    }
  });

  test("home conversations cannot bypass the switch with shell or native reads", async () => {
    const old = process.env.ORKESTRATOR_HOME_COORDINATOR;
    const data = process.env.ORKESTRATOR_COORDINATOR_PROTECTED_DATA_DIR;
    try {
      process.env.ORKESTRATOR_HOME_COORDINATOR = "1";
      process.env.ORKESTRATOR_COORDINATOR_PROTECTED_DATA_DIR = "/private/data";
      for (const name of ["Bash", "Grep", "Glob", "Agent", "Read"]) {
        expect(
          (await decide(name, { command: "ls", file_path: "~/sample" }, "/private/workspace"))
            ?.permissionDecision,
        ).toBe("deny");
      }
      expect(
        await decide("mcp__orkestrator__read_home_file", {}, "/private/workspace"),
      ).toBeUndefined();
    } finally {
      if (old === undefined) delete process.env.ORKESTRATOR_HOME_COORDINATOR;
      else process.env.ORKESTRATOR_HOME_COORDINATOR = old;
      if (data === undefined) delete process.env.ORKESTRATOR_COORDINATOR_PROTECTED_DATA_DIR;
      else process.env.ORKESTRATOR_COORDINATOR_PROTECTED_DATA_DIR = data;
    }
  });

  test("read tools pass through untouched", async () => {
    for (const tool of ["Read", "Glob", "Grep", "TodoWrite"]) {
      expect(await decide(tool, {})).toBeUndefined();
    }
  });

  test("only Orkestrator's own MCP tools are reachable", async () => {
    expect(await decide("mcp__orkestrator__launch_environment", {})).toBeUndefined();
    const denied = await decide("mcp__project-server__deploy", {});
    expect(denied?.permissionDecision).toBe("deny");
  });

  test("MCP rules use the CLI's normalised server name", async () => {
    // The CLI names a `docs.search v2` server's tools `mcp__docs_search_v2__…`
    // and matches an allow rule only against that spelling.
    expect(claudeReadOnlyAllowedTools({ researchMcpServerNames: ["docs.search v2"] })).toContain(
      "mcp__docs_search_v2__*",
    );
    const hook = createCoordinatorReadOnlyHook(coordinatorPolicy, ["docs.search v2"]);
    const output = await hook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "mcp__docs_search_v2__query",
        tool_input: {},
      } as never,
      undefined as never,
      { signal: new AbortController().signal } as never,
    );
    expect(output).toEqual({});
  });

  test("a command asking to leave the sandbox is denied", async () => {
    const decision = await decide("Bash", {
      command: "ls",
      dangerouslyDisableSandbox: true,
    });
    expect(decision?.permissionDecision).toBe("deny");
    expect(decision?.permissionDecisionReason).toContain("outside the sandbox");
  });

  test("read-only commands are allowed and mutating ones are not", async () => {
    for (const command of [
      "ls -la",
      "rg TODO src",
      "git status",
      "git log --oneline -5",
      "cat README.md",
    ]) {
      expect(isReadOnlyShellCommand(command, { commandSandbox: "required" }).allowed).toBe(true);
      expect(await decide("Bash", { command })).toBeUndefined();
    }
    for (const command of [
      "rm -rf src",
      "touch new-file",
      "git commit -m x",
      "git push",
      "npm install",
      "gh pr create",
      "tee out.txt",
    ]) {
      expect(isReadOnlyShellCommand(command, { commandSandbox: "required" }).allowed).toBe(false);
      expect((await decide("Bash", { command }))?.permissionDecision).toBe("deny");
    }
  });

  // Where the OS sandbox cannot start (Claude on Windows, Linux without
  // bubblewrap) the hook is the whole boundary, so every one of these would be
  // a write or a network call that nothing else stops.
  test("reading programs with a writing argument are refused without any metacharacter", () => {
    for (const command of [
      // A second positional is an output file.
      "uniq in.txt out.txt",
      "uniq -c in.txt out.txt",
      "xxd in.bin out.txt",
      "xxd in.txt -out.txt",
      "xxd -r dump.txt -out.bin",
      "xxd in.txt -c 16",
      "xxd -- in.txt -out.txt",
      "xxd -r -c 16 dump.txt out.bin",
      // Clustered or attached one-letter flags are the same flag.
      "sort -no out.txt in.txt",
      "sort -oout.txt in.txt",
      "sort -T . big.txt",
      "sort --compress-program=gzip big.txt",
      "yq -iP .a=1 file.yaml",
      "yq -s .name file.yaml",
      "file -C -m magic",
      "hostname evil",
      // gawk writes and loads programs through options; only a literal -F passes.
      "awk -i inplace NR==1 file",
      "awk -iinplace NR==1 file",
      "awk -f prog.awk file",
      "awk -o file",
      "awk --profile=prof.out NR==1 file",
      "awk -F : -v n=1 NR==n file",
      // Git output files and programs chosen by argument.
      "git diff --output=patch.diff",
      "git log -p --output patch.diff",
      "git show --ext-diff HEAD",
      "git cat-file --filters HEAD:file",
      "git --config-env=core.pager=HOME log",
      "git grep -O TODO",
      "git grep --open-files-in-pager=vim TODO",
      // A path names whatever the checkout put there.
      "bin/cat README.md",
      "./ls",
      "/usr/bin/cat README.md",
    ]) {
      const verdict = isReadOnlyShellCommand(command, { commandSandbox: "required" });
      expect({ command, allowed: verdict.allowed }).toEqual({ command, allowed: false });
    }
  });

  test("shell argument transformations and abbreviated writing flags are refused", async () => {
    for (const command of [
      "sort '-oout.txt' in.txt",
      'git diff "--output=patch.diff"',
      "find . '-delete'",
      "git grep '-O' sh",
      "awk '-i' inplace NR==1 file",
      String.raw`sort \-oout.txt in.txt`,
      String.raw`git diff --out\put=patch.diff`,
      `sort -o'out.txt' in.txt`,
      `git diff --out"put"=patch.diff`,
      "uniq *.txt",
      "uniq [ab].txt",
      "xxd ?.bin",
      "sort --out=x in",
      "sort --comp=sh in",
      "git grep --open=rm TODO",
      "file --comp -m magic",
    ]) {
      expect({
        command,
        allowed: isReadOnlyShellCommand(command, { commandSandbox: "required" }).allowed,
      }).toEqual({
        command,
        allowed: false,
      });
      expect((await decide("Bash", { command }))?.permissionDecision).toBe("deny");
    }
    expect(isReadOnlyShellCommand("uniq in.txt").allowed).toBe(true);
    expect(
      isReadOnlyShellCommand("git remote get-url origin", { commandSandbox: "required" }).allowed,
    ).toBe(true);
  });

  test("network commands are refused because coordinator commands have no network", () => {
    for (const command of [
      "gh api repos/foo/bar",
      "gh api -f title=x repos/foo/bar/issues",
      "gh status",
      "git ls-remote https://example.com/repo",
      "git ls-remote --upload-pack=touch .",
      "git fetch origin",
      "git remote show origin",
      "git remote show https://example.com/repo",
      "curl https://example.com",
    ]) {
      const verdict = isReadOnlyShellCommand(command, { commandSandbox: "required" });
      expect({ command, allowed: verdict.allowed }).toEqual({ command, allowed: false });
      expect(verdict.reason).toContain("no network access");
      expect(verdict.reason).toContain("offer to create a worker environment");
    }
  });

  test("git options before the subcommand cannot choose another repository", async () => {
    for (const command of [
      // A committed bare-repo layout whose `config` names `core.fsmonitor`.
      "git --git-dir=vendor/evil status",
      "git --git-dir vendor/evil status",
      "git --work-tree=../other diff",
      "git --namespace=x log",
      "git --attr-source=HEAD diff",
      "git --glob-pathspecs log",
      "git --bare log",
      "git -c core.fsmonitor=touch status",
      // Allowlisted options do not carry an unlisted one through.
      "git --no-pager --git-dir=vendor/evil log",
      // Git does not abbreviate its own options, so neither does the allowlist.
      "git --no-p log",
    ]) {
      const verdict = isReadOnlyShellCommand(command, { commandSandbox: "required" });
      expect({ command, allowed: verdict.allowed }).toEqual({ command, allowed: false });
      expect(verdict.reason).toContain("before the subcommand");
      expect((await decide("Bash", { command }))?.permissionDecision).toBe("deny");
    }
    for (const command of [
      "git --no-pager log --oneline",
      "git -P diff --stat",
      "git --no-optional-locks status",
      "git --literal-pathspecs ls-files",
    ]) {
      const verdict = isReadOnlyShellCommand(command, { commandSandbox: "required" });
      expect({ command, allowed: verdict.allowed }).toEqual({ command, allowed: true });
    }
    // `-C` may only name a directory inside the checkout, and only where the
    // shell's directory is known to resolve it against.
    for (const options of [{}, { cwd: "/workspace" }]) {
      const verdict = isReadOnlyShellCommand("git -C ../other status", {
        commandSandbox: "required",
        ...options,
      });
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toContain("within this checkout only");
    }
    expect(
      isReadOnlyShellCommand("git --git-dir=vendor/evil status", {
        commandSandbox: "required",
        role: "read-only",
      }).reason,
    ).toBe(
      "Git commands in this session run against this checkout only, so the Git option `--git-dir=vendor/evil` is not available before the subcommand. Start with the subcommand, as in `git log -3`; only `-C <folder in the checkout>` and `--no-pager` may come first.",
    );
  });

  test("hook-only Git inspection cannot invoke configured helpers", async () => {
    expect(isReadOnlyShellCommand("git diff").allowed).toBe(false);
    const options = { commandSandbox: "unavailable" } as const;
    const hook = createCoordinatorReadOnlyHook(coordinatorPolicy, [], options);
    for (const command of ["git diff", "git status", "git --git-dir=.git diff", "git log -p"]) {
      expect(isReadOnlyShellCommand(command, options).allowed).toBe(false);
      const output = await hook(
        { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } } as never,
        undefined as never,
        { signal: new AbortController().signal } as never,
      );
      expect(output).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
    }
    expect(isReadOnlyShellCommand("cat in.txt", options).allowed).toBe(true);
  });

  test("the reading forms of hardened programs stay available", () => {
    for (const command of [
      "uniq in.txt",
      "uniq -c -f 2 in.txt",
      "xxd in.bin",
      "xxd -c 16 -l 64 in.bin",
      "sort -n in.txt",
      "sort -t : -k 2 in.txt",
      "yq .name file.yaml",
      "awk NR==1 file",
      "awk -F, NR==1 file",
      "awk -F : NR==1 file",
      "hostname",
      "git diff --stat",
      "git log --output-indicator-new=+ -p",
      "git grep -n TODO",
      "file README.md",
    ]) {
      const verdict = isReadOnlyShellCommand(command, { commandSandbox: "required" });
      expect({ command, allowed: verdict.allowed }).toEqual({ command, allowed: true });
    }
  });

  test("shell composition is refused, because the checked command is not the one that runs", async () => {
    for (const command of [
      "cat a > b",
      "echo $(rm -rf .)",
      "ls; rm -rf .",
      "ls && touch x",
      "cat a | tee b",
      "sudo ls",
      "echo `whoami`",
      // A newline separates commands exactly as `;` does, while a whitespace
      // split reduces the pair to its harmless-looking first half.
      "ls\nrm -rf .",
      "printf x\nrm y",
      "cat a\r\ntouch b",
      "git status\n\ngit push",
    ]) {
      const verdict = isReadOnlyShellCommand(command, { commandSandbox: "required" });
      expect(verdict.allowed).toBe(false);
      expect((await decide("Bash", { command }))?.permissionDecision).toBe("deny");
    }
  });

  test("a program that launches another program is not a read", async () => {
    // `env` was allowlisted, which made the check inspect the launcher rather
    // than the command that actually runs. `git difftool` is the same shape:
    // it reads, but it reads by running whatever `diff.tool` names — and that
    // comes from the checkout's own configuration.
    for (const command of [
      "env rm -rf src",
      "env touch pwned",
      "env",
      "git difftool HEAD~1",
      "git difftool --tool=evil",
    ]) {
      expect(isReadOnlyShellCommand(command, { commandSandbox: "required" }).allowed).toBe(false);
      expect((await decide("Bash", { command }))?.permissionDecision).toBe("deny");
    }
    // The reading form it replaces stays available.
    expect(isReadOnlyShellCommand("git diff HEAD~1", { commandSandbox: "required" }).allowed).toBe(
      true,
    );
  });

  test("a script shipped in a skill directory cannot be run", async () => {
    // Coordinator skills link their supporting files from the user's and the
    // project's skill directories, so the scripts are readable. Running one is
    // still a shell command, judged like any other.
    const scripts =
      "/home/me/.claude/orkestrator/coordinator-skills/project-skills-0/skills/release";
    for (const command of [
      `${scripts}/scripts/tag.sh`,
      "./scripts/tag.sh",
      "scripts/tag.sh",
      `bash ${scripts}/scripts/tag.sh`,
      "sh scripts/tag.sh",
      "zsh scripts/tag.sh",
      "python3 scripts/release.py",
      "node scripts/release.mjs",
      "bun scripts/release.ts",
      "source scripts/env.sh",
    ]) {
      expect(isReadOnlyShellCommand(command, { commandSandbox: "required" }).allowed).toBe(false);
      expect((await decide("Bash", { command }))?.permissionDecision).toBe("deny");
    }
    expect(isReadOnlyShellCommand(`cat ${scripts}/scripts/tag.sh`).allowed).toBe(true);
  });

  test("an allowlisted program is still refused when its arguments write", async () => {
    for (const command of [
      "find . -delete",
      "find . -execdir rm {} +",
      "find . -fprintf out.txt %p",
      "sort -o out.txt in.txt",
      "sort --output=out.txt in.txt",
      "yq -i '.a=1' f.yaml",
      "yq --inplace '.a=1' f.yaml",
      "fd -x rm",
      "rg --pre ./evil.sh TODO",
      "date -s 2020-01-01",
    ]) {
      expect(isReadOnlyShellCommand(command, { commandSandbox: "required" }).allowed).toBe(false);
      expect((await decide("Bash", { command }))?.permissionDecision).toBe("deny");
    }
    // `-execdir rm {} +` is caught earlier as composition; the argument rule is
    // what refuses the forms that carry no shell metacharacter at all.
    expect(isReadOnlyShellCommand("find . -delete").reason).toContain(
      "argument that writes or runs another program",
    );
    // The reading forms of the same tools stay available.
    for (const command of [
      "find . -name file.ts",
      "sort in.txt",
      "yq .a f.yaml",
      "fd -e ts",
      "rg TODO src",
      "date",
    ]) {
      expect(isReadOnlyShellCommand(command, { commandSandbox: "required" }).allowed).toBe(true);
    }
  });

  test("a git subcommand that reads or writes by argument is judged on the argument", async () => {
    for (const command of [
      "git branch -D feature",
      "git branch --delete feature",
      "git branch new-feature",
      "git tag -d v1.0",
      "git tag v1.0",
      "git remote remove origin",
      "git remote set-url origin https://example.invalid/x.git",
      "git config user.email someone@example.invalid",
      "git config --global user.email someone@example.invalid",
      "git config --unset user.email",
      "git config set user.email someone@example.invalid",
    ]) {
      const verdict = isReadOnlyShellCommand(command, { commandSandbox: "required" });
      expect(verdict.allowed).toBe(false);
      expect((await decide("Bash", { command }))?.permissionDecision).toBe("deny");
    }
    for (const command of [
      "git branch",
      "git branch -a",
      "git branch --list feature-a",
      "git branch --show-current",
      "git tag",
      "git tag --list v1.0",
      "git remote",
      "git remote -v",
      "git remote get-url origin",
      "git config user.email",
      "git config --global user.email",
      "git config --get user.email",
      "git config -l",
      "git config list",
    ]) {
      expect(isReadOnlyShellCommand(command, { commandSandbox: "required" }).allowed).toBe(true);
      expect(await decide("Bash", { command })).toBeUndefined();
    }
  });

  test("an inherited object property is not a rule", async () => {
    // The subcommand comes from the model. A plain-object lookup for these
    // returns a function off `Object.prototype`, and calling it yields a truthy
    // value — an allow decision reached without any rule matching.
    for (const command of [
      "git constructor",
      "git toString",
      "git valueOf --oneline",
      "git hasOwnProperty branch",
    ]) {
      expect(isReadOnlyShellCommand(command, { commandSandbox: "required" }).allowed).toBe(false);
      expect((await decide("Bash", { command }))?.permissionDecision).toBe("deny");
    }
  });

  test("a refusal names the command it refused rather than a template fragment", () => {
    const verdict = isReadOnlyShellCommand("git commit -m x", { commandSandbox: "required" });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toStartWith(
      "Coordinator is read-only, so `git commit` is not available here. These Git commands run: blame, ",
    );
    expect(verdict.reason).toEndWith(COORDINATOR_WORKER_OFFER);
    expect(verdict.reason).not.toContain(".trim()");
    // A bare `git` with no subcommand still reads back cleanly.
    expect(isReadOnlyShellCommand("git", { commandSandbox: "required" }).reason).toStartWith(
      "Coordinator is read-only, so `git` is not available here. ",
    );
  });

  test("beside Orkestrator, a refusal passes the work on instead of offering a worker", () => {
    const previous = process.env[ORKESTRATOR_HOME_PROCESS_ENV];
    process.env[ORKESTRATOR_HOME_PROCESS_ENV] = "1";
    try {
      const { reason } = isReadOnlyShellCommand("git commit -m x", { commandSandbox: "required" });
      expect(reason).toStartWith(
        "Coordinator is read-only, so `git commit` is not available here.",
      );
      expect(reason).toEndWith(ORKESTRATOR_WORK_OFFER);
    } finally {
      if (previous === undefined) delete process.env[ORKESTRATOR_HOME_PROCESS_ENV];
      else process.env[ORKESTRATOR_HOME_PROCESS_ENV] = previous;
    }
  });

  test("a read-only turn that is not a coordinator is refused in neutral words", async () => {
    // Same decisions, different speaker: a graph reviewer has no worker to
    // delegate to and is not a coordinator.
    const options = { commandSandbox: "required", role: "read-only" } as const;
    const refusals = [
      isReadOnlyShellCommand("git commit -m x", options).reason,
      isReadOnlyShellCommand("git push origin HEAD", options).reason,
      isReadOnlyShellCommand("touch file", options).reason,
      isReadOnlyShellCommand("sort -o out in", options).reason,
      isReadOnlyShellCommand("ls > out", options).reason,
      isReadOnlyShellCommand("cd /", { ...options, cwd: "/workspace" }).reason,
      isReadOnlyShellCommand("bin/cat x", options).reason,
      isReadOnlyShellCommand("git status", { role: "read-only" }).reason,
    ];
    expect(refusals[0]).toStartWith(
      "This session is read-only, so `git commit` is not available here.",
    );
    expect(refusals[1]).toStartWith(
      "This session is read-only, so `git push` is not available here.",
    );
    const hook = createCoordinatorReadOnlyHook(coordinatorPolicy, [], options);
    const reasons: string[] = [];
    for (const [tool_name, tool_input] of [
      ["Write", {}],
      ["Monitor", {}],
      ["mcp__project__tool", {}],
      ["Bash", { command: "rm -rf src" }],
      ["Bash", { command: "ls", dangerouslyDisableSandbox: true }],
    ] as const) {
      const output = (await hook(
        { hook_event_name: "PreToolUse", tool_name, tool_input } as never,
        undefined as never,
        { signal: new AbortController().signal } as never,
      )) as { hookSpecificOutput?: { permissionDecisionReason?: string } };
      reasons.push(output.hookSpecificOutput?.permissionDecisionReason ?? "");
    }
    expect(reasons[0]).toBe("This session is read-only, so Write is not available.");
    for (const reason of [...refusals, ...reasons]) {
      expect(reason).toBeTruthy();
      expect(reason).not.toMatch(/coordinator|worker environment|delegat/i);
    }
  });

  test("the refusal role follows the process and the turn, not the policy id alone", () => {
    const coordinatorEnv = { [BRIDGE_EXECUTION_POLICY_ENV]: "coordinator-read-only" };
    // A coordinator bridge speaks as a coordinator, whatever the turn.
    expect(readOnlyRefusalRole(undefined, true, coordinatorEnv)).toBe("coordinator");
    // An ordinary bridge's `readOnly` turn (a graph reviewer, a pipeline review).
    expect(readOnlyRefusalRole(undefined, true, {})).toBe("read-only");
    expect(readOnlyRefusalRole(coordinatorPolicy, true, {})).toBe("read-only");
    // A session that runs under the coordinator policy outright.
    expect(readOnlyRefusalRole(coordinatorPolicy, false, {})).toBe("coordinator");
    // The default wording stays the coordinator's.
    expect(isReadOnlyShellCommand("touch x").reason).toContain("Coordinator is read-only");
  });

  test("an empty command is not a mutation", () => {
    expect(isReadOnlyShellCommand("   ").allowed).toBe(true);
  });

  test("process authority replaces whatever a caller asked for", () => {
    const permissive: NativeAgentExecutionPolicy = {
      id: "interactive-host",
      sandbox: "none",
      approvals: "auto-approve",
      projectResources: true,
      networkAccess: "full",
    };
    const coordinatorEnv = { [BRIDGE_EXECUTION_POLICY_ENV]: "coordinator-read-only" };
    expect(effectiveExecutionPolicy(permissive, coordinatorEnv)).toMatchObject({
      id: "coordinator-read-only",
      approvals: "deny",
      projectResources: false,
    });
    // A restored session that carries no policy at all is the case a restart
    // hits, and it must still be a coordinator inside a coordinator process.
    expect(effectiveExecutionPolicy(undefined, coordinatorEnv)).toMatchObject({
      id: "coordinator-read-only",
    });
    // Outside one, nothing is imposed.
    expect(effectiveExecutionPolicy(permissive, {})).toBe(permissive);
    expect(effectiveExecutionPolicy(undefined, {})).toBeUndefined();
  });
});
