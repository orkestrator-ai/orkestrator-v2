import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
type Job = { permissions?: Record<string, string>; steps?: Step[] };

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
});
