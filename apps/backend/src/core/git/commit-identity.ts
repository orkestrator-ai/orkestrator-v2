/**
 * Who a commit that Orkestrator makes in a user's repository is from. Git's own
 * settings decide: the environment, the repository, then the machine. Where they
 * name nobody, Git refuses the commit, or on some machines makes up a name or an
 * address from the login and host name, so the commit is Orkestrator's own
 * instead. Nothing is ever written to a Git config.
 */

/** The address is reserved by RFC 6761, so it can never belong to somebody's account. */
const ORKESTRATOR_COMMIT_IDENTITY = Object.freeze({
  name: "Orkestrator",
  email: "orkestrator@localhost",
});

const ROLES = ["author", "committer"] as const;
type Role = (typeof ROLES)[number];

const PROBE = "orkestrator-commit-identity";
const COMMIT = "orkestrator-commit";

/**
 * Says whether Git has both a name and an email for a role, from the places Git
 * reads them: the role's variables, its own settings, `user.*`, and `EMAIL` for
 * the address. `git var` alone would also take a name or address Git made up,
 * but it does know what else Git refuses. A variable that is set but empty hides
 * the settings, as it does for Git.
 */
function probe(role: Role): string {
  const variable = `GIT_${role.toUpperCase()}`;
  return [
    `if test -n "\${${variable}_NAME-$(git config --get ${role}.name)$(git config --get user.name)}"`,
    `test -n "\${${variable}_EMAIL-$(git config --get ${role}.email)$(git config --get user.email)$EMAIL}"`,
    `git var ${variable}_IDENT >/dev/null 2>&1; then echo ${role} given; else echo ${role} missing; fi`,
  ].join(" && ");
}

/**
 * What goes between `git` and the command that makes a commit: nothing when Git
 * knows who commits here. Otherwise an alias that runs the command with
 * Orkestrator's name and email for each role (author, committer) that lacks
 * either. The variables replace both, because Git reads them before any setting:
 * half an identity from the environment would otherwise end up beside
 * Orkestrator's. `git` runs in the workspace.
 */
export async function commitIdentityArgs(
  git: (args: string[]) => Promise<string>,
): Promise<string[]> {
  // Answers in words, so that a command that could not run at all throws
  // instead of reading as "no identity".
  const answer = await git([
    "-c",
    `alias.${PROBE}=!identity() { ${ROLES.map(probe).join("; ")}; }; identity`,
    PROBE,
  ]);
  const missing = ROLES.filter((role) => !answer.split("\n").includes(`${role} given`));
  if (missing.length === 0) return [];
  const { name, email } = ORKESTRATOR_COMMIT_IDENTITY;
  const variables = missing.flatMap((role) => {
    const variable = `GIT_${role.toUpperCase()}`;
    return [`${variable}_NAME='${name}'`, `${variable}_EMAIL='${email}'`];
  });
  return [
    "-c",
    `alias.${COMMIT}=!commit() { export ${variables.join(" ")}; git "$@"; }; commit`,
    COMMIT,
  ];
}
