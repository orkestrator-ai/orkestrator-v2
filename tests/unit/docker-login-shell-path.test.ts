import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const dockerfile = readFileSync(join(repoRoot, "docker/Dockerfile"), "utf8");

const PROFILE_FILE = "/etc/profile.d/orkestrator-path.sh";
/** The step that writes the file, as the image build runs it. */
const step = /^RUN (printf '%s\\n' \\\n {4}'# Written from ENV PATH[\s\S]*?)\n\n/m.exec(dockerfile);

// What Debian's /etc/profile gives an ordinary user.
const DEBIAN_USER_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games";
const IMAGE_PATH =
  "/usr/local/share/npm-global/bin:/home/node/.opencode/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/share/npm-global/bin";

const directories: string[] = [];
function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "ork-login-shell-path-"));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function executable(file: string, body: string): void {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

describe("the container image's login shell PATH file", () => {
  /** Runs the Dockerfile's own step against a temporary /etc, then sources its file. */
  function pathAfterLogin(options: { uid: string; path: string }): string {
    const directory = temporaryDirectory();
    const id = join(directory, "id");
    executable(id, `#!/bin/sh\n[ -n "${options.uid}" ] && echo ${options.uid}\n`);
    const profile = join(directory, "path.sh");
    const zprofile = join(directory, "zprofile");
    const script = step![1]!
      .replaceAll(PROFILE_FILE, profile)
      .replaceAll("/etc/zsh/zprofile", zprofile)
      .replaceAll("/usr/bin/id", id);
    const written = Bun.spawnSync(["/bin/sh", "-c", script], {
      env: { PATH: IMAGE_PATH },
      stderr: "pipe",
    });
    expect(written.stderr.toString()).toBe("");
    expect(written.exitCode).toBe(0);
    expect(readFileSync(zprofile, "utf8")).toBe(`. ${profile}\n`);

    const login = Bun.spawnSync(["/bin/sh", "-c", `. '${profile}'; printf %s "$PATH"`], {
      env: { PATH: options.path },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(login.stderr.toString()).toBe("");
    return login.stdout.toString();
  }

  test("is written after the last ENV PATH, so it holds the image's final PATH", () => {
    expect(step).not.toBeNull();
    const lastEnvPath = [...dockerfile.matchAll(/^ENV PATH=/gm)].at(-1)!.index;
    expect(step!.index).toBeGreaterThan(lastEnvPath);
  });

  test("adds each missing folder once, after the folders the shell already had", () => {
    // mise's shims go before the system folders and must stay ahead of
    // npm-global, or the image's tools hide a project's own versions.
    expect(pathAfterLogin({ uid: "1000", path: DEBIAN_USER_PATH })).toBe(
      `${DEBIAN_USER_PATH}:/usr/local/share/npm-global/bin:/home/node/.opencode/bin:/usr/local/sbin:/usr/sbin:/sbin`,
    );
  });

  test("leaves a PATH that already has every folder alone", () => {
    const inherited = `/project/node_modules/.bin:${IMAGE_PATH}`;
    expect(pathAfterLogin({ uid: "1000", path: inherited })).toBe(inherited);
  });

  test.each([["0"], [""]])("gives root, or a user it cannot read (uid '%s'), nothing", (uid) => {
    const rootPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
    expect(pathAfterLogin({ uid, path: rootPath })).toBe(rootPath);
  });
});

describe("the final image smoke's login shell check", () => {
  const script = join(repoRoot, "docker/tests/login-shell-path-test.sh");

  /** Stand-in shells that keep PATH, but for the one that gets `brokenPath`. */
  function runCheck(user: string, broken: string, brokenPath: string) {
    const directory = temporaryDirectory();
    for (const shell of ["bash", "sh", "zsh"]) {
      const reset = shell === broken ? `PATH='${brokenPath}'` : ":";
      executable(join(directory, shell), `#!/bin/bash\n${reset}\neval "$2"\n`);
    }
    const result = Bun.spawnSync(["/bin/bash", script, user], {
      env: { HOME: directory, PATH: `${directory}:/image/tools:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { exitCode: result.exitCode, stderr: result.stderr.toString() };
  }

  test.each([["bash"], ["sh"], ["zsh"]])("names the folder that %s lost", (shell) => {
    const directoryLost = runCheck("node", shell, "/usr/bin:/bin:/usr/games");
    expect(directoryLost.exitCode).toBe(1);
    expect(directoryLost.stderr).toMatch(new RegExp(`^login shell PATH: ${shell} -lc lost /`));
  });

  test("fails when a root login shell has another PATH than before", () => {
    const result = runCheck("root", "bash", "/usr/local/share/npm-global/bin:/usr/bin:/bin");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      "root's bash -lc has PATH /usr/local/share/npm-global/bin:/usr/bin:/bin, not /usr/local/sbin:",
    );
  });

  test("is part of the smoke, for node and for root", () => {
    const smoke = readFileSync(join(repoRoot, "docker/tests/final-image-smoke.sh"), "utf8");
    expect(smoke).toContain("for user in node root; do");
    expect(smoke).toContain("login-shell-path-test.sh");
  });
});
