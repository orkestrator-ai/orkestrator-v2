import { expect } from "bun:test";
import { existsSync, promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { runCommand } from "../shell.js";

/**
 * Stops a real `git worktree prune` when it looks for the lock of one record, having found
 * its folder. It then creates `look.held` and waits for `look.go`. It ends by itself once
 * the scratch folder is gone, or after three minutes.
 */
const SOURCE = `
#ifdef __linux__
#define _GNU_SOURCE
#include <dlfcn.h>
#endif
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void hold(const char *file) {
  char mark[4096];
  const char *suffix = getenv("HOLD_AT");
  size_t length = strlen(file), end = strlen(suffix);
  if (length < end || strcmp(file + length - end, suffix)) return;
  snprintf(mark, sizeof mark, "%s/look.held", getenv("HOLD_DIR"));
  close(open(mark, O_CREAT | O_WRONLY, 0600));
  snprintf(mark, sizeof mark, "%s/look.go", getenv("HOLD_DIR"));
  for (int looks = 0; access(mark, F_OK); looks++) {
    if (looks >= 180000 || access(getenv("HOLD_DIR"), F_OK)) _exit(1);
    usleep(1000);
  }
}

#ifdef __APPLE__
static int held_lstat(const char *file, struct stat *out) { hold(file); return lstat(file, out); }
#define REPLACE(name) \\
  __attribute__((used, section("__DATA,__interpose"))) static struct { \\
    const void *to, *from; \\
  } replace_##name = {(const void *)held_##name, (const void *)name};
REPLACE(lstat)
#else
#define NEXT(type, name) ((type)dlsym(RTLD_NEXT, name))
int lstat(const char *file, struct stat *out) {
  hold(file);
  return NEXT(int (*)(const char *, struct stat *), "lstat")(file, out);
}
int lstat64(const char *file, struct stat64 *out) {
  hold(file);
  return NEXT(int (*)(const char *, struct stat64 *), "lstat64")(file, out);
}
#endif
`;

/** macOS loads no library into the Git that comes with the system. */
const holdable = (file: string | null): file is string =>
  !!file &&
  existsSync(file) &&
  (process.platform === "linux" ||
    (process.platform === "darwin" && !realpathSync(file).startsWith("/usr/bin/")));
const git = [Bun.which("git"), "/opt/homebrew/bin/git", "/usr/local/bin/git"].find(holdable);
/** Needs a C compiler. */
export const canHoldPrune = !!Bun.which("cc") && !!git;

/**
 * Starts the prune in `cwd`, to be held at the record `name`. `scratch` is a folder of its
 * own, which must not exist.
 */
export async function startHeldPrune(scratch: string, cwd: string, name: string) {
  await fs.mkdir(scratch);
  const [source, library] = [path.join(scratch, "hold.c"), path.join(scratch, "hold.so")];
  await fs.writeFile(source, SOURCE);
  const libraries = process.platform === "linux" ? ["-ldl"] : [];
  await runCommand("cc", ["-w", "-shared", "-fPIC", "-o", library, source, ...libraries]);
  const preload = process.platform === "linux" ? "LD_PRELOAD" : "DYLD_INSERT_LIBRARIES";
  const child = Bun.spawn([git!, "worktree", "prune", "-v", "--expire", "now"], {
    cwd,
    env: {
      ...process.env,
      LC_ALL: "C",
      HOLD_DIR: scratch,
      HOLD_AT: `/worktrees/${name}/locked`,
      [preload]: library,
    },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  while (!existsSync(path.join(scratch, "look.held"))) {
    if (child.exitCode !== null)
      throw new Error(`The prune ended early: ${await new Response(child.stderr).text()}`);
    await Bun.sleep(5);
  }
  return {
    child,
    /** Lets it go on. Returns what it has reported, once it is done. */
    finish: async () => {
      await fs.writeFile(path.join(scratch, "look.go"), "");
      const text = await new Response(child.stderr).text();
      expect(await child.exited).toBe(0);
      return text;
    },
  };
}

/** A Git process, which is no prune, that has the folder open until it is told to end. */
export async function startReader(cwd: string, folder: string) {
  const handle = await fs.open(folder, "r");
  const child = Bun.spawn(["git", "cat-file", "--batch-check"], {
    cwd,
    stdio: ["pipe", "pipe", "ignore", handle.fd],
  });
  await handle.close();
  // It has opened the repository, whose files a move is about to take, once it answers.
  child.stdin.write("HEAD\n");
  await child.stdin.flush();
  expect((await child.stdout.getReader().read()).done).toBe(false);
  return {
    child,
    finish: async () => {
      void child.stdin.end();
      expect(await child.exited).toBe(0);
    },
  };
}
