import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
type Job = {
  permissions?: Record<string, string>;
  steps?: Step[];
  concurrency?: { group: string; "cancel-in-progress"?: boolean };
  if?: string;
  env?: Record<string, string>;
};

const workflow = Bun.YAML.parse(
  readFileSync(
    path.resolve(import.meta.dir, "../../.github/workflows/publish-container.yml"),
    "utf8",
  ),
) as { jobs: Record<string, Job> };

describe("image publish workflow", () => {
  const writers = Object.entries(workflow.jobs).filter(
    ([, job]) => job.permissions?.packages === "write",
  );

  test("still has a job that can write packages and checks out the repository", () => {
    expect(writers.some(([, job]) => job.steps?.some(isCheckout))).toBe(true);
  });

  test("no checkout leaves the package-writing token in .git/config", () => {
    for (const [name, job] of writers) {
      for (const step of (job.steps ?? []).filter(isCheckout)) {
        expect({ job: name, persist: step.with?.["persist-credentials"] }).toEqual({
          job: name,
          persist: false,
        });
      }
    }
  });

  test("no later step in those jobs needs the stored credential", () => {
    for (const [, job] of writers) {
      for (const step of job.steps ?? []) {
        expect(step.run ?? "").not.toMatch(/\bgit\s+(push|fetch|pull|clone|ls-remote|submodule)\b/);
      }
    }
  });
});

function isCheckout(step: Step): boolean {
  return step.uses?.startsWith("actions/checkout@") === true;
}

describe("portable worker publishing", () => {
  const worker = Bun.YAML.parse(
    readFileSync(
      path.resolve(import.meta.dir, "../../.github/workflows/publish-worker.yml"),
      "utf8",
    ),
  ) as {
    on: Record<string, unknown>;
    jobs: Record<
      string,
      Job & { needs?: string[]; strategy?: { matrix: { include: { arch: string }[] } } }
    >;
  };
  const build = worker.jobs.build!;
  const publish = worker.jobs.publish!;

  test("publishes only deliberate builds to a separate package", () => {
    expect(Object.keys(worker.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(Object.keys(worker.on.push as object)).toEqual(["tags"]);
    const prepare = worker.jobs.prepare!;
    expect(prepare.permissions?.packages).toBeUndefined();
    expect(
      prepare.steps?.some((step) => step.run?.includes("ghcr.io/${GITHUB_REPOSITORY,,}-worker")),
    ).toBe(true);
    for (const job of Object.values(worker.jobs)) {
      for (const step of job.steps ?? []) {
        if (isCheckout(step)) expect(step.with?.["persist-credentials"]).toBe(false);
        if (step.uses) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
      }
    }
  });

  test("both native builds gate the shared worker tags on the offline smoke test", () => {
    expect(build.strategy?.matrix.include.map(({ arch }) => arch).sort()).toEqual([
      "amd64",
      "arm64",
    ]);
    const steps = build.steps!;
    const image = steps.find((step) => step.uses?.startsWith("docker/build-push-action@"));
    expect(image?.with?.context).toBe("${{ runner.temp }}/worker");
    expect(image?.with?.outputs).toContain("push-by-digest=true");
    expect(image?.with?.tags).toBeUndefined();
    const smoke = steps.findIndex((step) =>
      step.run?.includes('docker/portable/smoke.sh "$IMAGE@$DIGEST"'),
    );
    expect(smoke).toBeGreaterThan(steps.indexOf(image!));
    expect(
      steps.findIndex((step) => step.uses?.startsWith("actions/upload-artifact@")),
    ).toBeGreaterThan(smoke);
    expect(publish.needs).toContain("build");
    expect(publish.steps?.some(isCheckout)).toBe(false);
    expect(publish.steps?.some((step) => step.uses?.startsWith("actions/attest@"))).toBe(true);
  });

  test("the installer tag follows verified releases including prereleases only", () => {
    const promote = worker.jobs["promote-release"]!;
    expect(promote.needs).toEqual(["prepare", "publish"]);
    expect(promote.if).toBe("needs.prepare.outputs.version != ''");
    expect(promote.concurrency).toEqual({
      group: "publish-worker-release",
      "cancel-in-progress": false,
    });
    const run = promote.steps?.flatMap((step) => (step.run ? [step.run.trim()] : [])).join("\n");
    // The decision itself is exercised against a stub registry below.
    expect(run).toBe("bash scripts/worker-release-tags.sh promote release");
    expect(promote.env).toMatchObject({ IMAGE: expect.any(String), DIGEST: expect.any(String) });
  });

  test("a serialized job moves the Beta channel's tag, never for an alpha", () => {
    const promote = worker.jobs["promote-beta"]!;
    expect(promote.needs).toEqual(["prepare", "publish"]);
    expect(promote.concurrency).toEqual({
      group: "publish-worker-beta",
      "cancel-in-progress": false,
    });
    expect(promote.if).toBe(
      "needs.prepare.outputs.version != '' && !contains(needs.prepare.outputs.version, '-alpha')",
    );
    const run = promote.steps?.flatMap((step) => (step.run ? [step.run.trim()] : [])).join("\n");
    expect(run).toBe("bash scripts/worker-release-tags.sh promote beta");
    expect(promote.env).toMatchObject({ IMAGE: expect.any(String), DIGEST: expect.any(String) });
  });

  test("only one serialized job moves latest, after the release's own tags exist", () => {
    for (const step of publish.steps ?? []) expect(step.run ?? "").not.toContain(":latest");
    const promote = worker.jobs["promote-latest"]!;
    expect(promote.needs).toEqual(["prepare", "publish"]);
    // A fixed group, not one per ref: every release's promotion queues on it.
    expect(promote.concurrency).toEqual({
      group: "publish-worker-latest",
      "cancel-in-progress": false,
    });
    expect(promote.if).toContain("!contains(needs.prepare.outputs.version, '-')");
    const run = promote.steps?.flatMap((step) => (step.run ? [step.run.trim()] : [])).join("\n");
    expect(run).toBe("bash scripts/worker-release-tags.sh promote latest");
    const others = Object.entries(worker.jobs).filter(([name]) => name !== "promote-latest");
    for (const [, job] of others)
      for (const step of job.steps ?? []) expect(step.run ?? "").not.toContain(":latest");
  });
});

describe("worker release tag selection", () => {
  const script = path.resolve(import.meta.dir, "../../scripts/worker-release-tags.sh");
  const sha = "a".repeat(40);

  function run(cwd: string, args: string[], env: Record<string, string> = {}) {
    const result = Bun.spawnSync(["bash", script, ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? "", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: result.exitCode, out: result.stdout.toString().trim() };
  }

  function withManifests(version: string, cliVersion: string, body: (dir: string) => void) {
    const dir = mkdtempSync(path.join(tmpdir(), "worker-tags-"));
    try {
      mkdirSync(path.join(dir, "packages/cli"), { recursive: true });
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
      writeFileSync(
        path.join(dir, "packages/cli/package.json"),
        JSON.stringify({ version: cliVersion }),
      );
      body(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const ref = (name: string, event = "push") => ({
    GITHUB_EVENT_NAME: event,
    GITHUB_REF_NAME: name,
    GITHUB_SHA: sha,
  });

  test("release tags yield their version only when both manifests agree", () => {
    withManifests("1.4.2", "1.4.2", (dir) => {
      expect(run(dir, ["version"], ref("1.4.2"))).toEqual({ code: 0, out: "1.4.2" });
      expect(run(dir, ["version"], ref("v1.4.2"))).toEqual({ code: 0, out: "1.4.2" });
      expect(run(dir, ["version"], ref("1.4.3")).code).not.toBe(0);
      for (const bad of ["1.4", "v1.4.2-rc.1", "1.4.2-beta.x", "latest", "1.4.2;id"])
        expect(run(dir, ["version"], ref(bad)).code).not.toBe(0);
    });
    withManifests("2.0.0-beta.1", "2.0.0-beta.1", (dir) => {
      expect(run(dir, ["version"], ref("v2.0.0-beta.1"))).toEqual({ code: 0, out: "2.0.0-beta.1" });
    });
    withManifests("1.4.2", "1.4.1", (dir) => {
      expect(run(dir, ["version"], ref("1.4.2")).code).not.toBe(0);
    });
  });

  test("manual runs and exact worker-test tags publish no version", () => {
    withManifests("1.4.2", "1.4.2", (dir) => {
      expect(run(dir, ["version"], ref("main", "workflow_dispatch"))).toEqual({ code: 0, out: "" });
      expect(run(dir, ["version"], ref(`worker-test-${sha}`))).toEqual({ code: 0, out: "" });
      expect(run(dir, ["version"], ref("worker-test-abc")).code).not.toBe(0);
      expect(run(dir, ["version"], ref(`worker-test-${"b".repeat(40)}`)).code).not.toBe(0);
    });
  });

  test("release selection orders versions numerically and keeps latest stable-only", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "worker-tags-git-"));
    try {
      const git = (...args: string[]) =>
        Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
          cwd: dir,
          stdout: "ignore",
          stderr: "ignore",
        }).exitCode;
      expect(git("init", "-q")).toBe(0);
      expect(run(dir, ["newest-stable"]).out).toBe("");
      expect(run(dir, ["newest-release"]).out).toBe("");
      expect(git("commit", "-q", "--allow-empty", "-m", "x")).toBe(0);
      for (const tag of ["1.2.0", "v1.10.0", "1.9.9", "2.0.0-beta.1", "worker-test-x"])
        expect(git("tag", tag)).toBe(0);
      expect(run(dir, ["newest-stable"])).toEqual({ code: 0, out: "1.10.0" });
      expect(run(dir, ["newest-release"]).out).toBe("2.0.0-beta.1");
      for (const tag of [
        "v2.0.0-beta",
        "2.0.0-alpha.3",
        "2.0.0-beta.10",
        "2.0.0-beta.2",
        "3.0.0-rc",
      ])
        expect(git("tag", tag)).toBe(0);
      expect(run(dir, ["newest-release"]).out).toBe("2.0.0-beta.10");
      expect(git("tag", "v2.0.0")).toBe(0);
      expect(run(dir, ["newest-release"]).out).toBe("2.0.0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("worker tag promotion against a stub registry", () => {
  const script = path.resolve(import.meta.dir, "../../scripts/worker-release-tags.sh");
  const image = "ghcr.io/example/worker";
  const digest = (n: number) => `sha256:${String(n).padStart(64, "0")}`;
  type Run = { code: number | null; out: string; moved: string[] };
  type Registry = {
    promote: (channel: string, version: string, sha: string) => Run;
    publish: (version: string, sha: string) => void;
    breakRegistry: () => void;
  };
  // Answers like `docker buildx imagetools`: a published tag's manifest, a
  // not-found error for any other tag, or a connection error when broken.
  const stub = [
    "#!/bin/sh",
    'stub=$(dirname "$0")',
    'echo "$*" >> "$stub/calls"',
    'case "$1 $2 $3" in',
    '  "buildx imagetools inspect")',
    '    [ ! -f "$stub/broken" ] || { echo "ERROR: connection reset" >&2; exit 1; }',
    "    tag=${4##*:}",
    '    if [ -f "$stub/published/$tag" ]; then',
    '      printf \'{"digest":"%s"}\\n\' "$(cat "$stub/published/$tag")"',
    "      exit 0",
    "    fi",
    '    echo "ERROR: $4: not found" >&2',
    "    exit 1 ;;",
    '  "buildx imagetools create") exit 0 ;;',
    "esac",
    "exit 1",
    "",
  ].join("\n");

  function withRegistry(body: (registry: Registry) => void) {
    const dir = mkdtempSync(path.join(tmpdir(), "worker-promote-"));
    const stubDir = path.join(dir, "stub");
    try {
      const git = (...args: string[]) =>
        Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
          cwd: dir,
          stdout: "ignore",
          stderr: "ignore",
        }).exitCode;
      expect(git("init", "-q")).toBe(0);
      expect(git("commit", "-q", "--allow-empty", "-m", "x")).toBe(0);
      for (const tag of [
        "1.0.0",
        "v1.1.0",
        "1.2.0-beta.1",
        "1.3.0-alpha.1",
        "worker-test-x",
        "3.0.0-rc.1",
      ])
        expect(git("tag", tag)).toBe(0);
      mkdirSync(path.join(stubDir, "published"), { recursive: true });
      writeFileSync(path.join(stubDir, "docker"), stub, { mode: 0o755 });
      body({
        promote(channel, version, sha) {
          writeFileSync(path.join(stubDir, "calls"), "");
          const result = Bun.spawnSync(["bash", script, "promote", channel], {
            cwd: dir,
            env: {
              PATH: `${stubDir}:${process.env.PATH ?? ""}`,
              IMAGE: image,
              VERSION: version,
              DIGEST: sha,
            },
            stdout: "pipe",
            stderr: "pipe",
          });
          const calls = readFileSync(path.join(stubDir, "calls"), "utf8");
          return {
            code: result.exitCode,
            out: result.stdout.toString() + result.stderr.toString(),
            moved: calls.split("\n").filter((line) => line.startsWith("buildx imagetools create")),
          };
        },
        publish(version, sha) {
          writeFileSync(path.join(stubDir, "published", version), sha);
        },
        breakRegistry() {
          writeFileSync(path.join(stubDir, "broken"), "");
        },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const moveTo = (tag: string, sha: string) => [
    `buildx imagetools create --tag ${image}:${tag} ${image}@${sha}`,
  ];

  test("a newer tag that was never published does not hold back promotion", () => {
    withRegistry(({ promote, publish }) => {
      // Only 1.0.0 is published; 1.1.0 and 1.2.0-beta.1 failed to build.
      publish("1.0.0", digest(1));
      let run = promote("release", "1.0.0", digest(1));
      expect(run.code).toBe(0);
      expect(run.out).toContain("Skipping 1.2.0-beta.1");
      expect(run.out).toContain("Skipping 1.1.0");
      expect(run.out).not.toContain("3.0.0");
      expect(run.moved).toEqual(moveTo("release", digest(1)));
      run = promote("latest", "1.0.0", digest(1));
      expect(run.moved).toEqual(moveTo("latest", digest(1)));
      expect(run.out).not.toContain("1.2.0-beta.1");

      // Once the newer stable worker is published, a rerun never moves either tag back.
      publish("1.1.0", digest(2));
      for (const channel of ["release", "latest"]) {
        run = promote(channel, "1.0.0", digest(1));
        expect(run.code).toBe(0);
        expect(run.out).toContain("the newer worker 1.1.0 is already published");
        expect(run.moved).toEqual([]);
      }

      // A published prerelease moves release only, and blocks an older stable rerun.
      publish("1.2.0-beta.1", digest(3));
      run = promote("release", "1.2.0-beta.1", digest(3));
      expect(run.moved).toEqual(moveTo("release", digest(3)));
      run = promote("latest", "1.2.0-beta.1", digest(3));
      expect(run.code).toBe(0);
      expect(run.moved).toEqual([]);
      run = promote("release", "1.1.0", digest(2));
      expect(run.out).toContain("the newer worker 1.2.0-beta.1 is already published");
      expect(run.moved).toEqual([]);
      run = promote("latest", "1.1.0", digest(2));
      expect(run.moved).toEqual(moveTo("latest", digest(2)));
    });
  });

  test("beta takes beta and stable releases, and an alpha neither moves nor blocks it", () => {
    withRegistry(({ promote, publish }) => {
      publish("1.3.0-alpha.1", digest(4));
      let run = promote("beta", "1.3.0-alpha.1", digest(4));
      expect(run.code).toBe(0);
      expect(run.moved).toEqual([]);
      publish("1.1.0", digest(2));
      run = promote("beta", "1.1.0", digest(2));
      expect(run.out).toContain("Skipping 1.2.0-beta.1");
      expect(run.moved).toEqual(moveTo("beta", digest(2)));
      publish("1.2.0-beta.1", digest(3));
      run = promote("beta", "1.2.0-beta.1", digest(3));
      expect(run.moved).toEqual(moveTo("beta", digest(3)));
      run = promote("beta", "1.1.0", digest(2));
      expect(run.out).toContain("the newer worker 1.2.0-beta.1 is already published");
      expect(run.moved).toEqual([]);
    });
  });

  test("a registry error or a mismatched own tag moves nothing", () => {
    withRegistry(({ promote, publish, breakRegistry }) => {
      publish("1.2.0-beta.1", digest(3));
      let run = promote("release", "1.2.0-beta.1", digest(4));
      expect(run.code).not.toBe(0);
      expect(run.moved).toEqual([]);
      run = promote("release", "1.2.0-beta.1", "sha256:bad");
      expect(run.code).not.toBe(0);
      expect(run.moved).toEqual([]);
      breakRegistry();
      run = promote("release", "1.0.0", digest(1));
      expect(run.code).not.toBe(0);
      expect(run.moved).toEqual([]);
    });
  });
});
