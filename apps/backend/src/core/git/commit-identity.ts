/**
 * Who a commit that Orkestrator makes in a user's repository is from. Git's own
 * settings decide: the environment, the repository, then the machine. Where they
 * name nobody, Git refuses the commit, or on some machines makes up an address
 * from the login and host name, so the commit is Orkestrator's own instead.
 * Nothing is ever written to a Git config.
 */

/** Reserved by RFC 6761, so the address can never belong to somebody's account. */
const ORKESTRATOR_COMMIT_IDENTITY = Object.freeze({
  name: "Orkestrator",
  email: "orkestrator@localhost",
});

const ALIAS = "orkestrator-commit-identity";
/**
 * Answers in words, so that a command that could not run at all throws instead
 * of reading as "no identity". Git takes `EMAIL` as a chosen address, which
 * `user.useConfigOnly` would ignore.
 */
const IDENTITY_SCRIPT = [
  'if test -n "$EMAIL"; then set --; else set -- -c user.useConfigOnly=true; fi',
  'if { git "$@" var GIT_AUTHOR_IDENT && git "$@" var GIT_COMMITTER_IDENT; } >/dev/null 2>&1; then echo given; else echo missing; fi',
].join("; ");

/**
 * Options for the `git` command that makes a commit: none when Git knows who
 * commits here, Orkestrator's identity otherwise. `git` runs in the workspace.
 */
export async function commitIdentityArgs(
  git: (args: string[]) => Promise<string>,
): Promise<string[]> {
  const answer = await git([
    "-c",
    `alias.${ALIAS}=!identity() { ${IDENTITY_SCRIPT}; }; identity`,
    ALIAS,
  ]);
  if (answer.trim() === "given") return [];
  const { name, email } = ORKESTRATOR_COMMIT_IDENTITY;
  return ["-c", `user.name=${name}`, "-c", `user.email=${email}`];
}
