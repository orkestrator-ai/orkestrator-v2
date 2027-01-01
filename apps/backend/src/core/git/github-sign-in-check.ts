import { createHash } from "node:crypto";

import { CommandFailedError, runCommand } from "../shell.js";
import { gitHubCli, type GitHubCliSelection } from "./github-cli-binary.js";
import { hostGitHubCliEnv } from "./github-credentials.js";

/** `accepted` and `rejected` are github.com's own answer to the credential. */
export type GitHubSignInVerdict = {
  state: "accepted" | "rejected" | "unverified";
  checkedAt: string | null;
};

const CHECK_TIMEOUT_MS = 5_000;
const ACCEPTED_MS = 10 * 60_000;
/** A login fixed in a terminal tells nobody, so a refusal is asked again soon. */
const REFUSED_MS = 30_000;

const UNVERIFIED: GitHubSignInVerdict = { state: "unverified", checkedAt: null };

/**
 * Asks github.com whether it still takes a credential. `gh auth token` prints
 * a stored token however old it is, so its output alone never says so.
 *
 * It reads the rate limit, which needs no scope and costs no allowance. Only a
 * 401 is a refusal: no network, a missing `gh` or any other failure leaves the
 * credential unverified. Held on `BackendRuntime.gitHubSignIn`; the last
 * answer is kept for one credential, named by a digest.
 */
export class GitHubSignInCheck {
  private last?: { key: string; verdict: GitHubSignInVerdict; until: number };
  private flight?: { key: string; verdict: Promise<GitHubSignInVerdict> };

  constructor(
    private readonly run: typeof runCommand = runCommand,
    private readonly now: () => number = Date.now,
  ) {}

  check(token: string, selection: GitHubCliSelection | undefined): Promise<GitHubSignInVerdict> {
    const key = createHash("sha256").update(token).digest("hex");
    if (this.last?.key === key && this.last.until > this.now())
      return Promise.resolve(this.last.verdict);
    if (this.flight?.key === key) return this.flight.verdict;
    const verdict = this.ask(token, selection).then((answer) => {
      if (this.flight?.verdict === verdict) this.flight = undefined;
      const hold = answer.state === "accepted" ? ACCEPTED_MS : REFUSED_MS;
      this.last = { key, verdict: answer, until: this.now() + hold };
      return answer;
    });
    this.flight = { key, verdict };
    return verdict;
  }

  private async ask(
    token: string,
    selection: GitHubCliSelection | undefined,
  ): Promise<GitHubSignInVerdict> {
    const answered = (state: "accepted" | "rejected"): GitHubSignInVerdict => ({
      state,
      checkedAt: new Date(this.now()).toISOString(),
    });
    try {
      await this.run(
        gitHubCli(selection),
        ["api", "--hostname", "github.com", "rate_limit", "--silent"],
        { timeoutMs: CHECK_TIMEOUT_MS, env: { ...hostGitHubCliEnv(), GH_TOKEN: token } },
      );
      return answered("accepted");
    } catch (error) {
      const refused =
        error instanceof CommandFailedError && !error.timedOut && /\bHTTP 401\b/.test(error.stderr);
      return refused ? answered("rejected") : UNVERIFIED;
    }
  }
}
