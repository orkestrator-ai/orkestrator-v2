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
    const run = promote.steps?.map((step) => step.run ?? "").join("\n") ?? "";
    expect(run).toContain("scripts/worker-release-tags.sh newest-release");
    expect(run).toContain(
      'docker buildx imagetools create --tag "$IMAGE:release" "$IMAGE@$DIGEST"',
    );
    expect(run.indexOf("newest-release")).toBeLessThan(run.indexOf(':release"'));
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
    const run = promote.steps?.map((step) => step.run ?? "").join("\n") ?? "";
    expect(run).toContain("scripts/worker-release-tags.sh newest-stable");
    expect(run.indexOf("newest-stable")).toBeLessThan(run.indexOf(':latest"'));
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
