/**
 * What a reviewer is told about Git and its shell.
 *
 * Every provider's packaged reviewer gets {@link GIT_REFUSED_RULE}. An OpenCode
 * reviewer's shell is checked command by command
 * (`opencode2/policy-rules.ts`), so one refusal says nothing about Git itself:
 * its prompt gets another rule and a short list of what runs. Here rather than
 * in `review/`, because the branch runner that dispatches every panel reviewer
 * applies it and `review/` imports the runner.
 */
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";

const READ_SEALED_DIFF =
  "read the diff from the file the package's `diffArtifact.path` names instead, which Orkestrator wrote from the same range and verified before dispatch. If the package has no `diffArtifact`, its limitations say why; review the `changedFiles` it lists and record that you could not read the diff as a limitation.";

/** The packaged reviewer's rule for a session without Git. */
export const GIT_REFUSED_RULE = `- When this session refuses Git commands (some read-only sessions do), do not retry them: ${READ_SEALED_DIFF}`;

const OPENCODE_GIT_REFUSED_RULE = `- A refused command does not mean that Git is refused. Run the plain reading command once by itself, such as \`git show <headRef>:<path>\`. Only when that is refused too, treat Git as refused in this session and do not retry it: ${READ_SEALED_DIFF}`;

/** One sentence each on what an OpenCode reviewer's shell runs and refuses. */
export const OPENCODE_REVIEWER_SHELL_RUNS =
  "These run: reading Git commands (`git show`, `git diff`, `git log`, `git grep`, `git blame` and the like), `cat`, `head`, `tail`, `grep`, `rg`, `ls`, `find`, `wc`, `stat`, `pwd`, `echo`, and `sed -n '10,20p;40,50p'` with line numbers in single quotes. Join them with `|`, `;`, `&&` or `||`.";
export const OPENCODE_REVIEWER_SHELL_REFUSES =
  "These do not: redirection (`>`, `<`, also `2>/dev/null`), variables and assignments, `$(...)`, loops, any other form of `sed`, and any other program. `<`, `>` and backticks are refused inside quotes too: in a search pattern write `.` in their place, such as `rg '=.' src` for `=>`.";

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
  const rule = lines.lastIndexOf(GIT_REFUSED_RULE);
  if (rule >= 0) lines[rule] = OPENCODE_GIT_REFUSED_RULE;
  return `${lines.join("\n")}\n\n${OPENCODE_REVIEWER_SHELL_SECTION}`;
}
