import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const dockerfile = readFileSync(join(repoRoot, "docker/Dockerfile"), "utf8");

const PROFILE_FILE = "/etc/profile.d/orkestrator-path.sh";
/** The step that writes the file, as the image build runs it. */
const step = /^RUN (printf '%s\\n' \\\n {4}'# Written from ENV PATH[\s\S]*?)\n\n/m.exec(dockerfile);

// What Debian's /etc/profile gives an ordinary user.
const DEBIAN_USER_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games";
// And uid 0.
const DEBIAN_ROOT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
// The PATH the backend gives root. container-root-boundary.test.ts compares the
// smoke's copy of it with the backend's CONTAINER_ROOT_PATH.
const BACKEND_ROOT_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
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

/** Runs the Dockerfile's own step against a temporary /etc, as an image with `imagePath`. */
function writeProfile(directory: string, options: { uid: string; imagePath: string }) {
  const id = join(directory, "id");
  executable(id, `#!/bin/sh\n[ -n "${options.uid}" ] && echo ${options.uid}\n`);
  const profile = join(directory, "path.sh");
  const zprofile = join(directory, "zprofile");
  const script = step![1]!
    .replaceAll(PROFILE_FILE, profile)
    .replaceAll("/etc/zsh/zprofile", zprofile)
    .replaceAll("/usr/bin/id", id);
  const written = Bun.spawnSync(["/bin/sh", "-c", script], {
    env: { PATH: options.imagePath },
    stderr: "pipe",
  });
  expect(written.stderr.toString()).toBe("");
  expect(written.exitCode).toBe(0);
  expect(readFileSync(zprofile, "utf8")).toBe(`. ${profile}\n`);
  return { profile, zprofile };
}

const zsh = Bun.which("zsh");

describe("the container image's login shell PATH file", () => {
  test("is written after the last ENV PATH, so it holds the image's final PATH", () => {
    expect(step).not.toBeNull();
    const lastEnvPath = [...dockerfile.matchAll(/^ENV PATH=/gm)].at(-1)!.index;
    expect(step!.index).toBeGreaterThan(lastEnvPath);
  });

  test("is written without running a command from the image's PATH", () => {
    // The step runs as root, and node can write the first folders of that PATH.
    const directory = temporaryDirectory();
    const planted = join(directory, "planted");
    const ran = join(directory, "ran");
    mkdirSync(planted);
    for (const name of ["tr", "chmod", "id", "cat", "sed"])
      executable(join(planted, name), `#!/bin/sh\necho ${name} >>'${ran}'\n`);
    const { profile } = writeProfile(directory, {
      uid: "1000",
      imagePath: `${planted}:/usr/bin:/bin`,
    });
    expect(existsSync(ran)).toBe(false);
    expect(readFileSync(profile, "utf8")).toContain(`in ${planted} /usr/bin /bin; do`);
  });

  // zsh splits words by other rules than sh, and is the default terminal shell.
  describe.each([
    { shell: "sh", command: ["/bin/sh", "-c"] },
    ...(zsh ? [{ shell: "zsh", command: [zsh, "-f", "-c"] }] : []),
  ])("sourced by $shell", ({ command }) => {
    function pathAfterLogin(options: { uid: string; path: string }): string {
      const { zprofile } = writeProfile(temporaryDirectory(), {
        uid: options.uid,
        imagePath: IMAGE_PATH,
      });
      const login = Bun.spawnSync([...command, `. '${zprofile}'; printf %s "$PATH"`], {
        env: { PATH: options.path },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(login.stderr.toString()).toBe("");
      return login.stdout.toString();
    }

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
      expect(pathAfterLogin({ uid, path: DEBIAN_ROOT_PATH })).toBe(DEBIAN_ROOT_PATH);
    });
  });
});

describe("the final image smoke's login shell check", () => {
  const script = join(repoRoot, "docker/tests/login-shell-path-test.sh");
  const LOGINS = ["bash -lc", "sh -lc", "zsh -lc", "bash -ilc", "sh -ilc", "zsh -ilc"];
  const BARE_PATH = "/usr/bin:/bin";

  /**
   * Runs the check against stand-in shells that start up as the image's do: bash
   * and sh take Debian's PATH, each reads the image's own file, and an
   * interactive one prints a greeting first. `fault` is shell code that runs
   * after that in every login, with the flags in $1, the shell in $name and the
   * inherited PATH in $inherited.
   */
  function runCheck(user: "node" | "root", fault: (directory: string) => string = () => ":") {
    const directory = temporaryDirectory();
    const givenPath = `${directory}:/image/tools:${BARE_PATH}`;
    const { zprofile } = writeProfile(directory, {
      uid: user === "root" ? "0" : "1000",
      imagePath: givenPath,
    });
    const debianPath = user === "root" ? DEBIAN_ROOT_PATH : DEBIAN_USER_PATH;
    const log = join(directory, "logins");
    for (const shell of ["bash", "sh", "zsh"]) {
      executable(
        join(directory, shell),
        `#!/bin/bash
name=${shell} inherited="$PATH"
printf '%s %s %s\\n' "$name" "$1" "$PATH" >>'${log}'
case "$1" in -lc | -ilc) ;; *) exit 64 ;; esac
${shell === "zsh" ? ":" : `PATH='${debianPath}'`}
. '${zprofile}'
${fault(directory)}
case "$1" in -i*) echo "a greeting" ;; esac
eval "$2"
`,
      );
    }
    const result = Bun.spawnSync(["/bin/bash", script, user], {
      env: { HOME: directory, PATH: givenPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      directory,
      givenPath,
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      logins: readFileSync(log, "utf8").trimEnd().split("\n"),
    };
  }

  test("opens every login shell of node, with and without the image's environment", () => {
    const result = runCheck("node");
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("ok   login shell PATH (node)\n");
    expect(result.exitCode).toBe(0);
    expect(result.logins).toEqual([
      ...LOGINS.map((login) => `${login} ${result.givenPath}`),
      ...LOGINS.map((login) => `${login} ${BARE_PATH}`),
    ]);
  });

  test("opens every login shell of root, with two inherited PATHs and a bare zsh", () => {
    const result = runCheck("root");
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("ok   login shell PATH (root)\n");
    expect(result.exitCode).toBe(0);
    expect(result.logins).toEqual([
      ...LOGINS.map((login) => `${login} ${result.givenPath}`),
      ...LOGINS.map((login) => `${login} /usr/local/bin:/usr/bin:/bin`),
      `zsh -lc ${BARE_PATH}`,
    ]);
  });

  test.each([["bash"], ["sh"], ["zsh"]])("names the folder that %s lost", (shell) => {
    // Only the second folder is gone, so the check has to look past the first.
    const result = runCheck(
      "node",
      (directory) => `[ "$name" = ${shell} ] && PATH='${directory}:/usr/bin:/bin'`,
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(`login shell PATH: ${shell} -lc lost /image/tools\n`);
  });

  test("names an interactive login that alone lost a folder", () => {
    const result = runCheck(
      "node",
      (directory) => `[ "$name $1" = "sh -ilc" ] && PATH='${directory}:/usr/bin:/bin'`,
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("login shell PATH: sh -ilc lost /image/tools\n");
  });

  test("says when a folder is lost only without the image's environment", () => {
    // What zsh does when /etc/zsh/zprofile does not read the image's file.
    const result = runCheck("node", () => `[ "$name" = zsh ] && PATH="$inherited"`);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(
      `login shell PATH: zsh -lc without the image environment lost ${result.directory}\n`,
    );
  });

  test("fails when a root login shell has another PATH than before", () => {
    const leaked = `/usr/local/share/npm-global/bin:${BARE_PATH}`;
    const result = runCheck("root", () => `[ "$name" = bash ] && PATH='${leaked}'`);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(
      `login shell PATH: root's bash -lc has PATH ${leaked}, not ${DEBIAN_ROOT_PATH}\n`,
    );
  });

  /**
   * Runs the real smoke against a stand-in `docker` whose container is healthy.
   * As docker does, it hands stdin on only with `exec -i`. A call whose
   * arguments contain `failOn` exits 1. With no such call the smoke stops at the
   * first check that needs a real answer, after the login shells.
   */
  function runSmoke(failOn: string) {
    const directory = temporaryDirectory();
    executable(
      join(directory, "docker"),
      `#!/bin/bash
for user in node root; do
  case "$*" in *" -s -- $user")
    printf '%s\\n' "$*" >>"$STUB_DIR/$user.args"
    case "$*" in "exec -i "*) cat >"$STUB_DIR/$user.stdin" ;; esac
  esac
done
case "$*" in *"$STUB_FAIL_ON"*) exit 1 ;; esac
exit 0
`,
    );
    const result = Bun.spawnSync(
      ["bash", join(repoRoot, "docker/tests/final-image-smoke.sh"), "stub-image"],
      {
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          STUB_DIR: directory,
          STUB_FAIL_ON: failOn,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const saved = (name: string) => {
      const file = join(directory, name);
      return existsSync(file) ? readFileSync(file, "utf8") : undefined;
    };
    return { exitCode: result.exitCode, stderr: result.stderr.toString(), saved };
  }

  test("reaches the container on stdin, for node and for root", () => {
    const result = runSmoke("no call has this argument");
    expect(result.stderr).not.toContain("login shell PATH");
    const check = readFileSync(script, "utf8");
    expect(result.saved("node.stdin")).toBe(check);
    expect(result.saved("root.stdin")).toBe(check);
    expect(result.saved("node.args")).toMatch(/^exec -i -u node \S+ bash -s -- node\n$/);
    // Root starts nothing through the image's PATH, which node can write.
    const [before, after] = result.saved("root.args")!.split(/ork-image-smoke-\S+/);
    expect(before).toBe(`exec -i --env PATH=${BACKEND_ROOT_PATH} -u root `);
    expect(after).toBe(" /bin/bash -s -- root\n");
  });

  test.each([["node"], ["root"]])("stops the smoke when it fails for %s", (user) => {
    const result = runSmoke(` -s -- ${user}`);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(`FAIL: login shell PATH checks failed (${user})\n`);
  });
});
