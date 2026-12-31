import { afterEach, expect, test } from "bun:test";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createDockerContainer } from "../src/core/commands/containers";
import {
  formatSetupTerminalIntro,
  spawnSetupTerminal,
  startEnvironmentSetupOnce,
} from "../src/core/commands/environment";
import type { PtyExitEvent, PtyProcess } from "../src/core/pty";
import {
  formatProjectSeedRefusals,
  readProjectSeedRefusals,
} from "../src/core/containers/project-seed-files";
import { runCommand } from "../src/core/shell";
import { resetResourceCaches } from "../src/core/containers/resources";
import { resetDockerTopologyCache, resetImageManifestCache } from "../src/core/containers/image";
import {
  FIXTURE_IMAGE_ID,
  imageManifestArchive,
  lifecycleEnvironment,
  memoryLifecycleContext,
  READY_BOOT_RECORD,
  tempDir,
  withDockerScript,
} from "./container-lifecycle-fixtures";

/** `SETUP_DONE_OSC_SEQUENCE` as a `printf` format. */
const SETUP_DONE_PRINTF_FORMAT = "\\033]9999;setup_done\\007";

const cleanup: string[] = [];
afterEach(async () => {
  resetResourceCaches();
  resetDockerTopologyCache();
  resetImageManifestCache();
  await Promise.all(cleanup.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

// The project's `.env`, `.env.local`, other Environment Files matches and
// `opencode.json` reach a new container only by `docker cp` of bytes the
// backend read and checked, never as a bind mount the daemon would resolve on
// the host. Fake Docker extracts the stdin
// archive into a capture directory so the test sees exactly what would enter
// the container. Every link targets a throwaway file.
async function createWithProject(
  project: string,
  filesToCopy: string[] = [],
  seeded = false,
  envFilePatterns?: string[],
  plainCopies = false,
) {
  const dir = await tempDir("ork-project-seed-create-");
  cleanup.push(dir);
  if (seeded) {
    const root = path.join(dir, "node-seed", "env-lifecycle");
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(
      path.join(root, ".orkestrator-seed-manifest.json"),
      JSON.stringify(filesToCopy),
    );
    for (const name of filesToCopy) await fs.writeFile(path.join(root, name), "FALLBACK=1\n");
  }
  const capture = path.join(dir, "capture");
  await fs.mkdir(capture);
  const environment = lifecycleEnvironment({ networkAccessMode: "full" });
  const { context } = memoryLifecycleContext([environment], dir);
  Object.assign(context, { runtimeFlavor: "agent-test", credentialSources: new Set() });
  Object.assign(context.storage, {
    getProject: async () => ({
      id: "project-1",
      gitUrl: "https://example.invalid/repo.git",
      localPath: project,
    }),
    loadConfig: async () => ({
      version: "1.0.0",
      global: { enabledAgentPlatforms: [], ...(envFilePatterns ? { envFilePatterns } : {}) },
      repositories: { "project-1": { filesToCopy: seeded ? [] : filesToCopy } },
    }),
  });
  const manifest = await imageManifestArchive(dir);
  let commands: string[] = [];
  await withDockerScript(
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  context) printf 'unix:///var/run/docker.sock\\n' ;;
  info) printf '{"OSType":"linux","OperatingSystem":"Debian","Architecture":"x86_64","ServerVersion":"29.7.2","SecurityOptions":[]}\\n' ;;
  create)
    case "$*" in
      *manifest-probe*) printf 'manifest-probe\\n' ;;
      *) printf 'seed-container\\n' ;;
    esac ;;
  cp)
    case "$2" in manifest-probe:*) cat '${manifest}'; exit 0 ;; esac
    [ "$2" = -a ] || exit ${plainCopies ? 0 : 1}
    tar -xf - -C '${capture}' ;;

esac
exit 0
`,
    async (log) => {
      expect(await createDockerContainer(environment, context, { imageId: FIXTURE_IMAGE_ID })).toBe(
        "seed-container",
      );
      commands = (await log.read())
        .split("\n")
        .filter((line) => Boolean(line) && !line.includes("manifest-probe"));
    },
  );
  const create = commands.find((line) => line.startsWith("create "));
  if (!create) throw new Error("no docker create was issued");
  return { create, commands, capture };
}

test("regular project files are copied into the container, not bind-mounted", async () => {
  const project = await tempDir("ork-project-seed-project-");
  cleanup.push(project);
  await fs.writeFile(path.join(project, ".env"), "A=1\n");
  await fs.writeFile(path.join(project, ".env.local"), "B=2\n");
  await fs.writeFile(path.join(project, "opencode.json"), '{"model":"x"}');

  const { create, commands, capture } = await createWithProject(project);

  expect(create).not.toContain(project);
  expect(create).not.toContain("/project-env");
  expect(create).not.toContain("/opencode-project-json");
  expect(create).not.toContain("orkestrator-project-seed-refused");
  // Nothing went to /project-files, so a start may skip repairing it (D-1).
  expect(create).toContain("--label orkestrator-project-files=none");
  const copies = commands.filter((line) => line.startsWith("cp "));
  expect(copies).toEqual(["cp -a - seed-container:/"]);
  expect(await fs.readFile(path.join(capture, "project-env", ".env"), "utf8")).toBe("A=1\n");
  expect(await fs.readFile(path.join(capture, "project-env", ".env.local"), "utf8")).toBe("B=2\n");
  expect(await fs.readFile(path.join(capture, "opencode-project-json"), "utf8")).toBe(
    '{"model":"x"}',
  );
});

test("files the Environment Files setting matches are copied in; escapes are refused", async () => {
  const project = await tempDir("ork-project-seed-project-");
  const outside = await tempDir("ork-project-seed-outside-");
  cleanup.push(project, outside);
  await fs.writeFile(path.join(outside, "host-secret"), "HOST_ONLY=1\n");
  await fs.writeFile(path.join(project, ".env"), "A=1\n");
  await fs.writeFile(path.join(project, ".env.test"), "T=1\n");
  await fs.mkdir(path.join(project, "config"));
  await fs.writeFile(path.join(project, "config", "app.env"), "C=1\n");
  await fs.symlink(path.join(outside, "host-secret"), path.join(project, "config", "leak.env"));
  await fs.symlink(outside, path.join(project, "linked"));

  const { create, capture } = await createWithProject(project, [], false, [
    ".env",
    ".env.*",
    "config/*.env",
    "linked/*",
    "../outside",
  ]);

  expect(create).not.toContain(outside);
  expect(create).toContain(
    "--label orkestrator-project-seed-refused=..%2Foutside=invalid-pattern,linked=symlink,config%2Fleak.env=symlink",
  );
  expect(await fs.readFile(path.join(capture, "project-env", ".env"), "utf8")).toBe("A=1\n");
  // Files went to /project-files: every start still repairs access (D-1).
  expect(create).not.toContain("orkestrator-project-files=");
  expect(await fs.readFile(path.join(capture, "project-files", ".env.test"), "utf8")).toBe("T=1\n");
  expect(await fs.readFile(path.join(capture, "project-files", "config", "app.env"), "utf8")).toBe(
    "C=1\n",
  );
  expect(await fs.readdir(path.join(capture, "project-files", "config"))).toEqual(["app.env"]);
  expect(await fs.readdir(path.join(capture, "project-files"))).not.toContain("linked");
});

test("links, directories and files outside the project never reach the container", async () => {
  const project = await tempDir("ork-project-seed-project-");
  const outside = await tempDir("ork-project-seed-outside-");
  cleanup.push(project, outside);
  const secret = path.join(outside, "host-secret");
  await fs.writeFile(secret, "HOST_ONLY=1\n");
  await fs.symlink(secret, path.join(project, ".env")); // absolute link
  await fs.symlink(path.relative(project, outside), path.join(project, ".env.local")); // relative
  await fs.mkdir(path.join(project, "opencode.json"));

  const { create, commands, capture } = await createWithProject(project);

  expect(create).not.toContain(project);
  expect(create).not.toContain(outside);
  expect(create).not.toContain("/project-env");
  expect(create).toContain(
    "--label orkestrator-project-seed-refused=.env=symlink,.env.local=symlink,opencode.json=not-a-file",
  );
  expect(commands.filter((line) => line.startsWith("cp "))).toEqual([]);
  expect(await fs.readdir(capture)).toEqual([]);
});

test("a refused file does not stop its regular siblings", async () => {
  const project = await tempDir("ork-project-seed-project-");
  const outside = await tempDir("ork-project-seed-outside-");
  cleanup.push(project, outside);
  await fs.writeFile(path.join(outside, "host-secret"), "HOST_ONLY=1\n");
  await fs.symlink(path.join(outside, "host-secret"), path.join(project, ".env"));
  await fs.writeFile(path.join(project, ".env.local"), "B=2\n");

  const { create, capture } = await createWithProject(project);

  expect(create).toContain("--label orkestrator-project-seed-refused=.env=symlink");
  expect(await fs.readdir(path.join(capture, "project-env"))).toEqual([".env.local"]);
  expect(await fs.readFile(path.join(capture, "project-env", ".env.local"), "utf8")).toBe("B=2\n");
});

test("the setup terminal intro explains each refusal recorded on the container", async () => {
  let notices: string[] = [];
  await withDockerScript(
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  inspect) printf '.env=symlink,opencode.json=not-a-file\\n' ;;
esac
exit 0
`,
    async (log) => {
      notices = formatProjectSeedRefusals(await readProjectSeedRefusals("seed-container"));
      expect(await log.read()).toContain("orkestrator-project-seed-refused");
    },
  );
  const intro = formatSetupTerminalIntro(
    lifecycleEnvironment({ containerId: "seed-container" }),
    ["/usr/local/bin/workspace-setup.sh"],
    notices,
  );
  expect(intro).toContain(
    "[orkestrator] Skipped .env from the project folder: it is a symbolic link.",
  );
  expect(intro).toContain(
    "[orkestrator] Skipped opencode.json from the project folder: it is not a regular file.",
  );
});

test("a container without the label has nothing to explain", async () => {
  await withDockerScript(
    `#!/bin/sh
case "$1" in
  inspect) printf '<no value>\\n' ;;
esac
exit 0
`,
    async () => {
      expect(await readProjectSeedRefusals("legacy-container")).toEqual([]);
    },
  );
});

for (const seeded of [false, true]) {
  for (const kind of ["internal", "external", "directory"]) {
    test(`refused configured seeds cannot re-enter staging (${kind}, manifest=${seeded})`, async () => {
      const project = await tempDir("ork-seed-overlap-");
      const outside = await tempDir("ork-seed-outside-");
      cleanup.push(project, outside);
      await fs.writeFile(path.join(project, "shared.env"), "INTERNAL=1");
      await fs.writeFile(path.join(outside, "shared.env"), "OUTSIDE=1");
      for (const name of [".env", ".env.local", "opencode.json"]) {
        if (kind === "directory") await fs.mkdir(path.join(project, name));
        else
          await fs.symlink(
            path.join(kind === "internal" ? project : outside, "shared.env"),
            path.join(project, name),
          );
      }
      const { commands, create, capture } = await createWithProject(
        project,
        [".env", ".env.local", "opencode.json"],
        seeded,
      );
      expect(create).toContain("orkestrator-project-seed-refused");
      expect(commands.filter((line) => line.startsWith("cp "))).toEqual([]);
      expect(await fs.readdir(capture)).toEqual([]);
    });
  }
}

test("creation records what the project folder said about each listed file", async () => {
  const project = await tempDir("ork-project-listed-");
  cleanup.push(project);
  const git = (...args: string[]) => runCommand("git", ["-C", project, ...args]);
  await git("init", "-q", "-b", "main");
  await fs.writeFile(path.join(project, "skill.md"), "old\n");
  await fs.writeFile(path.join(project, "mine.md"), "old\n");
  await git("add", ".");
  await git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "files");
  await fs.writeFile(path.join(project, "mine.md"), "mine\n");
  await fs.writeFile(path.join(project, "secret.json"), "{}\n");

  // The folder has no added.md: only the cloned commit can tell whether that is an error.
  const listed = ["skill.md", "mine.md", "secret.json", "added.md"];
  const { create, commands } = await createWithProject(project, listed, false, undefined, true);
  // The folder's commit does not have secret.json, so setup needs its object to compare it.
  const secret = (await git("hash-object", "secret.json")).stdout.trim();
  expect(create).toContain(
    "--label orkestrator-project-files-state.0=skill.md=unchanged,mine.md=changed," +
      `secret.json=untracked:${secret},added.md=missing `,
  );
  expect(create).not.toContain("orkestrator-project-files-state.1");
  expect(commands.some((line) => line.endsWith("seed-container:/project-files"))).toBe(true);
});

test("creation records Environment Files matches and an unlisted opencode.json too", async () => {
  const project = await tempDir("ork-project-unlisted-");
  cleanup.push(project);
  const git = (...args: string[]) => runCommand("git", ["-C", project, ...args]);
  await git("init", "-q", "-b", "main");
  await fs.mkdir(path.join(project, "config"));
  for (const name of [".env", ".env.local", "config/app.env", "opencode.json", "skill.md"]) {
    await fs.writeFile(path.join(project, name), "{}\n");
  }
  await git("add", "-f", ".");
  await git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "files");
  await fs.writeFile(path.join(project, ".env.local"), "MINE=1\n");
  await fs.writeFile(path.join(project, "config", "own.env"), "OWN=1\n");

  const patterns = [".env", ".env.local", "config/*.env"];
  // `.env` is listed as well: it is recorded once, with the listed files.
  const { create, capture } = await createWithProject(
    project,
    ["skill.md", ".env"],
    false,
    patterns,
    true,
  );
  const own = (await git("hash-object", "config/own.env")).stdout.trim();
  expect(create).toContain(
    "--label orkestrator-project-files-state.0=skill.md=unchanged,.env=unchanged," +
      "config%2Fapp.env=unchanged,opencode.json=unchanged,.env.local=changed," +
      `config%2Fown.env=untracked:${own} `,
  );
  expect(create).not.toContain("MINE=1");
  // All of them are still staged: only the cloned commit can tell which it tracks.
  expect((await fs.readdir(path.join(capture, "project-env"))).sort()).toEqual([
    ".env",
    ".env.local",
  ]);
  expect((await fs.readdir(path.join(capture, "project-files", "config"))).sort()).toEqual([
    "app.env",
    "own.env",
  ]);
  expect(await fs.readdir(capture)).toContain("opencode-project-json");
});

test("creation records tracked files when nothing is on the files-to-copy list", async () => {
  const project = await tempDir("ork-project-no-list-");
  cleanup.push(project);
  const git = (...args: string[]) => runCommand("git", ["-C", project, ...args]);
  await git("init", "-q", "-b", "main");
  await git("config", "filter.vault.clean", "sed s/^plain:/stored:/");
  await git("config", "filter.vault.smudge", "sed s/^stored:/plain:/");
  await fs.writeFile(path.join(project, ".gitattributes"), ".env.local filter=vault\n");
  await fs.writeFile(path.join(project, ".env"), "A=1\n");
  await fs.writeFile(path.join(project, ".env.local"), "plain:1\n");
  await fs.writeFile(path.join(project, "opencode.json"), "{}\n");
  await git("add", "-f", ".");
  await git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "files");

  const { create, capture } = await createWithProject(project, []);
  expect(create).toContain(
    "--label orkestrator-project-files-state.0=.env=unchanged,opencode.json=unchanged," +
      ".env.local=filtered ",
  );
  expect(await fs.readFile(path.join(capture, "project-env", ".env.local"), "utf8")).toBe(
    "plain:1\n",
  );
});

test("a file saved while creation asks Git about it is staged as Git saw it", async () => {
  const project = await tempDir("ork-project-saved-");
  const bin = await tempDir("ork-project-saved-bin-");
  cleanup.push(project, bin);
  const git = (...args: string[]) => runCommand("git", ["-C", project, ...args]);
  await git("init", "-q", "-b", "main");
  await fs.writeFile(path.join(project, ".env"), "OLD=1\n");
  await git("add", "-f", ".");
  await git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "files");
  // The first question to Git comes after the file was read: the user saves it then.
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("git is not installed");
  await fs.writeFile(
    path.join(bin, "git"),
    `#!/bin/sh
case "$*" in
  *' diff '*)
    if [ ! -e '${bin}/saved' ]; then
      : > '${bin}/saved'
      printf 'MINE=1\\n' > '${project}/.env'
    fi ;;
esac
exec '${realGit}' "$@"
`,
    { mode: 0o755 },
  );
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
  try {
    const { create, capture } = await createWithProject(project);
    expect(await fs.readdir(bin)).toContain("saved");
    expect(create).toContain("--label orkestrator-project-files-state.0=.env=changed ");
    expect(await fs.readFile(path.join(capture, "project-env", ".env"), "utf8")).toBe("MINE=1\n");
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test("missing project seeds use validated command-node snapshots", async () => {
  const project = await tempDir("ork-seed-fallback-");
  cleanup.push(project);
  const { capture } = await createWithProject(project, [".env", "opencode.json"], true);
  expect(await fs.readFile(path.join(capture, "project-env", ".env"), "utf8")).toBe("FALLBACK=1\n");
  expect(await fs.readFile(path.join(capture, "opencode-project-json"), "utf8")).toBe(
    "FALLBACK=1\n",
  );
});

/**
 * The terminal a previous setup run left open: exits when terminated, as a
 * real one does, so a new run retires it and starts its own.
 */
function finishedSetupPty(pid: number): { pty: PtyProcess; terminated: () => boolean } {
  const exitListeners = new Set<(event: PtyExitEvent) => void>();
  let terminated = false;
  const pty = {
    pid,
    onExit: (callback: (event: PtyExitEvent) => void) => {
      exitListeners.add(callback);
      return { dispose: () => exitListeners.delete(callback) };
    },
    terminate: async () => {
      terminated = true;
      for (const listener of Array.from(exitListeners)) listener({ exitCode: 0 });
      return true;
    },
    kill: () => undefined,
  } as unknown as PtyProcess;
  return { pty, terminated: () => terminated };
}

test("spawnSetupTerminal reads the container label and emits its notices", async () => {
  const dir = await tempDir("ork-seed-terminal-");
  cleanup.push(dir);
  const environment = lifecycleEnvironment({ containerId: "seed-container" });
  const { context, events } = memoryLifecycleContext([environment], dir);
  const sessionId = `${environment.id}:setup`;
  const terminals = context.runtime.terminals;
  const previous = finishedSetupPty(fakePid(123));
  terminals.registerProcess(sessionId, previous.pty);
  // The fake `docker exec` is the setup shell: it reports success at once.
  await withDockerScript(
    `#!/bin/sh
case "$*" in
  *orkestrator-project-seed-refused*) printf '.env=symlink\\n' ;;
  exec\\ -it*)
    printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
    printf '${SETUP_DONE_PRINTF_FORMAT}'
    ;;
  *) printf 'running\\n' ;;
esac
`,
    async (log) => {
      const result = await spawnSetupTerminal(environment, ["echo setup"], context);
      expect(result.sessionId).toBe(sessionId);
      expect(previous.terminated()).toBe(true);
      expect(JSON.stringify(events)).toContain("Skipped .env from the project folder");
      const shell = terminals.containerShell(sessionId);
      expect(shell?.containerId).toBe("seed-container");
      expect(await result.completion).toBe(true);
      const exec = await log.read();
      expect(exec).toContain(
        `--env ORKESTRATOR_TERMINAL_SESSION=${shell?.token} seed-container bash -c`,
      );
    },
  );
});

/** Runs setup in a container whose commit tracks `skill.md` and `mine.md`. */
async function setupListedFiles(
  inspectLabels: string,
  check: (run: {
    start: () => Promise<{ setupStarted: boolean }>;
    calls: () => Promise<string>;
    output: () => string;
  }) => Promise<void>,
): Promise<void> {
  const dir = await tempDir("ork-listed-setup-");
  cleanup.push(dir);
  const environment = lifecycleEnvironment({
    containerId: "seed-container",
    createdFromCommit: "a".repeat(40),
    setupScriptsComplete: false,
  });
  const { context, events } = memoryLifecycleContext([environment], dir);
  Object.assign(context.storage, { ensureSetupTab: async () => undefined });
  const object = "b".repeat(40);
  await withDockerScript(
    `#!/bin/sh
case "$*" in
  *boot-status.json*) printf '%s\\n1\\n' '${READY_BOOT_RECORD}' ;;
  *'json .Config.Labels'*) ${inspectLabels} ;;
  *ls-tree*) printf '100644 blob ${object}\\tskill.md\\000100644 blob ${object}\\tmine.md\\000' ;;
  *-delete*) echo drop "$*" >> "$FAKE_DOCKER_LOG" ;;
  exec\\ -it*)
    echo setup >> "$FAKE_DOCKER_LOG"
    printf '${SETUP_DONE_PRINTF_FORMAT}'
    ;;
  *) printf 'running\\n' ;;
esac
`,
    (log) =>
      check({
        start: async () => {
          const started = await startEnvironmentSetupOnce(environment, context);
          await context.runtime.environments.setupTask(environment.id);
          return started;
        },
        calls: log.read,
        output: () => JSON.stringify(events),
      }),
  );
}

const stateLabel = (entries: string) =>
  `printf '{"orkestrator-project-files-state.0":"${entries}"}\\n'`;

test("setup drops a file left to Git before its script runs, and its log names it", async () => {
  await setupListedFiles(
    stateLabel("skill.md=unchanged,gone.md=unchanged,mine.md=changed"),
    async ({ start, calls, output }) => {
      expect((await start()).setupStarted).toBe(true);
      const log = await calls();
      expect(log).toContain("/project-files/skill.md");
      expect(log).not.toContain("/project-files/gone.md");
      expect(log).not.toContain("/project-files/mine.md");
      expect(log.indexOf("drop")).toBeLessThan(log.lastIndexOf("setup"));
      expect(output()).toContain("Left skill.md to Git");
      expect(output()).not.toContain("gone.md");
    },
  );
});

test("setup goes on with a warning when the container's labels cannot be read", async () => {
  await setupListedFiles("exit 1", async ({ start, calls, output }) => {
    expect((await start()).setupStarted).toBe(true);
    expect(await calls()).not.toContain("drop");
    expect(output()).toContain("Could not read which project files should be left to Git");
  });
});

test("setup fails before its script for a listed file that neither the folder nor the commit has", async () => {
  await setupListedFiles(
    stateLabel("skill.md=missing,gone.md=missing"),
    async ({ start, calls, output }) => {
      await expect(start()).rejects.toThrow("Configured file to copy not found: gone.md");
      expect(await calls()).not.toContain("setup");
      expect(output()).toContain("Configured file to copy not found: gone.md");
    },
  );
});
