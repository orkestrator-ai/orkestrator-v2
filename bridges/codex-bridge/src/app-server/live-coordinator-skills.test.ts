/**
 * A coordinator's skills against the **real** pinned `codex app-server`.
 *
 * A coordinator runs with a private `CODEX_HOME` and its checkout untrusted,
 * so before this it saw neither the user's own skills nor the project's. These
 * tests run the coordinator's real process configuration
 * (`codexAppServerConfigOverrides`) and read what the model would be offered
 * from a loopback Responses endpoint, so no model is called and no credits
 * are spent. They also run commands under the coordinator's permission
 * profile (`command/exec`) to show that a listed user skill can be opened and
 * that nothing else became readable or writable. On macOS they also run Git as
 * the model would, with each set of developer tools the Mac has
 * (`coordinator-git.ts`). Gated like the other live contract tests:
 *
 *   RUN_LIVE_CODEX_APP_SERVER=1 \
 *     bun test bridges/codex-bridge/src/app-server/live-coordinator-skills.test.ts
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { appendFile, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { COORDINATOR_CODEX_USER_SKILLS_DIR_ENV } from "@orkestrator/protocol/coordinator";
import {
  BRIDGE_ATTACHMENT_ROOT_ENV,
  codexAppServerConfigOverrides,
  codexCoordinatorPolicy,
  codexCoordinatorSkillExtraRoots,
} from "../codex-config.js";
import { findCoordinatorGit } from "../coordinator-git.js";
import { AppServerEngine } from "../engine/app-server-engine.js";
import type { EngineTurnConfig } from "../engine/types.js";
import { resolveCodexBinary } from "./live-binary.js";

// See `live-contract.test.ts`: the test preload replaces `Response`, and
// `Bun.serve` only accepts its own.
const NATIVE_WEB_PLATFORM_KEY = Symbol.for("orkestrator.tests.native-web-platform");
const NativeResponse =
  (globalThis as typeof globalThis & { [key: symbol]: { Response?: typeof Response } | undefined })[
    NATIVE_WEB_PLATFORM_KEY
  ]?.Response ?? Response;

const LIVE = process.env.RUN_LIVE_CODEX_APP_SERVER === "1";
const describeLive = LIVE ? describe : describe.skip;
const CLIENT_INFO = { name: "orkestrator", title: "Orkestrator", version: "2.4.9" };
const PROFILE = "coordinator-skills-live";
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** The developer tools this Mac has; the second is what a Mac without Xcode uses. */
const DEVELOPER_TOOLS = [
  "/Applications/Xcode.app/Contents/Developer",
  "/Library/Developer/CommandLineTools",
].map((tools) => ({
  tools,
  here: process.platform === "darwin" && existsSync(join(tools, "usr", "bin", "git")),
}));

const CANARY = {
  user: "USER-CODEX-SKILL-CANARY",
  repo: "PROJECT-AGENTS-SKILL-CANARY",
  claude: "PROJECT-CLAUDE-SKILL-CANARY",
} as const;

interface Fixture {
  root: string;
  /** The canonical executable, as the backend launches a coordinator's. */
  codexPath: string;
  codexHome: string;
  workspace: string;
  userSkills: string;
  /** The conversation's attachment directory, which the backend always makes. */
  attachments: string;
  env: NodeJS.ProcessEnv;
  frames: Record<string, unknown>[];
  /** Commands the loopback model asks for, one per request; without any it hangs up. */
  commands: string[];
  /** What Codex told the model about each of them. */
  outputs: string[];
  baseUrl: string;
  stop: () => Promise<void>;
}

async function skill(dir: string, name: string, description: string): Promise<void> {
  await mkdir(join(dir, name), { recursive: true });
  await writeFile(
    join(dir, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\nFollow the steps.\n`,
  );
}

async function fixture(): Promise<Fixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ork-coordinator-skills-")));
  // `coordinatorCodexRuntime` in the backend: the canonical executable, its
  // directory the readable runtime root. On Linux Codex re-executes itself
  // inside bubblewrap for every command, so it must be readable there.
  const codexPath = await realpath(await resolveCodexBinary());
  const codexHome = join(root, "coordinator-codex-home");
  const workspace = join(root, "checkout");
  const userSkills = join(root, "account-codex-home", "skills");
  const attachments = join(root, "attachments");
  await mkdir(codexHome, { recursive: true });
  await mkdir(attachments);
  await mkdir(join(workspace, ".git"), { recursive: true });
  await writeFile(join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(
    join(codexHome, "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "sk-orkestrator-loopback-probe" }),
    { mode: 0o600 },
  );
  await skill(userSkills, "user-canary", CANARY.user);
  await skill(join(workspace, ".agents", "skills"), "repo-canary", CANARY.repo);
  await skill(join(workspace, ".claude", "skills"), "claude-canary", CANARY.claude);
  // Outside every grant: the control that the profile applies at all.
  await writeFile(join(root, "private.txt"), "PRIVATE\n");

  const frames: Record<string, unknown>[] = [];
  const commands: string[] = [];
  const outputs: string[] = [];
  let asked = 0;
  const responses = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bun) {
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket" && bun.upgrade(request)) {
        return undefined;
      }
      return new NativeResponse("not served", { status: 400 });
    },
    websocket: {
      message(socket, message) {
        if (commands.length > 0) {
          const frame = JSON.parse(String(message)) as {
            type?: string;
            generate?: boolean;
            input?: { type?: string; call_id?: string; output?: unknown }[];
          };
          if (frame.type !== "response.create") return;
          const id = `resp_${crypto.randomUUID()}`;
          const send = (event: unknown) => socket.send(JSON.stringify(event));
          send({ type: "response.created", response: { id } });
          if (frame.generate !== false) {
            const answer = (frame.input ?? []).find(
              (item) =>
                item.type === "custom_tool_call_output" && item.call_id === `call_${asked - 1}`,
            );
            if (answer) outputs.push(JSON.stringify(answer.output));
            const cmd = commands[asked];
            const call = JSON.stringify({ cmd, yield_time_ms: 30_000 });
            send({
              type: "response.output_item.done",
              output_index: 0,
              item:
                cmd === undefined
                  ? {
                      type: "message",
                      id: "msg_done",
                      role: "assistant",
                      content: [{ type: "output_text", text: "done", annotations: [] }],
                      status: "completed",
                    }
                  : {
                      type: "custom_tool_call",
                      id: `ctc_${asked}`,
                      call_id: `call_${asked}`,
                      name: "exec",
                      input: `text(JSON.stringify(await tools.exec_command(${call})));`,
                      status: "completed",
                    },
            });
            asked += 1;
          }
          send({
            type: "response.completed",
            response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
          });
          return;
        }
        try {
          const frame = JSON.parse(String(message)) as Record<string, unknown>;
          if (frame.type === "response.create" && frame.generate !== false) frames.push(frame);
        } catch {
          // Only the request frame matters.
        }
        socket.close(1011, "recorded");
      },
    },
  });
  return {
    root,
    codexPath,
    codexHome,
    workspace,
    userSkills,
    attachments,
    env: {
      // The engine's child inherits this TMPDIR, and the profile's
      // temporary-directory denials depend on it, as in the bridge.
      TMPDIR: process.env.TMPDIR,
      ORKESTRATOR_BRIDGE_EXECUTION_POLICY: "coordinator-read-only",
      CODEX_BRIDGE_PERMISSION_PROFILE: PROFILE,
      CODEX_BRIDGE_READABLE_RUNTIME_ROOT: dirname(codexPath),
      CWD: workspace,
      [BRIDGE_ATTACHMENT_ROOT_ENV]: attachments,
      [COORDINATOR_CODEX_USER_SKILLS_DIR_ENV]: userSkills,
    },
    frames,
    commands,
    outputs,
    baseUrl: `http://127.0.0.1:${responses.port}/v1`,
    stop: async () => {
      await responses.stop(true);
      await rm(root, { recursive: true, force: true });
    },
  };
}

function engineFor(setup: Fixture, codexPath: string): AppServerEngine {
  return new AppServerEngine({
    codexPath,
    cwd: setup.workspace,
    codexHome: setup.codexHome,
    clientInfo: CLIENT_INFO,
    configOverrides: {
      ...codexAppServerConfigOverrides(setup.env, process.platform, findCoordinatorGit(setup.env)),
      openai_base_url: JSON.stringify(setup.baseUrl),
    },
    skillExtraRoots: codexCoordinatorSkillExtraRoots(setup.env, setup.workspace),
    supervisorOverrides: { pidFileEnabled: false },
  });
}

function coordinatorConfig(setup: Fixture): EngineTurnConfig {
  // What `toEngineConfig` builds for a coordinator process.
  return {
    mode: "build",
    cwd: setup.workspace,
    approvalPolicy: "never",
    sandbox: "read-only",
    networkAccessEnabled: false,
    permissionProfile: PROFILE,
    policy: codexCoordinatorPolicy({}),
  };
}

/** Turns a folder into a repository with one commit. */
async function commitFixture(workspace: string): Promise<void> {
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-C", workspace, ...args], {
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.com",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.com",
      },
    });
    expect(run.exitCode).toBe(0);
  };
  await rm(join(workspace, ".git"), { recursive: true, force: true });
  git("init", "--quiet");
  await writeFile(join(workspace, "notes.txt"), "GIT-GREP-CANARY\n");
  git("add", "notes.txt");
  git("commit", "--quiet", "-m", "COMMIT-CANARY");
}

/** The Git a coordinator's shell has to find with these developer tools. */
async function expectedGit(tools: string, attachments: string): Promise<string> {
  const git = await realpath(join(tools, "usr", "bin", "git"));
  return git.startsWith("/Applications/") ? git : join(attachments, ".orkestrator-git", "git");
}

/**
 * Prints which Git the shell finds. `git --exec-path` alone would not do: the
 * stand-in `/usr/bin/git` starts the same Git and gives the same answer.
 */
const whichGit = (label: string) => `echo "${label}=$(command -v git)=$(git --exec-path)="`;

/** Runs `setup.commands` as the model's own shell commands, in one turn. */
async function runModelCommands(engine: AppServerEngine, setup: Fixture): Promise<string[]> {
  const config = coordinatorConfig(setup);
  const thread = await engine.startThread({ config });
  await engine.startTurn({ handle: thread.handle, input: [{ type: "text", text: "RUN" }], config });
  const deadline = Date.now() + 150_000;
  while (setup.outputs.length < setup.commands.length && Date.now() < deadline) {
    await Bun.sleep(100);
  }
  return setup.outputs;
}

async function exec(
  engine: AppServerEngine,
  command: string[],
  cwd: string,
): Promise<{ exitCode: number; stdout: string }> {
  const supervisor = (
    engine as unknown as {
      supervisor: { request: (method: string, params: unknown) => Promise<unknown> };
    }
  ).supervisor;
  return (await supervisor.request("command/exec", {
    command,
    cwd,
    timeoutMs: 20_000,
  })) as { exitCode: number; stdout: string };
}

describeLive("live coordinator skills", () => {
  let previousPolicy: string | undefined;

  // `codexLoadsProjectSkills` reads the process authority, as the bridge does.
  beforeEach(() => {
    previousPolicy = process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY;
    process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY = "coordinator-read-only";
  });
  afterEach(() => {
    if (previousPolicy === undefined) delete process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY;
    else process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY = previousPolicy;
  });

  test("the user's and the project's skills are listed, enabled and offered", async () => {
    const setup = await fixture();
    const engine = engineFor(setup, setup.codexPath);
    try {
      await engine.start();
      const listed = (await engine.listSkills({ cwd: setup.workspace, forceReload: true }))
        .result as { data: { skills: { name: string; scope: string; enabled: boolean }[] }[] };
      const byName = new Map(listed.data.flatMap((entry) => entry.skills).map((s) => [s.name, s]));
      expect(byName.get("user-canary")).toMatchObject({ scope: "user", enabled: true });
      expect(byName.get("repo-canary")).toMatchObject({ scope: "repo", enabled: true });
      expect(byName.get("claude-canary")).toMatchObject({ scope: "user", enabled: true });

      const config = coordinatorConfig(setup);
      const thread = await engine.startThread({ config });
      await engine.startTurn({
        handle: thread.handle,
        input: [{ type: "text", text: "LIST-SKILLS" }],
        config,
      });
      const deadline = Date.now() + 60_000;
      let request: string | undefined;
      while (!request && Date.now() < deadline) {
        request = setup.frames
          .map((frame) => JSON.stringify(frame))
          .find((t) => t.includes("LIST-SKILLS"));
        if (!request) await Bun.sleep(100);
      }
      expect(request).toBeDefined();
      // Since 0.177.1 (`omit_skill_descriptions`, stable and on) the model is
      // offered each skill as `- <name>: (file: …)`, without its description.
      for (const name of ["user-canary", "repo-canary", "claude-canary"]) {
        expect(request).toContain(`- ${name}: (file: `);
      }
    } finally {
      await engine.stop();
      await setup.stop();
    }
  }, 180_000);

  test("commands can read a user skill and still cannot write or read anything else", async () => {
    const setup = await fixture();
    const engine = engineFor(setup, setup.codexPath);
    try {
      await engine.start();
      const userSkill = join(setup.userSkills, "user-canary", "SKILL.md");
      const read = await exec(engine, ["/bin/cat", userSkill], setup.workspace);
      expect(read.exitCode).toBe(0);
      expect(read.stdout).toContain(CANARY.user);
      const repo = await exec(
        engine,
        ["/bin/cat", join(setup.workspace, ".claude", "skills", "claude-canary", "SKILL.md")],
        setup.workspace,
      );
      expect(repo.stdout).toContain(CANARY.claude);

      // The profile still applies: a file beside the grants is not readable,
      // and neither a skill nor the checkout is writable.
      expect(
        (await exec(engine, ["/bin/cat", join(setup.root, "private.txt")], setup.workspace))
          .exitCode,
      ).not.toBe(0);
      expect(
        (
          await exec(
            engine,
            ["/usr/bin/touch", join(setup.userSkills, "user-canary", "x")],
            setup.workspace,
          )
        ).exitCode,
      ).not.toBe(0);
      expect(
        (await exec(engine, ["/usr/bin/touch", join(setup.workspace, "x")], setup.workspace))
          .exitCode,
      ).not.toBe(0);
    } finally {
      await engine.stop();
      await setup.stop();
    }
  }, 180_000);

  test("Git reads the checkout with empty settings in place of the user's", async () => {
    const setup = await fixture();
    await commitFixture(setup.workspace);
    const engine = engineFor(setup, setup.codexPath);
    try {
      await engine.start();
      const run = (...args: string[]) => exec(engine, ["git", ...args], setup.workspace);
      if (DEVELOPER_TOOLS.some(({ here }) => here)) {
        // Whichever tools this Mac has selected, it is not the stand-in.
        const git = findCoordinatorGit(setup.env);
        expect(git).toBeDefined();
        const which = await exec(engine, ["/bin/sh", "-c", "command -v git"], setup.workspace);
        expect(which.stdout).toBe(`${join(git!.directory, "git")}\n`);
      }
      const log = await run("log", "-1", "--format=%s");
      expect(log).toMatchObject({ exitCode: 0, stdout: "COMMIT-CANARY\n" });
      const found = await run("grep", "-n", "GIT-GREP-CANARY");
      expect(found).toMatchObject({ exitCode: 0, stdout: "notes.txt:1:GIT-GREP-CANARY\n" });
      // The settings are the empty file, and Git still reads nothing of the user's.
      const shown = await exec(
        engine,
        ["/bin/sh", "-c", 'echo "$GIT_CONFIG_GLOBAL $GIT_CONFIG_NOSYSTEM"'],
        setup.workspace,
      );
      expect(shown.stdout).toBe("/dev/null 1\n");
      expect(await run("config", "--global", "--list")).toMatchObject({ exitCode: 0, stdout: "" });
    } finally {
      await engine.stop();
      await setup.stop();
    }
  }, 180_000);

  for (const { tools, here } of DEVELOPER_TOOLS) {
    test.skipIf(!here)(
      `macOS: commands run the Git of ${tools} without a lookup`,
      async () => {
        const setup = await fixture();
        const previousHome = process.env.HOME;
        let engine: AppServerEngine | undefined;
        try {
          const home = join(setup.root, "home");
          await mkdir(join(home, ".config", "git"), { recursive: true });
          // Holds back Codex's snapshot of the user's shell, which restores PATH for
          // later commands: every command here has to do without it.
          await writeFile(join(home, ".zshrc"), "sleep 8\n");
          await writeFile(join(home, ".gitconfig"), "[user]\n\tname = HOME-CANARY\n");
          await writeFile(join(home, ".config", "git", "ignore"), "HOME-CANARY\n");
          await writeFile(join(home, ".config", "git", "attributes"), "HOME-CANARY text\n");
          await commitFixture(setup.workspace);
          await writeFile(join(setup.workspace, "notes.txt"), "CHANGED-CANARY\n");
          // A second repository, which names ignore and attributes files of its own.
          const configured = join(setup.workspace, "configured");
          await mkdir(configured);
          await commitFixture(configured);
          await writeFile(join(configured, "ignore"), "repository-ignored.txt\n");
          await writeFile(join(configured, "attributes"), "notes.txt repository-attribute\n");
          await writeFile(join(configured, "repository-ignored.txt"), "");
          await appendFile(
            join(configured, ".git", "config"),
            `[core]\n\texcludesFile = ${configured}/ignore\n\tattributesFile = ${configured}/attributes\n`,
          );
          // A folder the user's shell profile adds: the backend asks the login shell
          // for its PATH and starts the bridge with the answer. In the checkout,
          // because a shell finds only what the profile lets it read.
          const profileBin = join(setup.workspace, "profile-bin");
          await mkdir(profileBin);
          await writeFile(join(profileBin, "profile-tool"), "#!/bin/sh\necho PROFILE-TOOL-RAN\n");
          await chmod(join(profileBin, "profile-tool"), 0o755);
          // `xcode-select` takes the selection from this variable, so the test
          // covers both tools without changing the machine's own selection.
          Object.assign(setup.env, {
            PATH: `${profileBin}:${SYSTEM_PATH}`,
            DEVELOPER_DIR: tools,
          });
          setup.commands.push(
            whichGit("first"),
            "git status --short && git diff && git log -p -1 --format=%s && git grep -n CANARY",
            `git blame notes.txt && git check-attr -a notes.txt && ${whichGit("later")}`,
            `/bin/sh -c '${whichGit("sh")}'; /bin/bash -c '${whichGit("bash")}'; /bin/zsh -c '${whichGit("zsh")}'`,
            "git -C configured status --short && git -C configured check-attr -a notes.txt",
            "profile-tool",
            "cat ~/.gitconfig; cat ~/.config/git/ignore; cat ~/.config/git/attributes; echo read-done",
            'touch "${PATH%%:*}/x" || echo write-refused',
          );
          // app-server inherits the process's own HOME.
          process.env.HOME = home;
          engine = engineFor(setup, setup.codexPath);
          await engine.start();
          const outputs = await runModelCommands(engine, setup);
          expect(outputs).toHaveLength(setup.commands.length);
          const [first, reads, later, shells, own, profile, settings, write] = outputs as [
            string,
            string,
            string,
            string,
            string,
            string,
            string,
            string,
          ];
          const git = await expectedGit(tools, setup.attachments);
          const found = (label: string) =>
            `${label}=${git}=${join(tools, "usr", "libexec", "git-core")}=`;
          expect(first).toContain(found("first"));
          expect(later).toContain(found("later"));
          for (const shell of ["sh", "bash", "zsh"]) expect(shells).toContain(found(shell));
          expect(reads).toContain(" M notes.txt");
          expect(reads).toContain("+CHANGED-CANARY");
          expect(reads).toContain("COMMIT-CANARY");
          for (const output of [first, reads, later, shells, own]) {
            // `xcrun_db` and `xcodebuild` are the traces of a lookup.
            expect(output).not.toMatch(/xcrun|xcodebuild|warning|not permitted/);
          }
          // The repository's own ignore and attributes settings still count.
          expect(own).toContain("?? attributes");
          expect(own).not.toContain("repository-ignored.txt");
          expect(own).toContain("notes.txt: repository-attribute: set");
          expect(profile).toContain("PROFILE-TOOL-RAN");
          expect(settings).toContain("read-done");
          expect(settings).not.toContain("HOME-CANARY");
          expect(settings.match(/Operation not permitted/g)).toHaveLength(3);
          expect(write).toContain("write-refused");
        } finally {
          if (previousHome === undefined) delete process.env.HOME;
          else process.env.HOME = previousHome;
          await engine?.stop();
          await setup.stop();
        }
      },
      200_000,
    );

    test.skipIf(!here)(
      `macOS: an excluded PATH stays hidden from commands, which still run the Git of ${tools}`,
      async () => {
        const setup = await fixture();
        let engine: AppServerEngine | undefined;
        try {
          await writeFile(
            join(setup.codexHome, "config.toml"),
            '[shell_environment_policy]\nexclude = ["PA*"]\n',
          );
          Object.assign(setup.env, {
            CODEX_HOME: setup.codexHome,
            PATH: `/private-sentinel/bin:${SYSTEM_PATH}`,
            DEVELOPER_DIR: tools,
          });
          engine = engineFor(setup, setup.codexPath);
          await engine.start();
          const git = await expectedGit(tools, setup.attachments);
          const shown = await exec(
            engine,
            ["/bin/sh", "-c", `echo "$PATH"; ${whichGit("sh")}`],
            setup.workspace,
          );
          expect(shown.stdout).toBe(
            `${dirname(git)}:${SYSTEM_PATH}\nsh=${git}=${join(tools, "usr", "libexec", "git-core")}=\n`,
          );
        } finally {
          await engine?.stop();
          await setup.stop();
        }
      },
      180_000,
    );
  }
});
