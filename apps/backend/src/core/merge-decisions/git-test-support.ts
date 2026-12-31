/** Throwaway repositories for the merge workspace tests; "origin" is a local folder. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export class TemporaryRepositories {
  private readonly roots: string[] = [];

  folder(): string {
    const root = mkdtempSync(path.join(tmpdir(), "orkestrator-merge-"));
    this.roots.push(root);
    return root;
  }

  removeAll(): void {
    for (const root of this.roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
}

export function git(root: string, ...args: string[]): string {
  return rawGit(root, ...args).trim();
}

/** Git's output as the backend's shell gives it: a status can start with a space. */
export function rawGit(root: string, ...args: string[]): string {
  return gitWith(
    {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
    root,
    ...args,
  );
}

/** Keeps this machine's Git config out; its variables are left out too (`fromMachine`). */
const NO_MACHINE_CONFIG = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const fromMachine = (name: string) => name === "EMAIL" || name.startsWith("GIT_");

/**
 * The same isolation for the Git commands that backend code starts with this
 * process's own environment, as `recordSetupFiles` does. Returns what undoes it.
 */
export function isolateProcessGit(): () => void {
  const machine = Object.entries(process.env).filter(([name]) => fromMachine(name));
  const clear = () => {
    for (const name of Object.keys(process.env)) if (fromMachine(name)) delete process.env[name];
  };
  clear();
  Object.assign(process.env, NO_MACHINE_CONFIG);
  return () => {
    clear();
    Object.assign(process.env, Object.fromEntries(machine));
  };
}

/** Git that knows only the identity these variables give it, never this machine's config. */
export function gitWith(identity: Record<string, string>, root: string, ...args: string[]): string {
  const inherited = Object.entries(process.env).filter(([name]) => !fromMachine(name));
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: {
      ...Object.fromEntries(inherited),
      ...NO_MACHINE_CONFIG,
      ...identity,
    },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

export function commit(root: string, files: Record<string, string>): string {
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), contents);
  }
  git(root, "add", "-A");
  git(root, "commit", "-qm", "change");
  return git(root, "rev-parse", "HEAD");
}
