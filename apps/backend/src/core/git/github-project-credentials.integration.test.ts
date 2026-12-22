import { afterEach, beforeEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCommandRegistry } from "../commands/registry.js";
import type { CommandContext } from "../commands/context.js";
import { GitHubCliSelection } from "./github-cli-binary.js";
import { gitHubGitCredentials, hostGitHubCredentialOptions } from "./github-git-credentials.js";
import type { GitHubCloneRepositoryList } from "@orkestrator/protocol/github-clone";
import type { Project } from "../models.js";
import { runRemoteGit } from "./noninteractive-env.js";
import { runCommand } from "../shell.js";
import { workerGitHubEnvironment } from "../portable-worker.js";
import { StorageService } from "../storage/service.js";

let root: string;
let storage: StorageService;
let saved: NodeJS.ProcessEnv;
let gitHubCli: GitHubCliSelection;
let registry: ReturnType<typeof createCommandRegistry>;
const keys = [
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "ORKESTRATOR_PORTABLE_WORKER",
  "FAKE_HOST_LOGIN",
  "GIT_ASKPASS",
  "GIT_EXEC_PATH",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "FAKE_GIT_REMOTE",
  "FAKE_GH_LOG",
  "FAKE_EXPECTED_PASSWORD",
  "GIT_SSH_COMMAND",
];
const pat = "selected_pat";

/** Selects a PAT in Settings as this backend's storage reports it. */
function selectPat(githubToken: string | undefined): void {
  const load = StorageService.prototype.loadConfig.bind(storage);
  storage.loadConfig = async () => {
    const config = await load();
    return {
      ...config,
      global: { ...config.global, useHostGitHubCredentials: false, githubToken },
    };
  };
}

beforeEach(async () => {
  registry = createCommandRegistry();
  saved = { ...process.env };
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-github-transfer-"));
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_ASKPASS = "/usr/bin/false";
  delete process.env.FAKE_HOST_LOGIN;
  // Its sign-in advice differs, and the host running the suite may be one.
  delete process.env.ORKESTRATOR_PORTABLE_WORKER;
  storage = new StorageService(path.join(root, "data"));
  await storage.init();
  const remote = path.join(root, "remote.git");
  await runCommand("git", ["init", "--bare", "--initial-branch=main", remote]);
  const bin = path.join(root, "bin");
  await fs.mkdir(bin);
  // Replace only the HTTPS transport. Git still performs real pack transfers
  // and ref updates, with authentication resolved by its real credential pipeline.
  await fs.writeFile(
    path.join(bin, "git-remote-https"),
    `#!/bin/sh
set -eu
case "$2" in https://github.com/pat-owner/*.git) ;; *) exit 21 ;; esac
if test "$2" != https://github.com/pat-owner/public.git; then
  credential=$(printf 'url=%s\\n\\n' "$2" | git credential fill)
  expected=\${FAKE_EXPECTED_PASSWORD:-\${FAKE_HOST_LOGIN:-selected_pat}}
  printf '%s\\n' "$credential" | grep -qx "password=$expected" || exit 22
fi
while IFS= read -r request; do
  case "$request" in
    capabilities) printf 'connect\\n\\n' ;;
    'connect git-upload-pack') printf '\\n'; exec git-upload-pack "$FAKE_GIT_REMOTE" ;;
    'connect git-receive-pack') printf '\\n'; exec git-receive-pack "$FAKE_GIT_REMOTE" ;;
    *) exit 23 ;;
  esac
done
`,
    { mode: 0o755 },
  );
  const gh = path.join(bin, "managed gh's executable");
  await fs.writeFile(
    gh,
    `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
# Host login exists but cannot access repositories owned by the PAT account.
if test "$*" = 'auth token --hostname github.com'; then
  test -z "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}" || exit 26
  test "\${FAKE_HOST_LOGIN:-}" != missing || exit 27
  echo host_token; exit
fi
if test "$1 $2" = 'config get'; then echo ssh; exit; fi
if test -z "\${FAKE_HOST_LOGIN:-}"; then test "$GH_TOKEN" = selected_pat || exit 24; fi
case "$1 $2" in
  'repo create')
    for arg in "$@"; do case "$arg" in --source=*) source=\${arg#--source=} ;; esac; done
    git -C "$source" remote add origin "git@github.com:pat-owner/$(basename "$source").git" ;;
  'config get') echo ssh ;;
  'api --hostname')
    case "$*" in
      *graphql*) echo '{"data":{"repositoryOwner":{"repositories":{"nodes":[{"name":"private","nameWithOwner":"pat-owner/private","isPrivate":true,"url":"https://github.com/pat-owner/private","sshUrl":"git@github.com:pat-owner/private.git"}],"pageInfo":{"hasNextPage":false,"endCursor":null}}}}}' ;;
      *) echo pat-owner ;;
    esac ;;
  *) exit 25 ;;
esac
`,
    { mode: 0o755 },
  );
  process.env.GIT_EXEC_PATH = bin;
  process.env.FAKE_GIT_REMOTE = remote;
  process.env.FAKE_GH_LOG = path.join(root, "gh.log");
  process.env.GH_TOKEN = "inherited_host_token";
  process.env.GITHUB_TOKEN = "another_host_token";
  gitHubCli = new GitHubCliSelection();
  gitHubCli.pin(gh);
  selectPat(pat);
});

afterEach(async () => {
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  storage.close();
  await fs.rm(root, { recursive: true, force: true });
});

async function invoke(name: string, args: Record<string, unknown>) {
  const handler = registry.get(name);
  if (!handler) throw new Error(`Unknown command: ${name}`);
  return handler(args, { storage, runtime: { gitHubCli } } as unknown as CommandContext);
}

test("PAT creation pushes to its private repository and PAT discovery clones it, despite host SSH preferences", async () => {
  const scratch = path.join(root, "scratch");
  const created = (await invoke("create_project_from_scratch", { localPath: scratch })) as Project;
  expect(created.gitUrl).toBe("git@github.com:pat-owner/scratch.git");
  const head = await runCommand("git", ["-C", scratch, "rev-parse", "HEAD"]);
  expect(
    (await runCommand("git", ["--git-dir", process.env.FAKE_GIT_REMOTE!, "rev-parse", "main"]))
      .stdout,
  ).toBe(head.stdout);
  const accounts = await invoke("list_github_clone_accounts", {});
  expect(accounts).toContainEqual({ login: "pat-owner", kind: "user" });
  const page = (await invoke("list_github_clone_repositories", {
    owner: "pat-owner",
  })) as GitHubCloneRepositoryList;
  const cloneUrl = page.repositories[0]!.cloneUrl;
  expect(cloneUrl).toBe("git@github.com:pat-owner/private.git");
  const clone = path.join(root, "clone");
  await invoke("add_project", { gitUrl: cloneUrl, localPath: clone, cloneOnly: true });
  expect((await runCommand("git", ["-C", clone, "rev-parse", "HEAD"])).stdout).toBe(head.stdout);
  for (const folder of [scratch, clone]) {
    const config = await fs.readFile(path.join(folder, ".git", "config"), "utf8");
    expect(config).not.toContain(pat);
    expect(config).not.toContain("credential");
    expect(config).toContain("git@github.com:pat-owner/");
  }
  expect(await storage.loadProjects()).toHaveLength(2);
}, 30_000);

test.each([undefined, "", "   "])(
  "missing PAT %j prevents registry creation, discovery and private cloning before gh/transfer",
  async (githubToken) => {
    selectPat(githubToken);
    await expect(
      invoke("create_project_from_scratch", { localPath: path.join(root, "scratch") }),
    ).rejects.toThrow("personal access token is missing");
    await expect(invoke("list_github_clone_accounts", {})).rejects.toThrow(
      "personal access token is missing",
    );
    await expect(
      invoke("add_project", {
        gitUrl: "https://github.com/pat-owner/private.git",
        localPath: path.join(root, "clone"),
      }),
    ).rejects.toThrow("personal access token is missing");
    expect(await fs.readFile(process.env.FAKE_GH_LOG!, "utf8").catch(() => "")).toBe("");
    expect(await storage.loadProjects()).toHaveLength(0);
    expect(await fs.readdir(root)).not.toContain("scratch");
  },
);

test("the real credential helper overrides host helpers, rejects other hosts/protocols and never persists tokens", async () => {
  const credentials = await gitHubGitCredentials(
    storage,
    "ssh://git@github.com/pat-owner/private.git",
  );
  const args = ["-c", "credential.helper=!echo password=host_token", ...credentials.gitOptions];
  const fill = (url: string) =>
    runCommand("git", [...args, "credential", "fill"], {
      env: { ...credentials.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/usr/bin/false" },
      stdin: `url=${url}\n\n`,
    });
  expect((await fill("https://github.com/pat-owner/private.git")).stdout).toContain(
    `password=${pat}`,
  );
  for (const url of [
    "https://example.com/repo",
    "https://github.com.evil.test/repo",
    "http://github.com/repo",
    "https://github.com:8443/repo",
  ]) {
    await expect(fill(url)).rejects.toThrow();
  }
  expect(credentials.gitOptions.join(" ")).not.toContain(pat);
  await runCommand("git", [...args, "credential", "approve"], {
    env: credentials.env,
    stdin: `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${pat}\n\n`,
  });
  expect(await gitHubGitCredentials(storage, "https://example.com/repo.git")).toEqual({
    gitOptions: [],
  });
});

function selectHost(login: "host_token" | "missing") {
  storage.loadConfig = StorageService.prototype.loadConfig.bind(storage);
  process.env.FAKE_HOST_LOGIN = login;
}

test("host login pushes an SSH origin and copies a private HTTPS project without a Git helper", async () => {
  selectHost("host_token");
  const scratch = path.join(root, "scratch");
  await invoke("create_project_from_scratch", { localPath: scratch });
  const clone = path.join(root, "copy");
  const gitUrl = "https://github.com/pat-owner/private.git";
  const requestKey = crypto.randomUUID();
  await invoke("start_project_clone", { gitUrl, localPath: clone, requestKey });
  const deadline = Date.now() + 15_000;
  let job;
  do {
    await Bun.sleep(20);
    job = (await invoke("get_project_clone", { requestKey })) as { state: string };
  } while (job.state === "running" && Date.now() < deadline);
  expect(job).toMatchObject({ state: "completed" });
  expect((await runCommand("git", ["-C", clone, "rev-parse", "HEAD"])).stdout).toBe(
    (await runCommand("git", ["-C", scratch, "rev-parse", "HEAD"])).stdout,
  );
  const config = await fs.readFile(path.join(clone, ".git", "config"), "utf8");
  expect(config).toContain(gitUrl);
  expect(config).not.toContain("host_token");
  expect(config).not.toContain("credential");
  expect(
    (await fs.readFile(process.env.FAKE_GH_LOG!, "utf8")).match(
      /auth token --hostname github.com/g,
    ),
  ).toHaveLength(2);

  // A later fetch uses the checkout's own origin. No token in the Git
  // process, even if the checkout has other remotes and local hooks.
  await runRemoteGit(
    "fetch",
    ["origin"],
    { cwd: clone, github: { storage, gitHubCli } },
    async (command, args, options) => {
      expect(options?.env?.ORKESTRATOR_GITHUB_TOKEN).toBeUndefined();
      expect(args?.join(" ")).not.toContain("host_token");
      return runCommand(command, args, options);
    },
  );
  selectHost("missing");
  await expect(
    runRemoteGit("fetch", ["origin"], { cwd: clone, github: { storage, gitHubCli } }),
  ).rejects.toThrow("gh auth login");
}, 30_000);

test("a worker terminal clones an SSH remote over HTTPS, pushes and loses access on removal", async () => {
  selectHost("host_token");
  const bin = path.join(root, "bin");
  // Use the worker's helper and live configuration with only the remote
  // transport and credential lookup replaced. No host gh or network access.
  await fs.writeFile(
    path.join(bin, "gh"),
    `#!/bin/sh
set -eu
test "$*" = "auth git-credential get" || exit 0
grep -q gho_worker_fixture "$GH_CONFIG_DIR/hosts.yml" || exit 1
echo username=x-access-token
echo password=gho_worker_fixture
`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    ...workerGitHubEnvironment(storage.getDataDir()),
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "https",
    PATH: bin + path.delimiter + process.env.PATH,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    FAKE_EXPECTED_PASSWORD: "gho_worker_fixture",
  };
  await storage.setWorkerGitHub("gho_worker_fixture", false);
  const cwd = path.join(root, "worker");
  await runCommand("git", ["clone", "git@github.com:pat-owner/private.git", cwd], { env });
  await runCommand(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ],
    { env, cwd },
  );
  await runCommand("git", ["push", "origin", "HEAD:main"], { env, cwd });
  await runCommand("git", ["fetch", "origin"], { env, cwd });
  expect(await fs.readFile(path.join(cwd, ".git/config"), "utf8")).not.toContain(
    "gho_worker_fixture",
  );
  await storage.setWorkerGitHub(null, false);
  await expect(runCommand("git", ["fetch", "origin"], { env, cwd })).rejects.toThrow();
}, 30_000);

test("an untrusted worker keeps its own SSH remotes and helpers until a login is transferred", async () => {
  const global = path.join(root, "worker-global.gitconfig");
  await fs.writeFile(
    global,
    '[credential "https://github.com"]\n\thelper = store --file=/dev/null\n',
  );
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: global,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Worker",
  };
  Object.assign(env, workerGitHubEnvironment(storage.getDataDir(), env));
  const routing = async () => ({
    url: (
      await runCommand("git", ["ls-remote", "--get-url", "git@github.com:owner/private.git"], {
        env,
      })
    ).stdout.trim(),
    helpers: (
      await runCommand("git", ["config", "--get-all", "credential.https://github.com.helper"], {
        env,
      })
    ).stdout
      .trim()
      .split("\n"),
    name: (await runCommand("git", ["config", "user.name"], { env })).stdout.trim(),
  });
  const baseline = {
    url: "git@github.com:owner/private.git",
    helpers: ["store --file=/dev/null"],
    name: "Worker",
  };
  expect(await routing()).toEqual(baseline);
  await storage.setWorkerGitHub("gho_worker_fixture", false, { owner: "bk_command" });
  expect(await routing()).toEqual({
    url: "https://github.com/owner/private.git",
    helpers: ["store --file=/dev/null", "", "!gh auth git-credential"],
    name: "Worker",
  });
  await storage.setWorkerGitHub(null, false);
  expect(await routing()).toEqual(baseline);
});

test("a signed-out private clone explains how to supply credentials", async () => {
  selectHost("missing");
  await expect(
    invoke("add_project", {
      gitUrl: "https://github.com/pat-owner/private.git",
      localPath: path.join(root, "copy"),
    }),
  ).rejects.toThrow(/No usable GitHub credential.*gh auth login.*Settings/);
  expect(await storage.loadProjects()).toHaveLength(0);
  await invoke("add_project", {
    gitUrl: "https://github.com/pat-owner/public.git",
    localPath: path.join(root, "public"),
  });
  expect(await storage.loadProjects()).toHaveLength(1);
});

test("clone credentials are redacted even when the transport prints the token on failure", async () => {
  selectHost("host_token");
  const url = "https://github.com/pat-owner/private.git";
  const credentials = await gitHubGitCredentials(storage, url, gitHubCli);
  expect(credentials.gitOptions.join(" ")).not.toContain("host_token");
  await fs.writeFile(
    path.join(root, "bin", "git-remote-https"),
    '#!/bin/sh\necho "refused $ORKESTRATOR_GITHUB_TOKEN" >&2\nexit 1\n',
  );
  const error = await invoke("add_project", {
    gitUrl: url,
    localPath: path.join(root, "copy"),
  }).catch((failure: Error) => failure);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("refused");
  expect((error as Error).message).not.toContain("host_token");
});

/** A host Git login for github.com (keychain, credential manager, store), logging each request. */
async function hostGitHelper(scope: "github.com" | "all"): Promise<() => Promise<string[]>> {
  const log = path.join(root, "host-helper.log");
  const helper = path.join(root, "host-helper");
  await fs.writeFile(
    helper,
    `#!/bin/sh
input=$(cat)
field() { printf '%s\\n' "$input" | sed -n "s/^$1=//p"; }
printf '%s %s://%s %s\\n' "$1" "$(field protocol)" "$(field host)" "$(field password)" >> '${log}'
test "$1" = get || exit 0
printf '%s\\n' username=keychain-user password=keychain_login
`,
    { mode: 0o755 },
  );
  const config = path.join(root, "gitconfig");
  const section = scope === "all" ? "[credential]" : '[credential "https://github.com"]';
  await fs.writeFile(config, `${section}\n\thelper = ${helper}\n`);
  process.env.GIT_CONFIG_GLOBAL = config;
  return async () => (await fs.readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
}

async function seedRemote(): Promise<string> {
  const seed = path.join(root, "seed");
  await runCommand("git", ["init", "-q", "-b", "main", seed]);
  await runCommand(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "--no-gpg-sign",
      "-qm",
      "seed",
    ],
    { cwd: seed },
  );
  await runCommand("git", ["push", "-q", process.env.FAKE_GIT_REMOTE!, "HEAD:main"], {
    cwd: seed,
  });
  return (await runCommand("git", ["rev-parse", "HEAD"], { cwd: seed })).stdout.trim();
}

test("signed out, a working host Git login still clones and fetches; signed in, it never sees the gh token", async () => {
  const helperCalls = await hostGitHelper("github.com");
  const head = await seedRemote();
  selectHost("missing");
  process.env.FAKE_EXPECTED_PASSWORD = "keychain_login";
  const clone = path.join(root, "copy");
  await invoke("add_project", {
    gitUrl: "https://github.com/pat-owner/private.git",
    localPath: clone,
    cloneOnly: true,
  });
  expect((await runCommand("git", ["-C", clone, "rev-parse", "HEAD"])).stdout.trim()).toBe(head);
  await runRemoteGit("fetch", ["origin"], { cwd: clone, github: { storage, gitHubCli } });
  // The fake transport only fills; the clone and the fetch each asked the host login.
  expect(await helperCalls()).toEqual(["get https://github.com ", "get https://github.com "]);

  await fs.rm(path.join(root, "host-helper.log"));
  selectHost("host_token");
  delete process.env.FAKE_EXPECTED_PASSWORD;
  await runRemoteGit("fetch", ["origin"], { cwd: clone, github: { storage, gitHubCli } });
  // Not asked first...
  expect(await helperCalls()).toEqual([]);
  // ...and not handed the gh token to store when Git approves it.
  const host = await hostGitHubCredentialOptions({ storage, gitHubCli });
  await runCommand("git", [...host!.gitOptions, "credential", "approve"], {
    stdin: "protocol=https\nhost=github.com\nusername=x-access-token\npassword=host_token\n\n",
  });
  expect(await helperCalls()).toEqual([]);
}, 30_000);

test("host mode asks the selected gh only for github.com over HTTPS; other hosts keep their helpers", async () => {
  const helperCalls = await hostGitHelper("all");
  selectHost("host_token");
  const ghCalls = async () =>
    (await fs.readFile(process.env.FAKE_GH_LOG!, "utf8").catch(() => "")).match(
      /auth token --hostname github.com/g,
    )?.length ?? 0;
  const host = await hostGitHubCredentialOptions({ storage, gitHubCli });
  expect(host?.missingGitHubLogin).toBe(false);
  expect(await ghCalls()).toBe(1);
  const fill = async (url: string) =>
    (
      await runCommand("git", [...host!.gitOptions, "credential", "fill"], {
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        stdin: `url=${url}\n\n`,
      })
    ).stdout;
  for (const url of [
    "https://example.com/repo.git",
    "https://github.com.evil.test/repo.git",
    "http://github.com/pat-owner/private.git",
    "https://github.com:8443/pat-owner/private.git",
  ]) {
    expect(await fill(url)).toContain("password=keychain_login");
  }
  expect(await ghCalls()).toBe(1);
  expect(await fill("https://github.com/pat-owner/private.git")).toContain("password=host_token");
  expect(await ghCalls()).toBe(2);
  expect((await helperCalls()).map((call) => call.split(" ")[1])).toEqual([
    "https://example.com",
    "https://github.com.evil.test",
    "http://github.com",
    "https://github.com:8443",
  ]);

  selectHost("missing");
  expect(await hostGitHubCredentialOptions({ storage, gitHubCli })).toEqual({
    gitOptions: [],
    missingGitHubLogin: true,
  });
});

test("an SSH origin recorded at creation keeps SSH authentication for later fetches", async () => {
  selectHost("host_token");
  const scratch = path.join(root, "scratch");
  const created = (await invoke("create_project_from_scratch", { localPath: scratch })) as Project;
  expect(created.gitUrl).toBe("git@github.com:pat-owner/scratch.git");
  const sshLog = path.join(root, "ssh.log");
  const ssh = path.join(root, "bin", "ssh");
  await fs.writeFile(
    ssh,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${sshLog}'\necho 'git@github.com: Permission denied (publickey).' >&2\nexit 255\n`,
    { mode: 0o755 },
  );
  process.env.GIT_SSH_COMMAND = ssh;
  // The setup rewrite to HTTPS was for that transfer only: without an SSH
  // key, Git reports the SSH failure rather than a GitHub sign-in prompt.
  await expect(
    runRemoteGit("fetch", ["origin"], { cwd: scratch, github: { storage, gitHubCli } }),
  ).rejects.toThrow("Permission denied (publickey)");
  expect(await fs.readFile(sshLog, "utf8")).toContain("git@github.com");
}, 30_000);
