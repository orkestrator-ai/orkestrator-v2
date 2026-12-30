/** Titles the Merge PR fixture gives the PR monitor; its spec looks for the same text. */
export const PULL_REQUEST_TITLES = {
  short: "fix(tests): cut timing flakes and name isolated browser specs",
  // As long as GitHub allows, ending in a word with nowhere to break.
  long: `${"Keep every merge window readable when a title runs on. ".repeat(3)}${"unbroken".repeat(12)}`.slice(
    0,
    256,
  ),
};
