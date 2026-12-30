import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ORKESTRATOR_SECTION_NOTE,
  bindAgentsMdOccurrences,
  readOrkestratorSection,
} from "@orkestrator/protocol/agents-md-orkestrator";
import {
  AGENTS_MD_GENERATED_BY,
  AgentsMdPrError,
  agentsMdBranchName,
  agentsMdCommitRef,
  defaultAgentsMdPrDependencies,
  openAgentsMdPullRequest,
  readAgentsMdSectionFromBase,
  type AgentsMdPrDependencies,
} from "./agents-md-pr.js";
import { CoordinatorRequestFlights } from "./coordinator/request-flights.js";
import { CommandFailedError, runCommand } from "./shell.js";

// Real Git against a local bare "origin"; only `gh` is faked, so nothing
// reaches GitHub.

const TIMEOUT = 60_000;
/** One backend's in-flight runs; each settles before the next test. */
const runs = new CoordinatorRequestFlights();
const KEY = "0123456789abcdef01234567";
const AGENTS = [
  "# Agent Instructions",
  "",
  "Keep this exactly.\tTabs and trailing spaces  ",
  "",
  "## Orkestrator",
  "",
  "- Never touch ports 34121/34122.",
  "",
  "## Testing",
  "",
  "```bash",
  "# not a heading",
  "```",
  "",
].join("\n");

let root: string;
let origin: string;
let seed: string;
let checkout: string;
let prs: Array<{
  url: string;
  head: string;
  base: string;
  body: string;
  state?: "OPEN" | "CLOSED" | "MERGED";
}>;
let ghCalls: string[][];
let ghAuthOk: boolean;
let ghMissing: boolean;
let failCreateOnce: boolean;

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await runCommand("git", args, { cwd, timeoutMs: TIMEOUT })).stdout;
}

async function configure(cwd: string) {
  await git(cwd, "config", "user.name", "Test User");
  await git(cwd, "config", "user.email", "test@example.com");
  await git(cwd, "config", "commit.gpgsign", "false");
}

async function pushSeed(files: Record<string, string>, message = "seed") {
  for (const [name, content] of Object.entries(files))
    await writeFile(path.join(seed, name), content);
  await git(seed, "add", "-A");
  await git(seed, "commit", "-q", "-m", message);
  await git(seed, "push", "-q", "origin", "HEAD:main");
}

function deps(): AgentsMdPrDependencies {
  const real = defaultAgentsMdPrDependencies(undefined, undefined);
  return {
    ...real,
    worktreeRoot: path.join(root, "worktrees"),
    gh: async (args) => {
      ghCalls.push(args);
      if (args[0] === "auth") {
        if (ghMissing) throw new CommandFailedError("spawn gh ENOENT", { executableMissing: true });
        if (!ghAuthOk) throw new Error("You are not logged into any GitHub hosts.");
        return "";
      }
      const head = args[args.indexOf("--head") + 1]!;
      if (args[1] === "list")
        return JSON.stringify(
          prs
            .filter((pr) => pr.head === head)
            .map((pr) => ({ url: pr.url, state: pr.state ?? "OPEN" })),
        );
      if (args[1] === "create") {
        if (failCreateOnce) {
          failCreateOnce = false;
          throw new Error("connection reset");
        }
        const body = await readFile(args[args.indexOf("--body-file") + 1]!, "utf8");
        const url = `https://github.com/acme/widgets/pull/${prs.length + 7}`;
        prs.push({ url, head, base: args[args.indexOf("--base") + 1]!, body });
        return `Creating pull request\n${url}\n`;
      }
      throw new Error(`unexpected gh ${args.join(" ")}`);
    },
  };
}

async function remoteFile(branch: string, file = "AGENTS.md"): Promise<string> {
  await git(checkout, "fetch", "-q", "origin", `refs/heads/${branch}`);
  return git(checkout, "show", `FETCH_HEAD:${file}`);
}

async function checkoutSnapshot() {
  return {
    head: await git(checkout, "rev-parse", "HEAD"),
    branch: await git(checkout, "rev-parse", "--abbrev-ref", "HEAD"),
    status: await git(checkout, "status", "--porcelain=v1", "--untracked-files=all"),
    agents: await readFile(path.join(checkout, "AGENTS.md"), "utf8"),
    worktrees: await git(checkout, "worktree", "list", "--porcelain"),
    branches: await git(checkout, "branch", "--list"),
  };
}

const open = (changes: Parameters<typeof openAgentsMdPullRequest>[1]["changes"], key = KEY) =>
  openAgentsMdPullRequest(runs, {
    root: checkout,
    baseBranch: "main",
    key,
    changes,
    reason: "Agreed in the coordinator chat",
    deps: deps(),
  });

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "agents-md-pr-"));
  origin = path.join(root, "origin.git");
  seed = path.join(root, "seed");
  checkout = path.join(root, "checkout");
  prs = [];
  ghCalls = [];
  ghAuthOk = true;
  ghMissing = false;
  failCreateOnce = false;
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  await git(root, "init", "-q", "-b", "main", seed);
  await configure(seed);
  await git(seed, "remote", "add", "origin", origin);
  await pushSeed({ "AGENTS.md": AGENTS, "README.md": "readme\n" });
  await git(root, "clone", "-q", origin, checkout);
  await configure(checkout);
  // The user's own state: another branch and uncommitted work.
  await git(checkout, "checkout", "-q", "-b", "feature/mine");
  await writeFile(path.join(checkout, "AGENTS.md"), `${AGENTS}local edit\n`);
  await writeFile(path.join(checkout, "scratch.txt"), "untracked\n");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("openAgentsMdPullRequest", () => {
  test(
    "removing the second duplicate keeps the first and the intervening decision on the branch",
    async () => {
      const text = "Keep the quality standard.";
      const anchor = "- Never touch ports 34121/34122.\n";
      const first = `- ${text}\n${anchor}`;
      const previewed = AGENTS.replace(anchor, `${first}- ${text}\n`);
      await pushSeed({ "AGENTS.md": previewed }, "duplicate");
      const changes = bindAgentsMdOccurrences(readOrkestratorSection(previewed).text, [
        { action: "remove", text, occurrence: 2 },
      ]);
      const result = await open(changes);
      expect(await remoteFile(result.branch)).toBe(AGENTS.replace(anchor, first));
      expect(prs[0]!.body).toContain(`Remove occurrence 2: ${text}`);
      expect(result.outcomes[0]?.change).toEqual(changes[0]!);
    },
    TIMEOUT,
  );

  for (const [name, upstream] of [
    ["removed the first copy", "- Never touch ports 34121/34122.\n- RULE.\n- rule\n"],
    [
      "inserted a copy above",
      "- rule\n- Rule\n- Never touch ports 34121/34122.\n- RULE.\n- rule\n",
    ],
    ["reordered the copies", "- RULE.\n- Never touch ports 34121/34122.\n- Rule\n- rule\n"],
  ] as const)
    test(
      `an approved occurrence is a conflict when upstream ${name} after the preview`,
      async () => {
        const anchor = "- Never touch ports 34121/34122.\n";
        const previewed = AGENTS.replace(anchor, `- Rule\n${anchor}- RULE.\n- rule\n`);
        await pushSeed({ "AGENTS.md": previewed }, "duplicates");
        // The user reviewed occurrence 2 ("RULE.") against this section.
        const changes = bindAgentsMdOccurrences(readOrkestratorSection(previewed).text, [
          { action: "remove", text: "rule", occurrence: 2 },
        ]);
        await pushSeed({ "AGENTS.md": AGENTS.replace(anchor, upstream) }, "upstream edit");
        const error = await open(changes).catch((caught) => caught);
        expect((error as AgentsMdPrError).code).toBe("conflict");
        expect((error as Error).message).toContain("changed since occurrence 2 was reviewed");
        expect(await git(checkout, "ls-remote", "--heads", "origin", agentsMdBranchName(KEY))).toBe(
          "",
        );
        expect(prs).toHaveLength(0);
      },
      TIMEOUT,
    );

  test(
    "an occurrence that was never bound to a reviewed section is refused",
    async () => {
      const text = "Keep the quality standard.";
      const anchor = "- Never touch ports 34121/34122.\n";
      await pushSeed(
        { "AGENTS.md": AGENTS.replace(anchor, `- ${text}\n${anchor}- ${text}\n`) },
        "duplicate",
      );
      const error = await open([{ action: "remove", text, occurrence: 2 }]).catch(
        (caught) => caught,
      );
      expect((error as AgentsMdPrError).code).toBe("conflict");
      expect((error as Error).message).toContain("was not approved against a reviewed section");
      expect(prs).toHaveLength(0);
    },
    TIMEOUT,
  );

  test(
    "opens a PR with only the section change, from fresh origin/main, leaving the checkout alone",
    async () => {
      // Upstream moved after the checkout was cloned; the PR must build on it.
      await pushSeed({ "README.md": "readme v2\n" }, "upstream");
      const before = await checkoutSnapshot();
      const result = await open([
        { action: "add", text: "Commit flaky-test records in the same change." },
      ]);
      expect(result.status).toBe("opened");
      expect(result.url).toBe("https://github.com/acme/widgets/pull/7");
      expect(result.branch).toBe(agentsMdBranchName(KEY));
      expect(await checkoutSnapshot()).toEqual(before);

      const updated = await remoteFile(result.branch);
      expect(updated).toBe(
        AGENTS.replace(
          "- Never touch ports 34121/34122.\n",
          "- Never touch ports 34121/34122.\n- Commit flaky-test records in the same change.\n",
        ),
      );
      const changed = await git(checkout, "diff", "--name-only", "origin/main", "FETCH_HEAD");
      expect(changed.trim()).toBe("AGENTS.md");
      expect(await git(checkout, "show", "FETCH_HEAD:README.md")).toBe("readme v2\n");
      expect(prs).toHaveLength(1);
      expect(prs[0]!.base).toBe("main");
      expect(prs[0]!.body).toContain("Add: Commit flaky-test records in the same change.");
      expect(prs[0]!.body).toContain("**Reason:** Agreed in the coordinator chat");
      expect(prs[0]!.body.trimEnd().endsWith(AGENTS_MD_GENERATED_BY)).toBe(true);
      // The temporary worktree is gone.
      expect(await readdir(path.join(root, "worktrees"))).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "creates the section at the end when the base has none, and the file when missing",
    async () => {
      await pushSeed({ "AGENTS.md": "# Rules\n\nBe nice." }, "no section");
      const result = await open([{ action: "add", text: "Use bun." }]);
      expect(await remoteFile(result.branch)).toBe(
        `# Rules\n\nBe nice.\n\n## Orkestrator\n\n${ORKESTRATOR_SECTION_NOTE}\n\n- Use bun.\n`,
      );
      await git(seed, "rm", "-q", "AGENTS.md");
      await git(seed, "commit", "-q", "-m", "drop");
      await git(seed, "push", "-q", "origin", "HEAD:main");
      const second = await open([{ action: "add", text: "Use bun." }], "fedcba9876543210fedcba98");
      expect(await remoteFile(second.branch)).toBe(
        `## Orkestrator\n\n${ORKESTRATOR_SECTION_NOTE}\n\n- Use bun.\n`,
      );
    },
    TIMEOUT,
  );

  test(
    "a retry with the same key returns the existing PR without opening another",
    async () => {
      const first = await open([{ action: "add", text: "Use bun." }]);
      const second = await open([{ action: "add", text: "Use bun." }]);
      expect(second).toMatchObject({ status: "existing", url: first.url });
      expect(prs).toHaveLength(1);
      expect(ghCalls.filter((args) => args[1] === "create")).toHaveLength(1);
    },
    TIMEOUT,
  );

  test(
    "a restart after the push resumes from the pushed branch and opens one PR",
    async () => {
      failCreateOnce = true;
      const error = await open([{ action: "add", text: "Use bun." }]).catch((caught) => caught);
      expect(error).toBeInstanceOf(AgentsMdPrError);
      expect((error as AgentsMdPrError).code).toBe("pr-failed");
      const pushed = await git(checkout, "ls-remote", "--heads", "origin", agentsMdBranchName(KEY));
      expect(pushed).not.toBe("");
      const resumed = await open([{ action: "add", text: "Use bun." }]);
      expect(resumed.status).toBe("opened");
      expect(prs).toHaveLength(1);
      expect(await readdir(path.join(root, "worktrees"))).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a replacement whose original changed upstream is a conflict and pushes nothing",
    async () => {
      await pushSeed(
        { "AGENTS.md": AGENTS.replace("Never touch ports", "Avoid ports") },
        "upstream edit",
      );
      const error = await open([
        {
          action: "replace",
          replaces: "Never touch ports 34121/34122.",
          text: "Never bind ports 34121 or 34122.",
        },
      ]).catch((caught) => caught);
      expect((error as AgentsMdPrError).code).toBe("conflict");
      expect((error as Error).message).toContain("no longer in the section");
      expect(await git(checkout, "ls-remote", "--heads", "origin", agentsMdBranchName(KEY))).toBe(
        "",
      );
      expect(prs).toHaveLength(0);
    },
    TIMEOUT,
  );

  test(
    "nothing to change when upstream already has the entry",
    async () => {
      const result = await open([{ action: "add", text: "never touch ports 34121/34122" }]);
      expect(result.status).toBe("unchanged");
      expect(prs).toHaveLength(0);
    },
    TIMEOUT,
  );

  test(
    "missing gh sign-in fails clearly before anything is pushed",
    async () => {
      ghAuthOk = false;
      const error = await open([{ action: "add", text: "Use bun." }]).catch((caught) => caught);
      expect((error as AgentsMdPrError).code).toBe("gh-auth");
      expect((error as Error).message).toContain("gh auth login");
      ghMissing = true;
      const missing = await open([{ action: "add", text: "Use bun." }]).catch((caught) => caught);
      expect((missing as AgentsMdPrError).code).toBe("gh-missing");
      expect((missing as Error).message).toContain("not installed");
      expect(await git(checkout, "ls-remote", "--heads", "origin", agentsMdBranchName(KEY))).toBe(
        "",
      );
    },
    TIMEOUT,
  );

  test(
    "ignores the checkout's hooks and line-ending filters; bytes stay exact",
    async () => {
      const crlf = AGENTS.replaceAll("\n", "\r\n");
      await pushSeed({ "AGENTS.md": crlf }, "crlf");
      await git(checkout, "config", "core.autocrlf", "true");
      const hooks = path.join(checkout, ".git", "hooks");
      for (const hook of [
        "pre-commit",
        "commit-msg",
        "prepare-commit-msg",
        "post-commit",
        "pre-push",
        "post-checkout",
        "reference-transaction",
      ]) {
        await writeFile(path.join(hooks, hook), "#!/bin/sh\nexit 1\n");
        await chmod(path.join(hooks, hook), 0o755);
      }
      const result = await open([{ action: "add", text: "Use bun." }]);
      expect(result.status).toBe("opened");
      await git(
        checkout,
        "-c",
        "core.hooksPath=/dev/null",
        "fetch",
        "-q",
        "origin",
        `refs/heads/${result.branch}`,
      );
      const bytes = (
        await runCommand("git", ["cat-file", "blob", "FETCH_HEAD:AGENTS.md"], { cwd: checkout })
      ).stdout;
      expect(bytes).toBe(
        crlf.replace(
          "- Never touch ports 34121/34122.\r\n",
          "- Never touch ports 34121/34122.\r\n- Use bun.\r\n",
        ),
      );
    },
    TIMEOUT,
  );
});

describe("readAgentsMdSectionFromBase", () => {
  test(
    "reads the section from fresh origin/main, not the checkout",
    async () => {
      await pushSeed({ "AGENTS.md": `${AGENTS.replace("## Testing", "## Testing2")}` }, "x");
      const read = await readAgentsMdSectionFromBase({
        root: checkout,
        baseBranch: "main",
        deps: deps(),
      });
      expect(read.fetched).toBe(true);
      expect(read.fileExists).toBe(true);
      expect(read.section.entries).toEqual(["Never touch ports 34121/34122."]);
      expect(read.baseCommit).toBe((await git(seed, "rev-parse", "HEAD")).trim());
    },
    TIMEOUT,
  );
});

async function seedRequestBranch(content: string) {
  await git(seed, "checkout", "-q", "-b", "foreign");
  await writeFile(path.join(seed, "AGENTS.md"), content);
  await git(seed, "add", "AGENTS.md");
  await git(seed, "commit", "-q", "-m", "foreign branch");
  await git(seed, "push", "-q", "origin", `HEAD:refs/heads/${agentsMdBranchName(KEY)}`);
  await git(seed, "checkout", "-q", "main");
}

describe("PR recovery integrity", () => {
  for (const content of [
    AGENTS.replace("Keep this exactly.", "Unapproved outside edit."),
    AGENTS.replace("- Never touch", "- Use something else.\n- Never touch"),
  ]) {
    test(
      "rejects an AGENTS.md-only branch with unapproved content",
      async () => {
        await seedRequestBranch(content);
        await expect(open([{ action: "add", text: "Use bun." }])).rejects.toMatchObject({
          code: "conflict",
        });
        expect(prs).toHaveLength(0);
        expect(ghCalls.some((args) => args[1] === "create")).toBe(false);
      },
      TIMEOUT,
    );
  }
  test(
    "rechecks replacement conflicts after push and before PR recovery",
    async () => {
      const changes = [
        {
          action: "replace" as const,
          replaces: "Never touch ports 34121/34122.",
          text: "Use bun.",
        },
      ];
      failCreateOnce = true;
      await expect(open(changes)).rejects.toMatchObject({ code: "pr-failed" });
      await pushSeed(
        { "AGENTS.md": AGENTS.replace("Never touch ports 34121/34122.", "Upstream replacement.") },
        "upstream",
      );
      await expect(open(changes)).rejects.toMatchObject({ code: "conflict" });
      expect(prs).toHaveLength(0);
      expect(ghCalls.filter((args) => args[1] === "create")).toHaveLength(1);
    },
    TIMEOUT,
  );
  test(
    "a foreign branch appearing during a failed push is rejected",
    async () => {
      const dependencies = deps();
      const remoteGit = dependencies.remoteGit;
      dependencies.remoteGit = async (command, args, options) => {
        if (command === "push") {
          await seedRequestBranch(AGENTS.replace("Keep this exactly.", "Unapproved outside edit."));
          throw new Error("push rejected");
        }
        return remoteGit(command, args, options);
      };
      await expect(
        openAgentsMdPullRequest(runs, {
          root: checkout,
          baseBranch: "main",
          key: KEY,
          changes: [{ action: "add", text: "Use bun." }],
          reason: "approved",
          deps: dependencies,
        }),
      ).rejects.toMatchObject({ code: "push-failed" });
      expect(prs).toHaveLength(0);
    },
    TIMEOUT,
  );
  test(
    "a lost push reply accepts the exact commit already on origin",
    async () => {
      const dependencies = deps();
      const remoteGit = dependencies.remoteGit;
      dependencies.remoteGit = async (command, args, options) => {
        const result = await remoteGit(command, args, options);
        if (command === "push") throw new Error("reply lost");
        return result;
      };
      expect(
        (
          await openAgentsMdPullRequest(runs, {
            root: checkout,
            baseBranch: "main",
            key: KEY,
            changes: [{ action: "add", text: "Use bun." }],
            reason: "approved",
            deps: dependencies,
          })
        ).status,
      ).toBe("opened");
      expect(prs).toHaveLength(1);
    },
    TIMEOUT,
  );
  for (const state of ["CLOSED", "MERGED"] as const) {
    test(
      `reports ${state} PRs clearly instead of successful open recovery`,
      async () => {
        await open([{ action: "add", text: "Use bun." }]);
        prs[0]!.state = state;
        const error = await open([{ action: "add", text: "Use bun." }]).catch((error) => error);
        expect(error).toBeInstanceOf(AgentsMdPrError);
        expect(error.code).toBe("pr-failed");
        expect(error.message).toContain(state);
        expect(error.message).toContain(prs[0]!.url);
        expect(ghCalls.filter((args) => args[1] === "create")).toHaveLength(1);
      },
      TIMEOUT,
    );
  }
  test(
    "a caller that asked to merge gets the merged pull request and the commit that was pushed",
    async () => {
      const input = {
        root: checkout,
        baseBranch: "main",
        key: KEY,
        changes: [{ action: "add" as const, text: "Use bun." }],
        reason: "approved",
        merge: true,
        deps: deps(),
      };
      const opened = await openAgentsMdPullRequest(runs, input);
      expect(opened.headSha).toBe(
        (await git(checkout, "ls-remote", "origin", `refs/heads/${opened.branch}`)).split("\t")[0]!,
      );
      expect(prs[0]!.body).toContain("The user approved merging it too");
      expect(prs[0]!.body).not.toContain("Nothing is merged automatically");
      prs[0]!.state = "MERGED";
      // Not a failure; the merge step says whether that commit is what merged.
      expect(await openAgentsMdPullRequest(runs, input)).toMatchObject({
        status: "existing",
        headSha: opened.headSha,
        url: prs[0]!.url,
      });
      expect(prs).toHaveLength(1);
    },
    TIMEOUT,
  );
  test(
    "another commit with the approved text does not take the place of the pushed one",
    async () => {
      failCreateOnce = true;
      const changes = [{ action: "add" as const, text: "Use bun." }];
      await expect(open(changes)).rejects.toMatchObject({ code: "pr-failed" });
      const branch = agentsMdBranchName(KEY);
      await git(seed, "fetch", "-q", "origin", branch);
      await git(seed, "checkout", "-q", "--detach", "FETCH_HEAD");
      await git(seed, "commit", "-q", "--amend", "-m", "same text, another commit");
      await git(seed, "push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`);
      await git(seed, "checkout", "-q", "main");
      const error = await open(changes).catch((caught) => caught);
      expect((error as AgentsMdPrError).code).toBe("conflict");
      expect((error as Error).message).toContain("another commit");
      expect(prs).toHaveLength(0);
      // A branch from before commits were recorded still opens, vouched for by nobody.
      await git(checkout, "update-ref", "-d", agentsMdCommitRef(KEY));
      const opened = await open(changes);
      expect(opened.status).toBe("opened");
      expect(opened.headSha).toBeUndefined();
    },
    TIMEOUT,
  );
  test(
    "a push whose pull request was lost is finished although the base moved on",
    async () => {
      failCreateOnce = true;
      const changes = [{ action: "add" as const, text: "Use bun." }];
      await expect(open(changes)).rejects.toMatchObject({ code: "pr-failed" });
      await pushSeed({ "README.md": "news\n" }, "base moves on");
      const result = await open(changes);
      expect(result.status).toBe("opened");
      expect(result.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(prs).toHaveLength(1);
      expect(prs[0]!.body).toContain("Nothing is merged automatically");
    },
    TIMEOUT,
  );
  test(
    "private temp files ignore predictable hooks and body symlinks",
    async () => {
      const parent = path.join(root, "worktrees");
      const hooks = path.join(parent, "no-hooks");
      await mkdir(hooks, { recursive: true });
      const marker = path.join(root, "hook-ran");
      const victim = path.join(root, "victim");
      await writeFile(victim, "untouched");
      await symlink(victim, path.join(parent, `${KEY}.body.md`));
      await writeFile(path.join(hooks, "post-commit"), `#!/bin/sh\necho ran > '${marker}'\n`);
      await chmod(path.join(hooks, "post-commit"), 0o755);
      const dependencies = deps();
      const realGit = dependencies.git;
      dependencies.git = async (args, options) => {
        expect(args.slice(0, 2)).toEqual(["-c", "core.hooksPath=/dev/null"]);
        if (options.cwd !== checkout) {
          const privateRoot = path.dirname(options.cwd);
          expect((await stat(privateRoot)).mode & 0o777).toBe(0o700);
        }
        return realGit(args, options);
      };
      await openAgentsMdPullRequest(runs, {
        root: checkout,
        baseBranch: "main",
        key: KEY,
        changes: [{ action: "add", text: "Use bun." }],
        reason: "approved",
        deps: dependencies,
      });
      expect(await readFile(victim, "utf8")).toBe("untouched");
      expect(await stat(marker).catch(() => null)).toBeNull();
      expect((await readdir(parent)).sort()).toEqual([`${KEY}.body.md`, "no-hooks"]);
    },
    TIMEOUT,
  );
});
