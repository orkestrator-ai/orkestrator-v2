import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allFlags, formatFlags } from "../../scripts/ci-changes";

test("the changes step reads a real merge diff, preserving unusual filenames", () => {
  const root = join(import.meta.dir, "../..");
  const workflow = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as {
    jobs: { changes: { steps: { id?: string; run?: string }[] } };
  };
  const step = workflow.jobs.changes.steps.find(({ id }) => id === "flags")!.run!;
  const dir = mkdtempSync(join(tmpdir(), "ci-changes-"));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(dir, "empty-git-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  function git(...args: string[]): string {
    const result = Bun.spawnSync(["git", ...args], { cwd: dir, env });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  }

  let runs = 0;
  function flags(event = "pull_request", shell = ""): string {
    const output = join(dir, `flags-${runs++}`);
    const result = Bun.spawnSync(["bash", "-c", shell + step], {
      cwd: dir,
      env: { ...env, EVENT_NAME: event, GITHUB_OUTPUT: output },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return readFileSync(output, "utf8");
  }

  try {
    mkdirSync(join(dir, "scripts"));
    copyFileSync(join(root, "scripts/ci-changes.ts"), join(dir, "scripts/ci-changes.ts"));
    git("init", "--quiet");
    git("add", "scripts/ci-changes.ts");
    git("commit", "--quiet", "-m", "base");
    const base = git("rev-parse", "HEAD");
    const blob = git("rev-parse", "HEAD:scripts/ci-changes.ts");
    expect(flags()).toBe(formatFlags(allFlags()));

    for (const [file, mobile, backend, workspace] of [
      ["docs/README.md", false, false, false],
      ["apps/web/src/café.ts", true, false, true],
      ["apps/web/src/tab\tname.ts", true, false, true],
      ["apps/web/src/line\nbreak.ts", true, false, true],
      ["package.json ", false, true, true],
    ] as const) {
      git("read-tree", base);
      // Writing the index directly also works where these names cannot be checked out.
      git("update-index", "--add", "--cacheinfo", `100644,${blob},${file}`);
      const tree = git("write-tree");
      const head = git("commit-tree", tree, "-p", base, "-m", "topic");
      const merge = git("commit-tree", tree, "-p", base, "-p", head, "-m", "merge");
      git("update-ref", "HEAD", merge);
      expect(flags(), file).toBe(
        formatFlags({
          "worker-context": false,
          "mobile-shell": mobile,
          "claude-windows": false,
          "test-backend": backend,
          "test-workspace": workspace,
        }),
      );
    }
    expect(flags("push")).toBe(formatFlags(allFlags()));
    // A failed diff can write partial output before failing.
    expect(
      flags(
        "pull_request",
        'git() { if [ "$1" = diff ]; then printf "docs/README.md\\0"; return 1; fi; command git "$@"; }\n',
      ),
    ).toBe(formatFlags(allFlags()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
