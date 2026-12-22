import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { nonInteractiveGitEnv, runRemoteGit } from "./noninteractive-env.js";
import { GitHubCliSelection } from "./github-cli-binary.js";
import type { GitHubTransferContext } from "./github-git-credentials.js";
import { CommandFailedError, runCommand } from "../shell.js";

import { createNonInteractiveGitFixture } from "./noninteractive-test-support.js";

let fixture: Awaited<ReturnType<typeof createNonInteractiveGitFixture>>;
let repo: string;
let baseEnv: NodeJS.ProcessEnv;

function isolatedEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...overrides };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
  }
  return env;
}

beforeAll(async () => {
  fixture = await createNonInteractiveGitFixture();
  repo = fixture.repo;
  baseEnv = fixture.env;
});

afterAll(async () => {
  await fixture.cleanup();
});

describe("nonInteractiveGitEnv", () => {
  test("disables Git and SSH prompts by default", async () => {
    const env = await nonInteractiveGitEnv(repo, isolatedEnv());
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_SSH_COMMAND).toBe("ssh -o BatchMode=yes");
  });

  test("keeps a GIT_SSH_COMMAND from the environment", async () => {
    const env = await nonInteractiveGitEnv(
      repo,
      isolatedEnv({ GIT_SSH_COMMAND: "ssh -i /keys/deploy" }),
    );
    expect(env.GIT_SSH_COMMAND).toBe("ssh -o BatchMode=yes -i /keys/deploy");
  });

  test("keeps the repository's core.sshCommand", async () => {
    await runCommand("git", ["config", "core.sshCommand", "/usr/bin/ssh -p 2222"], {
      cwd: repo,
      env: isolatedEnv(),
    });
    try {
      const env = await nonInteractiveGitEnv(repo, isolatedEnv());
      expect(env.GIT_SSH_COMMAND).toBe("/usr/bin/ssh -o BatchMode=yes -p 2222");
    } finally {
      await runCommand("git", ["config", "--unset", "core.sshCommand"], {
        cwd: repo,
        env: isolatedEnv(),
      });
    }
  });

  test("leaves non-OpenSSH wrappers and GIT_SSH programs alone", async () => {
    const wrapper = await nonInteractiveGitEnv(
      repo,
      isolatedEnv({ GIT_SSH_COMMAND: "/opt/bin/plink -batch" }),
    );
    expect(wrapper.GIT_SSH_COMMAND).toBe("/opt/bin/plink -batch");

    const program = await nonInteractiveGitEnv(repo, isolatedEnv({ GIT_SSH: "/opt/bin/my-ssh" }));
    expect(program.GIT_SSH_COMMAND).toBeUndefined();
    expect(program.GIT_SSH).toBe("/opt/bin/my-ssh");
  });

  test("an SSH fetch that would prompt fails fast with ssh's error", async () => {
    const env = isolatedEnv({ GIT_SSH_COMMAND: `${fixture.command} -o BatchMode=no` });
    const started = Date.now();
    const error = await runCommand(
      "git",
      ["fetch", "--prune", "git@example.invalid:owner/repo.git"],
      { cwd: repo, env: await nonInteractiveGitEnv(repo, env), timeoutMs: 10_000 },
    ).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(CommandFailedError);
    expect((error as CommandFailedError).timedOut).toBe(false);
    expect((error as Error).message).toContain("Permission denied (publickey)");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("SSH resolver edge cases", () => {
  test.each([
    "ssh",
    "/usr/bin/ssh",
    "/usr/bin/ssh.exe",
    "'/path with spaces/ssh'",
    '"/path with spaces/ssh.exe"',
  ])("recognizes executable %s", async (program) => {
    const env = await nonInteractiveGitEnv(
      repo,
      isolatedEnv({ GIT_SSH_COMMAND: `${program} -i /keys/deploy` }),
    );
    expect(env.GIT_SSH_COMMAND).toBe(`${program} -o BatchMode=yes -i /keys/deploy`);
  });

  test.each(["ssh", "/usr/bin/ssh", "/path with spaces/ssh"])(
    "enforces direct GIT_SSH=%s",
    async (program) => {
      const env = await nonInteractiveGitEnv(repo, isolatedEnv({ GIT_SSH: program }));
      expect(env.GIT_SSH_COMMAND).toBe(`'${program}' -o BatchMode=yes`);
      expect(env.GIT_SSH).toBe(program);
    },
  );

  test.each(["", "   "])("empty GIT_SSH_COMMAND falls through to config", async (value) => {
    await fixture.git(["config", "core.sshCommand", "ssh -i /keys/repo"]);
    try {
      expect(
        (await nonInteractiveGitEnv(repo, isolatedEnv({ GIT_SSH_COMMAND: value }))).GIT_SSH_COMMAND,
      ).toBe("ssh -o BatchMode=yes -i /keys/repo");
    } finally {
      await fixture.git(["config", "--unset", "core.sshCommand"]);
    }
  });

  test("undefined cwd reads global config and environment wins over config", async () => {
    await fixture.git(["config", "--global", "core.sshCommand", "ssh -p 2222"]);
    try {
      expect((await nonInteractiveGitEnv(undefined, isolatedEnv())).GIT_SSH_COMMAND).toBe(
        "ssh -o BatchMode=yes -p 2222",
      );
      expect(
        (
          await nonInteractiveGitEnv(
            repo,
            isolatedEnv({ GIT_SSH_COMMAND: "ssh -p 3333", GIT_SSH: "wrapper" }),
          )
        ).GIT_SSH_COMMAND,
      ).toBe("ssh -o BatchMode=yes -p 3333");
    } finally {
      await fixture.git(["config", "--global", "--unset", "core.sshCommand"]);
    }
  });

  test.each([false, true])("config failure falls back safely (timeout=%s)", async (timedOut) => {
    const failingRun: typeof runCommand = async (_command, _args, options) => {
      expect(options?.cwd).toBe(repo);
      expect(options?.timeoutMs).toBe(10_000);
      throw new CommandFailedError("config unavailable", { timedOut });
    };
    const env = await nonInteractiveGitEnv(repo, isolatedEnv(), failingRun);
    expect(env.GIT_SSH_COMMAND).toBe("ssh -o BatchMode=yes");
  });

  test.each(["environment", "config", "GIT_SSH", "GIT_SSH=ssh"])(
    "real OpenSSH confirms BatchMode precedence via %s",
    async (source) => {
      const command = "/usr/bin/ssh -o BatchMode=no -p 2222";
      if (source === "config") await fixture.git(["config", "core.sshCommand", command]);
      try {
        const env = await nonInteractiveGitEnv(
          repo,
          isolatedEnv(
            source === "environment"
              ? { GIT_SSH_COMMAND: command }
              : source.startsWith("GIT_SSH")
                ? { GIT_SSH: source === "GIT_SSH" ? "/usr/bin/ssh" : "ssh" }
                : {},
          ),
        );
        const { stdout } = await runCommand(
          "sh",
          ["-c", `${env.GIT_SSH_COMMAND} -G -F /dev/null example.invalid`],
          { env, timeoutMs: 5_000 },
        );
        expect(stdout).toContain("batchmode yes");
        if (!source.startsWith("GIT_SSH")) expect(stdout).toContain("port 2222");
      } finally {
        if (source === "config") await fixture.git(["config", "--unset", "core.sshCommand"]);
      }
    },
  );
});

describe("runRemoteGit credential failure mapping", () => {
  // Its advice differs, and the host running the suite may be one.
  const portableWorker = process.env.ORKESTRATOR_PORTABLE_WORKER;
  beforeEach(() => {
    delete process.env.ORKESTRATOR_PORTABLE_WORKER;
  });
  afterEach(() => {
    if (portableWorker !== undefined) process.env.ORKESTRATOR_PORTABLE_WORKER = portableWorker;
  });

  async function context(mode: "signed-in" | "signed-out" | "pat"): Promise<GitHubTransferContext> {
    const gitHubCli = new GitHubCliSelection();
    if (mode === "signed-in") {
      const gh = path.join(fixture.root, "signed-in-gh");
      await fs.writeFile(gh, "#!/bin/sh\necho host_token\n", { mode: 0o755 });
      gitHubCli.pin(gh);
    } else {
      gitHubCli.pin(path.join(fixture.root, "missing-gh"));
    }
    return {
      storage: {
        loadConfig: async () => ({ global: { useHostGitHubCredentials: mode !== "pat" } }) as never,
      },
      gitHubCli,
    };
  }

  async function failure(
    github: GitHubTransferContext | undefined,
    stderr: string,
    extra: { missingGitHubLogin?: boolean } = {},
  ) {
    const original = new CommandFailedError(`Command failed: git fetch\n${stderr}`, {
      stderr,
      exitCode: 128,
    });
    let args: string[] | undefined;
    const error = await runRemoteGit(
      "fetch",
      ["origin"],
      { cwd: repo, env: isolatedEnv(), github, ...extra },
      async (_command, runArgs) => {
        args = runArgs;
        throw original;
      },
    ).catch((caught: unknown) => caught);
    return { original, error, args: args ?? [] };
  }

  const github =
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled";

  test("a signed-out host GitHub failure suggests what an existing checkout can use", async () => {
    const { error, args } = await failure(await context("signed-out"), github);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("gh auth login");
    expect((error as Error).message).toContain("Git credential helper");
    expect((error as Error).message).not.toContain("personal access token");
    // Signed out, host helpers stay in charge: nothing is cleared.
    expect(args.join(" ")).not.toContain("credential.");
  });

  test("a signed-in host GitHub failure points at the gh login, never the PAT", async () => {
    const { error, args } = await failure(await context("signed-in"), github);
    expect((error as Error).message).toContain("gh auth status");
    expect((error as Error).message).not.toContain("personal access token");
    expect(args).toContain("credential.https://github.com.helper=");
    expect(args.join(" ")).not.toContain("host_token");
  });

  test.each([
    ["a non-auth failure", "fatal: couldn't find remote ref main"],
    [
      "another host's auth failure",
      "fatal: could not read Username for 'https://example.com': terminal prompts disabled",
    ],
    [
      "a look-alike host's auth failure",
      "fatal: could not read Username for 'https://github.com.evil.test': terminal prompts disabled",
    ],
    ["an SSH failure", "git@github.com: Permission denied (publickey)."],
  ])("%s keeps its original error in host mode", async (_name, stderr) => {
    for (const mode of ["signed-in", "signed-out"] as const) {
      const { original, error } = await failure(await context(mode), stderr);
      expect(error).toBe(original);
    }
  });

  test("PAT mode and transfers without a GitHub context keep Git's own error", async () => {
    for (const github_ of [await context("pat"), undefined]) {
      const { original, error, args } = await failure(github_, github);
      expect(error).toBe(original);
      expect(args.join(" ")).not.toContain("credential.");
    }
  });

  test("a clone without a login maps only authentication failures", async () => {
    const auth = await failure(undefined, github, { missingGitHubLogin: true });
    expect((auth.error as Error).message).toContain("personal access token");
    const other = await failure(undefined, "fatal: repository not found", {
      missingGitHubLogin: true,
    });
    expect(other.error).toBe(other.original);
  });

  test("portable workers direct HTTPS and SSH authentication failures to command node trust", async () => {
    const previous = process.env.ORKESTRATOR_PORTABLE_WORKER;
    process.env.ORKESTRATOR_PORTABLE_WORKER = "1";
    try {
      for (const stderr of [github, "git@github.com: Permission denied (publickey)."]) {
        const { error } = await failure(undefined, stderr, { missingGitHubLogin: true });
        expect((error as Error).message).toContain("Trust this host with GitHub access");
        expect((error as Error).message).not.toContain("gh auth login");
      }
    } finally {
      if (previous === undefined) delete process.env.ORKESTRATOR_PORTABLE_WORKER;
      else process.env.ORKESTRATOR_PORTABLE_WORKER = previous;
    }
  });

  test("portable workers direct an existing checkout's github.com failure to command node trust", async () => {
    const previous = process.env.ORKESTRATOR_PORTABLE_WORKER;
    process.env.ORKESTRATOR_PORTABLE_WORKER = "1";
    try {
      for (const mode of ["signed-in", "signed-out"] as const) {
        const { error } = await failure(await context(mode), github);
        expect((error as Error).message).toContain("Trust this host with GitHub access");
        expect((error as Error).message).not.toContain("gh auth");
      }
      // Another host's failure is not a GitHub trust problem.
      const other = await failure(
        await context("signed-in"),
        "fatal: could not read Username for 'https://example.com': terminal prompts disabled",
      );
      expect(other.error).toBe(other.original);
    } finally {
      if (previous === undefined) delete process.env.ORKESTRATOR_PORTABLE_WORKER;
      else process.env.ORKESTRATOR_PORTABLE_WORKER = previous;
    }
  });
});
