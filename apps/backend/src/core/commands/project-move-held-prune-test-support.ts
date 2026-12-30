import { existsSync, promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { runCommand } from "../shell.js";

/**
 * Stops a real `git worktree prune` at two calls: when it looks for the lock of the
 * record `feature`, having found its folder, and when it begins to delete that record,
 * having judged it dead. At each it creates `<name>.held` and waits for `<name>.go`.
 */
const SOURCE = `
#ifdef __linux__
#define _GNU_SOURCE
#include <dlfcn.h>
#endif
#include <dirent.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void hold(const char *file, const char *suffix, const char *name) {
  char mark[4096];
  size_t length = strlen(file), end = strlen(suffix);
  if (length < end || strcmp(file + length - end, suffix)) return;
  snprintf(mark, sizeof mark, "%s/%s.held", getenv("HOLD_DIR"), name);
  close(open(mark, O_CREAT | O_WRONLY, 0600));
  snprintf(mark, sizeof mark, "%s/%s.go", getenv("HOLD_DIR"), name);
  while (access(mark, F_OK)) usleep(1000);
}
#define LOOK(file) hold(file, "/worktrees/feature/locked", "look")
#define DELETE(file) hold(file, "/worktrees/feature", "delete")

#ifdef __APPLE__
static int held_lstat(const char *file, struct stat *out) { LOOK(file); return lstat(file, out); }
static DIR *held_opendir(const char *file) { DELETE(file); return opendir(file); }
#define REPLACE(name) \\
  __attribute__((used, section("__DATA,__interpose"))) static struct { \\
    const void *to, *from; \\
  } replace_##name = {(const void *)held_##name, (const void *)name};
REPLACE(lstat)
REPLACE(opendir)
#else
#define NEXT(type, name) ((type)dlsym(RTLD_NEXT, name))
int lstat(const char *file, struct stat *out) {
  LOOK(file);
  return NEXT(int (*)(const char *, struct stat *), "lstat")(file, out);
}
int lstat64(const char *file, struct stat64 *out) {
  LOOK(file);
  return NEXT(int (*)(const char *, struct stat64 *), "lstat64")(file, out);
}
DIR *opendir(const char *file) {
  DELETE(file);
  return NEXT(DIR *(*)(const char *), "opendir")(file);
}
#endif
`;

const git = Bun.which("git");
/** Needs a C compiler. macOS loads no library into the Git that comes with the system. */
export const canHoldPrune =
  !!Bun.which("cc") &&
  !!git &&
  (process.platform === "linux" ||
    (process.platform === "darwin" && !realpathSync(git).startsWith("/usr/bin/")));

/** Starts the prune in `cwd`. `scratch` is a folder of its own, which must not exist. */
export async function startHeldPrune(scratch: string, cwd: string) {
  await fs.mkdir(scratch);
  const [source, library] = [path.join(scratch, "hold.c"), path.join(scratch, "hold.so")];
  await fs.writeFile(source, SOURCE);
  const libraries = process.platform === "linux" ? ["-ldl"] : [];
  await runCommand("cc", ["-w", "-shared", "-fPIC", "-o", library, source, ...libraries]);
  const preload = process.platform === "linux" ? "LD_PRELOAD" : "DYLD_INSERT_LIBRARIES";
  const child = Bun.spawn([git!, "worktree", "prune", "-v", "--expire", "now"], {
    cwd,
    env: { ...process.env, LC_ALL: "C", HOLD_DIR: scratch, [preload]: library },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  return {
    child,
    /** Resolves once the prune is stopped there. */
    held: async (at: "look" | "delete") => {
      while (!existsSync(path.join(scratch, `${at}.held`))) {
        if (child.exitCode !== null)
          throw new Error(`The prune ended early: ${await new Response(child.stderr).text()}`);
        await Bun.sleep(5);
      }
    },
    release: (at: "look" | "delete") => fs.writeFile(path.join(scratch, `${at}.go`), ""),
    /** What it has reported, once it is done. */
    report: async () => {
      const text = await new Response(child.stderr).text();
      await child.exited;
      return text;
    },
  };
}
