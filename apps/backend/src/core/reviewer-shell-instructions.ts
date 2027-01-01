/**
 * What a reviewer is told about Git and its shell.
 *
 * Every provider's packaged reviewer gets {@link GIT_REFUSED_RULE}. An OpenCode
 * reviewer's shell is checked command by command
 * (`opencode2/policy-rules.ts`), so one refusal says nothing about Git itself:
 * its prompt gets another rule and a short list of what runs. A Codex reviewer
 * in a container runs without Codex's sandbox, where the bridge declines
 * `git diff` and every command that is not plain reading
 * (`bridges/codex-bridge/src/codex-read-only-exec-rules.ts`): its prompt sends
 * it to the prepared diff first. Here rather than
 * in `review/`, because the branch runner that dispatches every panel reviewer
 * applies it and `review/` imports the runner.
 */
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";

const READ_SEALED_DIFF =
  "read the diff from the file the package's `diffArtifact.path` names instead, which Orkestrator wrote from the same range and verified before dispatch. If the package has no `diffArtifact`, its limitations say why; review the `changedFiles` it lists and record that you could not read the diff as a limitation.";

/** The packaged reviewer's rule for where the diff comes from. */
export const RUN_DIFF_COMMAND_RULE =
  "- The package names the reviewed range and the exact `diffCommand` that produces it. When there are no `diffChunks`, run that command yourself to read the diff.";

const CODEX_PREPARED_DIFF_RULE =
  "- Read the prepared diff first: the file listed under Review package above (the package's `diffArtifact.path`), or your share of its numbered parts when there are any. Orkestrator wrote it from the reviewed range and verified it before dispatch. Do not run the package's `diffCommand`: this session declines it.";

const CODEX_GIT_REFUSED_RULE =
  "- This session declines `git diff`, `git show` and `git log`. Do not retry them. If the package has no `diffArtifact`, its limitations say why; review the `changedFiles` it lists and record that you could not read the diff as a limitation.";

const CODEX_REVIEWER_SHELL_SECTION = `## Shell commands in this session

- These run: \`cat\`, \`head\`, \`tail\`, \`grep\`, \`ls\`, \`nl\`, \`wc\`, \`cut\`, \`stat\`, \`git status\`, \`git ls-files\`, \`git merge-base\` and \`git rev-parse\`, joined with \`|\`, \`&&\` or \`;\`.
- One part that does not run declines the whole command. That includes an unquoted file pattern (\`*.ts\`), a redirection (also \`2>/dev/null\`), a variable, \`$(...)\`, and programs such as \`diff\`, \`sed\`, \`rg\` and \`find\`. Name every file exactly, and read a range of lines with \`head -n 120 <file> | tail -n 40\`.
- To find files use \`git ls-files <folder>\`; to search use \`grep -rn '<text>' <folder>\`.`;

/** The packaged reviewer's rule for a session without Git. */
export const GIT_REFUSED_RULE = `- When this session refuses Git commands (some read-only sessions do), do not retry them: ${READ_SEALED_DIFF}`;

const OPENCODE_GIT_REFUSED_RULE = `- A refused command does not mean that Git is refused. Run the plain reading command once by itself, such as \`git show <headRef>:<path>\`. Only when that is refused too, treat Git as refused in this session and do not retry it: ${READ_SEALED_DIFF}`;

/** One sentence each on what an OpenCode reviewer's shell runs and refuses. */
export const OPENCODE_REVIEWER_SHELL_RUNS =
  "These run: reading Git commands (`git show`, `git diff`, `git log`, `git grep`, `git blame` and the like), `cat`, `head`, `tail`, `grep`, `rg`, `ls`, `find`, `wc`, `stat`, `pwd`, `echo`, `nl`, `cut`, `sort`, `uniq`, `jq`, `paste`, `fold`, `cmp`, `shasum`, `df`, `uname`, `uptime`, `true`, `command -v`, and `sed -n '10,20p;40,50p'` with line numbers. Join them with `|`, `;`, `&&` or `||`. End a command with `2>/dev/null`, `>/dev/null` or `2>&1` to send its output away.";
export const OPENCODE_REVIEWER_SHELL_REFUSES =
  "These do not: any other redirection, variables and assignments, `$(...)`, loops, `{a,b}`, options that write a file or start a program (`sort -o`, `find -exec`), any other form of `sed`, and any other program. `<`, `>` and backticks are refused inside quotes too: in a search pattern write `.` in their place, such as `rg '=.' src` for `=>`.";

const OPENCODE_REVIEWER_SHELL_SECTION = `## Shell commands in this session

- ${OPENCODE_REVIEWER_SHELL_RUNS}
- ${OPENCODE_REVIEWER_SHELL_REFUSES}
- One refused part refuses the whole command. After a refusal, run the plain reading command once by itself before you conclude that Git or the shell is refused.`;

/**
 * What a policy makes of the reviewer's shell. Here because the prompt and the
 * session's rules (`opencode2/policy-rules.ts`) must agree on it.
 */
export function openCodeReviewShellAction(
  policy: NativeAgentExecutionPolicy,
): "allow" | "ask" | "deny" {
  const denied = new Set(policy.toolPolicy?.deny ?? []);
  // OpenCode has used both ids for the same capability. A deny under either
  // spelling is a deny under both, including the coordinator's `shell` rule.
  if (denied.has("*") || denied.has("bash") || denied.has("shell")) return "deny";
  const allowed = new Set(policy.toolPolicy?.allow ?? []);
  if (allowed.has("*") || allowed.has("bash") || allowed.has("shell")) return "allow";
  return policy.approvals === "auto-approve"
    ? "allow"
    : policy.approvals === "deny"
      ? "deny"
      : "ask";
}

/** `prompt` with the last line that is `from` replaced: a ticket may quote it earlier. */
function withRule(lines: string[], from: string, to: string): void {
  const index = lines.lastIndexOf(from);
  if (index >= 0) lines[index] = to;
}

/**
 * A new prompt for a Codex reviewer in a container, whose Git reads are
 * declined; the same prompt outside one, where Codex's own sandbox lets every
 * read run. A host whose kernel refuses that sandbox is known only to the
 * bridge, which tells the session itself (`codexReadOnlyExecRulesInstructions`).
 */
export function withCodexReviewerShell(prompt: string, policy: NativeAgentExecutionPolicy): string {
  // An inner sandbox setting keeps the container's network setting beside it.
  const container = policy.sandbox === "container" || policy.containerNetworkAccess !== undefined;
  if (!container) return prompt;
  const lines = prompt.split("\n");
  withRule(lines, RUN_DIFF_COMMAND_RULE, CODEX_PREPARED_DIFF_RULE);
  withRule(lines, GIT_REFUSED_RULE, CODEX_GIT_REFUSED_RULE);
  return `${lines.join("\n")}\n\n${CODEX_REVIEWER_SHELL_SECTION}`;
}

/** The prompt a reviewer of `agent` gets for the shell its session has under `policy`. */
export function withReviewerShell(
  agent: string,
  prompt: string,
  policy: NativeAgentExecutionPolicy,
): string {
  if (agent === "opencode") return withOpenCodeReviewerShell(prompt, policy);
  return agent === "codex" ? withCodexReviewerShell(prompt, policy) : prompt;
}

/**
 * A new prompt for a session that runs with OpenCode's reviewer shell under
 * `policy`; the same prompt when the policy denies it. Callers apply it only to
 * OpenCode reviewers; every other provider's keeps its text.
 *
 * The rule is replaced where it is a line of its own, and the last such line:
 * a ticket may quote it, and its text comes before the working rules.
 */
export function withOpenCodeReviewerShell(
  prompt: string,
  policy: NativeAgentExecutionPolicy,
): string {
  if (openCodeReviewShellAction(policy) === "deny") return prompt;
  const lines = prompt.split("\n");
  withRule(lines, GIT_REFUSED_RULE, OPENCODE_GIT_REFUSED_RULE);
  return `${lines.join("\n")}\n\n${OPENCODE_REVIEWER_SHELL_SECTION}`;
}
