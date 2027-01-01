import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import {
  ALL_CHANGE_FLAGS,
  allFlags,
  type ChangeFlag,
  changeFlags,
  SHARD_IGNORED_PATHS,
  type ShardFlag,
} from "../../scripts/ci-changes";
import { gateFailures, parseGateArgs } from "../../scripts/ci-required-jobs";
import { LEG_WORKFLOW, MACOS_CHECKS } from "../../scripts/macos-checks";
import { pruneTurboCache, summaryTaskHashes } from "../../scripts/ci-turbo-cache-prune";
import {
  buildConcurrentGroups,
  GUARD_STAGE_TEST_FILES,
  selectedGroupContention,
  selectedTestGroups,
  TEST_GROUP_KEYS,
} from "../../scripts/test-all";
import { TEST_CONTENTIONS } from "../../scripts/test-tiers";
import { ignoredShardInputs } from "./ci-shard-inputs";

const read = (relativePath: string) =>
  readFileSync(join(import.meta.dir, "..", "..", relativePath), "utf8");

type Workflow = {
  env?: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": string };
  jobs: Record<
    string,
    {
      name: string;
      needs?: string | string[];
      if?: string;
      "runs-on"?: string;
      "timeout-minutes"?: number;
      "continue-on-error"?: string | boolean;
      permissions?: Record<string, string>;
      outputs?: Record<string, string>;
      env?: Record<string, string>;
      strategy?: {
        matrix: {
          runner?: string[];
          browser?: string[];
          include?: {
            shard?: string;
            groups?: string;
            contention?: string;
            name?: string;
            runner?: string;
            "qualify-claude"?: boolean;
            "turbo-cache"?: boolean;
          }[];
        };
      };
      steps?: {
        id?: string;
        name?: string;
        "timeout-minutes"?: number;
        "continue-on-error"?: boolean;
        uses?: string;
        run?: string;
        env?: Record<string, string>;
        if?: string;
        with?: Record<string, string | number>;
      }[];
    }
  >;
};

const repoRoot = join(import.meta.dir, "..", "..");

/** The test's environment without the GitHub Actions variables the gate reads. */
function gateEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  // A non-interactive bash startup script can restore the host's GitHub
  // credentials after the fixture supplies its own token.
  delete env.BASH_ENV;
  for (const key of Object.keys(env)) if (key.startsWith("GITHUB_")) delete env[key];
  return env;
}

const workflow = (name: string) =>
  Bun.YAML.parse(read(`.github/workflows/${name}.yml`)) as Workflow;

/** The jobs that run the aggregate's shards, all with the same steps. */
const SHARD_JOBS = ["test-shard", "test-backend", "test-workspace"] as const;

/** Every flag off except the named ones. */
const onlyFlags = (...on: ChangeFlag[]) =>
  Object.fromEntries(ALL_CHANGE_FLAGS.map((flag) => [flag, on.includes(flag)])) as Record<
    ChangeFlag,
    boolean
  >;

describe("CI workflow contracts", () => {
  test("mobile browser cache keys separate Ubuntu releases and rotate only APT daily", () => {
    const step = workflow("ci").jobs["mobile-shell-browser"]!.steps!.find(
      (step) => step.id === "install-cache-keys",
    )!;
    expect(step.run).toContain("source /etc/os-release");
    // GITHUB_OUTPUT is a real file: Bun may hand the child a socket for
    // stdout, and opening /dev/stdout on a socket fails with ENXIO.
    const outputDir = mkdtempSync(join(tmpdir(), "ci-cache-keys-"));
    let runs = 0;
    const run = (release: string, image: string, day: string) => {
      const outputFile = join(outputDir, `output-${runs++}`);
      const result = Bun.spawnSync(
        [
          "bash",
          "-c",
          'bunx() { printf "Version 1.65.0\\n"; }\ndate() { printf "%s\\n" "$CACHE_DAY"; }\n' +
            step.run!.replace("source /etc/os-release", ""),
        ],
        {
          env: {
            ...process.env,
            ID: "ubuntu",
            VERSION_ID: release,
            RUNNER_ARCH: "X64",
            BROWSER: "webkit",
            ImageVersion: image,
            CACHE_DAY: day,
            GITHUB_OUTPUT: outputFile,
          },
        },
      );
      expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({
        code: 0,
        stderr: "",
      });
      return Object.fromEntries(
        readFileSync(outputFile, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
    };
    try {
      const first = run("24.04", "20261118.1", "2026-11-19");
      const nextImage = run("24.04", "20261119.1", "2026-11-19");
      const nextRelease = run("26.04", "20261119.1", "2026-11-19");
      const nextDay = run("26.04", "20261119.1", "2026-11-20");

      expect(run("24.04", "20261118.1", "2026-11-19")).toEqual(first);
      expect(nextImage["browser-key"]).not.toBe(first["browser-key"]);
      expect(nextImage["browser-key"]).toStartWith(first["browser-prefix"]!);
      expect(nextRelease["browser-key"]).not.toStartWith(first["browser-prefix"]!);
      expect(nextRelease["apt-key"]).not.toStartWith(first["apt-prefix"]!);
      expect(nextDay["browser-key"]).toBe(nextRelease["browser-key"]);
      expect(nextDay["apt-key"]).not.toBe(nextRelease["apt-key"]);
      expect(nextDay["apt-key"]).toStartWith(nextRelease["apt-prefix"]!);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });

  test("mobile shell restores separate caches and exercises the browser before saving it", () => {
    const steps = workflow("ci").jobs["mobile-shell-browser"]!.steps!;
    const browserRestore = steps.find((step) => step.id === "browser-cache");
    const aptRestore = steps.find((step) => step.id === "apt-cache");
    const browserSave = steps.find((step) => step.name === "Save Playwright browser cache")!;
    const aptSave = steps.find((step) => step.name === "Save APT archive cache")!;
    expect(browserRestore?.with).toEqual({
      path: "~/.cache/ms-playwright",
      key: "${{ steps.install-cache-keys.outputs.browser-key }}",
      "restore-keys": "${{ steps.install-cache-keys.outputs.browser-prefix }}",
    });
    expect(aptRestore?.with).toEqual({
      path: "~/.cache/orkestrator-apt-archives",
      key: "${{ steps.install-cache-keys.outputs.apt-key }}",
      "restore-keys": "${{ steps.install-cache-keys.outputs.apt-prefix }}",
    });
    expect(browserSave.with?.path).toBe(browserRestore?.with?.path);
    expect(browserSave.with?.key).toBe(browserRestore?.with?.key);
    expect(aptSave.with?.path).toBe(aptRestore?.with?.path);
    expect(aptSave.with?.key).toBe(aptRestore?.with?.key);
    expect(browserSave.if).toBe("${{ steps.browser-cache.outputs.cache-hit != 'true' }}");
    expect(aptSave.if).toBe("${{ steps.apt-cache.outputs.cache-hit != 'true' }}");
    const smoke = steps.find((step) => step.name === "Test mobile shell input")!;
    expect(smoke).toBeDefined();
    expect(steps.indexOf(browserSave)).toBe(steps.indexOf(smoke) + 1);
  });

  test("each browser job shares one fixture across its component selections", () => {
    const job = workflow("ci").jobs["mobile-shell-browser"]!;
    expect(job.strategy?.matrix.browser).toEqual(["chromium", "webkit"]);
    const steps = job.steps!;
    const builds = steps.filter((step) => step.run?.includes("build-component-fixture.sh"));
    expect(builds).toHaveLength(1);
    const build = builds[0]!;
    expect(build.id).toBe("fixture");
    expect(build["continue-on-error"]).toBeFalsy();
    // The script runs the job's only fixture build, under the logging wrapper.
    expect(build.run).toBe(
      "mise run test:logged -- --name component-fixture -- bash scripts/build-component-fixture.sh",
    );
    expect(steps.filter((step) => step.run?.includes("vite build"))).toEqual([]);
    // The build kept Playwright's 120 s webServer budget when it moved out
    // of Playwright: the wrapper stops a stalled build and reports it, and
    // the step limit backs the wrapper up, well inside the job's limit.
    expect(build.env).toEqual({ ORKESTRATOR_TEST_GROUP_TIMEOUT_MS: "120000" });
    expect(build["timeout-minutes"]).toBeGreaterThan(2);
    expect(build["timeout-minutes"]).toBeLessThan(job["timeout-minutes"]!);
    // Outputs are written last, so a failed or stopped build publishes nothing.
    const script = read("scripts/build-component-fixture.sh");
    expect(script).toContain("set -euo pipefail");
    // The script runs only in CI and in a slow-tier test, so parse it here.
    const parsed = Bun.spawnSync([
      "bash",
      "-n",
      join(repoRoot, "scripts/build-component-fixture.sh"),
    ]);
    expect(parsed.stderr.toString()).toBe("");
    expect(parsed.exitCode).toBe(0);
    expect(script.indexOf("vite build")).toBeLessThan(script.indexOf('>> "$GITHUB_OUTPUT"'));
    expect(script.indexOf('>> "$GITHUB_OUTPUT"')).toBe(script.lastIndexOf('>> "$GITHUB_OUTPUT"'));
    const components = steps.filter((step) =>
      step.run?.includes("--config e2e/playwright.config.ts"),
    );
    expect(steps.indexOf(build)).toBeLessThan(steps.indexOf(components[0]!));
    expect(
      components.map((step) => step.run!.split("--config e2e/playwright.config.ts ")[1]),
    ).toEqual([
      "e2e/MobileAppShellLayout.spec.ts --workers=1",
      "e2e/PipelineFlow.spec.ts e2e/GraphRunFlow.spec.ts --grep 'overview.*scroll position' --workers=1",
      "e2e/GraphRunFlow.spec.ts --grep 'restores keyboard actions' --workers=1",
      "e2e/InspectorTranscriptHide.spec.ts --workers=1",
      "e2e/ToolGroupFold.spec.ts --grep 'crossing the fold threshold|released reader preserves|taken as a transcript opens|automatic folding|1,500-call group opens' --workers=1",
      "e2e/InteractiveArtifact.spec.ts --workers=1",
    ]);
    for (const step of components) {
      expect(step.env).toEqual({
        ORKESTRATOR_E2E_BROWSER: "${{ matrix.browser }}",
        ORKESTRATOR_E2E_FIXTURE_SERVER: "prebuilt",
        ORKESTRATOR_E2E_FIXTURE_OUT_DIR: "${{ steps.fixture.outputs.directory }}",
        ORKESTRATOR_E2E_FIXTURE_DIGEST: "${{ steps.fixture.outputs.digest }}",
      });
      expect(step["continue-on-error"]).toBeFalsy();
    }
    const probe = steps.find((step) =>
      step.run?.includes("playwright.interaction-probe.config.ts"),
    );
    expect(probe?.if).toBe("${{ matrix.browser == 'chromium' }}");
  });

  test("ci supersedes older runs of the same pull request or of main", () => {
    const { concurrency } = workflow("ci");
    // A newer main commit cancels an older main commit's run; the Free plan's
    // 20 concurrent jobs could not keep up with one full run per merge.
    expect(concurrency.group).toBe(
      "ci-${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.ref }}",
    );
    expect(concurrency["cancel-in-progress"]).toBe(true as unknown as string);
  });

  test("draft pull requests run no jobs until they are marked ready", () => {
    for (const name of [
      "ci",
      "validate-bun-runtime",
      "container-live-qualification",
      "native-application-menu",
      "claude-apparmor-qualification",
      "electron-qualification",
    ]) {
      const parsed = Bun.YAML.parse(read(`.github/workflows/${name}.yml`)) as {
        on: { pull_request?: { types?: string[] } };
      } & Workflow;
      expect(parsed.on.pull_request?.types).toContain("ready_for_review");
      for (const [id, job] of Object.entries(parsed.jobs)) {
        // A job that needs another is skipped with it, unless its own
        // condition (such as `!cancelled()`) would run it anyway.
        if (job.needs && !job.if) continue;
        expect({ workflow: name, job: id, if: job.if }).toEqual({
          workflow: name,
          job: id,
          if: expect.stringContaining("!github.event.pull_request.draft"),
        });
      }
    }
  });

  test("validate-bun-runtime runs on packaging inputs and nightly, not on every source change", () => {
    const parsed = Bun.YAML.parse(read(".github/workflows/validate-bun-runtime.yml")) as {
      on: {
        schedule?: { cron: string }[];
        push: { paths: string[] };
        pull_request: { paths: string[] };
      };
    };
    expect(parsed.on.schedule?.length).toBe(1);
    for (const paths of [parsed.on.push.paths, parsed.on.pull_request.paths]) {
      expect(paths).toContain("mise.toml");
      expect(paths).toContain("bun.lock");
      expect(paths).toContain("scripts/download-bun.sh");
      for (const broad of ["apps/backend/**", "apps/desktop/**", "packages/**", "bridges/**"]) {
        expect(paths).not.toContain(broad);
      }
    }
  });

  for (const name of [
    "validate-bun-runtime",
    "container-live-qualification",
    "claude-apparmor-qualification",
    "electron-qualification",
  ]) {
    test(`${name} only coalesces pull request runs`, () => {
      const { concurrency } = workflow(name);
      // A branch-wide group loses pending main runs even with cancellation off.
      // Non-PR events must use a run identity; PRs keep one group per PR.
      expect(concurrency.group).toBe(
        `${name}-` +
          "${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.run_id }}",
      );
      expect(concurrency["cancel-in-progress"]).toBe("${{ github.event_name == 'pull_request' }}");
    });
  }

  test("the fast lint job runs the guard stage, which replaced the separate guard steps", () => {
    const runs = workflow("ci").jobs.oxc!.steps!.flatMap((step) => step.run ?? []);
    // The DOM absence scan, the source guards and the documentation register
    // checks all run in `mise run guards` (scripts/guards.ts).
    expect(runs).toContain("mise run guards");
    for (const file of ["tests/unit/dom-absence-scan.test.ts", ...GUARD_STAGE_TEST_FILES])
      expect(runs.filter((run) => run.includes(file))).toEqual([]);
  });

  test("CI provides every documented required status-check context", () => {
    const document = read("docs/todo/cross-cutting/0030-test-suite-and-ci-health.md");
    const ruleset = JSON.parse(document.match(/```json\s+([\s\S]*?)```/)![1]!) as {
      rules: { parameters?: { required_status_checks?: { context: string }[] } }[];
    };
    const contexts = ruleset.rules.flatMap(
      (rule) => rule.parameters?.required_status_checks?.map((check) => check.context) ?? [],
    );
    expect(contexts.length).toBeGreaterThan(0);
    const jobNames = Object.values(workflow("ci").jobs).map((job) => job.name);
    for (const context of contexts) expect(jobNames).toContain(context);
  });

  test("the test shards together run every aggregate group exactly once", () => {
    const jobs = workflow("ci").jobs;
    const steps = jobs["test-shard"]!.steps!;
    for (const id of SHARD_JOBS) expect(jobs[id]!.steps, id).toEqual(steps);
    const step = steps.find((step) => step.run === "mise run test:full");
    expect(step?.env?.ORKESTRATOR_TEST_GROUPS).toBe("${{ matrix.groups }}");
    expect(step?.env?.ORKESTRATOR_TEST_GROUP_CONTENTION).toBe("${{ matrix.contention }}");
    // Each shard fits the default group deadline; raising it is not the fix.
    expect(step?.env?.ORKESTRATOR_TEST_GROUP_TIMEOUT_MS).toBeUndefined();
    const shards = SHARD_JOBS.flatMap((id) => jobs[id]!.strategy!.matrix.include!);
    // Shard names key the Turbo cache and the uploaded logs.
    expect(new Set(shards.map((entry) => entry.shard)).size).toBe(shards.length);
    // A shard that names no contention class runs both of them.
    const runs = shards.flatMap((entry) => {
      const only = selectedGroupContention({
        ORKESTRATOR_TEST_GROUP_CONTENTION: entry.contention,
      });
      return entry
        .groups!.split(",")
        .flatMap((group) =>
          (only ? [only] : TEST_CONTENTIONS).map((contention) => `${group}:${contention}`),
        );
    });
    expect(runs.sort()).toEqual(
      TEST_GROUP_KEYS.flatMap((group) =>
        TEST_CONTENTIONS.map((contention) => `${group}:${contention}`),
      ).sort(),
    );
    // The paired AppArmor evidence comes from one host.
    expect(shards.filter((entry) => entry["qualify-claude"])).toHaveLength(1);

    // One status for the run, under the planned required-check name, which
    // reports failure rather than going missing when a shard fails.
    const gate = jobs.test!;
    expect(gate.name).toBe("Unit and integration tests");
    for (const id of SHARD_JOBS) expect(gate.needs).toContain(id);
    // A draft skips it (GitHub cannot merge a draft; marking it ready starts a run).
    expect(gate.if).toBe(
      "${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
    );
  });

  test.each([
    ["ci", "worker-context-parity", "ubuntu-24.04-arm"],
    ["macos-check-leg", "preview-worker-parity", "macos-15"],
  ])("%s compares independently installed worker contexts across hosts", (file, id, runner) => {
    const jobs = workflow(file).jobs;
    const baseline = jobs["worker-context"]!;
    const parity = jobs[id]!;
    expect(baseline["runs-on"]).toBe("ubuntu-24.04");
    expect(baseline.outputs?.digest).toBe("${{ steps.context.outputs.digest }}");
    expect(parity.needs).toBe("worker-context");
    expect(parity["runs-on"]).toBe(runner);
    for (const job of [baseline, parity]) {
      expect(job.permissions).toEqual({ contents: "read" });
      const stage = job.steps?.find((step) =>
        step.run?.includes("bun docker/artifact-preview-worker/stage-context.ts"),
      );
      expect(stage?.run).toContain('test "$(bun --version)" = "$(mise current bun)"');
      expect(stage?.run).toContain("bun docker/artifact-preview-worker/context-digest.ts");
    }
    const digest = baseline.steps?.find((step) => step.id === "context");
    expect(digest?.run).toContain('echo "digest=$digest" >> "$GITHUB_OUTPUT"');
    const comparison = parity.steps?.find((step) => step.env?.CONTEXT_DIGEST);
    expect(comparison?.env?.CONTEXT_DIGEST).toBe("${{ needs.worker-context.outputs.digest }}");
    expect(comparison?.run).toContain(
      'test "$(bun docker/artifact-preview-worker/context-digest.ts "${RUNNER_TEMP}/worker-context")" = "$CONTEXT_DIGEST"',
    );
  });

  test("the test job installs every tool a host-gated test needs", () => {
    // These tests skip on a host without the tool, so CI must provide it or
    // they pass vacuously: the CLI completion tests (zsh, fish) and the Claude
    // Linux sandbox qualification (bubblewrap, socat).
    const source = read(".github/workflows/ci.yml");
    const install = source.match(/apt-get install --yes --no-install-recommends ([^\n]+)/);
    expect(install?.[1]?.split(/\s+/)).toEqual(
      expect.arrayContaining(["bubblewrap", "socat", "zsh", "fish"]),
    );
  });

  test("Ubuntu 24.04 qualifies Claude's sandbox on its stock AppArmor policy, then remediated", () => {
    const parsed = Bun.YAML.parse(read(".github/workflows/claude-apparmor-qualification.yml")) as {
      on: { schedule?: { cron: string }[]; pull_request: { paths: string[] } };
    } & Workflow;
    // Runner images change under the job, so it also runs on a schedule.
    expect(parsed.on.schedule?.length).toBe(1);
    for (const path of [
      "apps/backend/src/core/coordinator/providers.ts",
      "bridges/claude-bridge/src/conformance-apparmor-live.test.ts",
      "packages/protocol/src/node/claude-linux-sandbox.ts",
      "packages/toolchain/src/manifest.ts",
    ])
      expect(parsed.on.pull_request.paths).toContain(path);
    const job = parsed.jobs["ubuntu-2404"]!;
    expect(job["runs-on"]).toBe("ubuntu-24.04");
    expect(job.permissions).toEqual({ contents: "read" });
    const steps = job.steps!;
    const index = (match: (step: (typeof steps)[number]) => boolean) => {
      const found = steps.findIndex(match);
      expect(found).toBeGreaterThanOrEqual(0);
      return found;
    };
    const install = index((step) => /apt-get install .*bubblewrap socat/.test(step.run ?? ""));
    const stock = index((step) => step.env?.ORKESTRATOR_CLAUDE_APPARMOR_PHASE === "stock");
    const remediation = index((step) => (step.run ?? "").includes("apparmor_parser --remove"));
    const remediated = index(
      (step) => step.env?.ORKESTRATOR_CLAUDE_APPARMOR_PHASE === "remediated",
    );
    // The stock phase must see the runner's policy before anything changes it.
    expect(install).toBeLessThan(stock);
    expect(stock).toBeLessThan(remediation);
    expect(remediation).toBeLessThan(remediated);
    for (const phase of [steps[stock]!, steps[remediated]!]) {
      expect(phase.run).toContain("./src/conformance-apparmor-live.test.ts --parallel=1");
      // The pinned CLI downloaded by this job, never a host toolchain.
      expect(phase.env?.ORKESTRATOR_POLICY_CLAUDE_PATH).toBe(
        "${{ github.workspace }}/binaries/claude",
      );
      expect(phase.env?.ORKESTRATOR_CLAUDE_APPARMOR_EVIDENCE).toBe(
        "${{ runner.temp }}/claude-apparmor",
      );
    }
    expect(steps.some((step) => step.run === "mise run download:claude")).toBe(true);
  });

  test("the whole Electron suite runs weekly on Linux under Xvfb, with no secrets", () => {
    const source = read(".github/workflows/electron-qualification.yml");
    const parsed = Bun.YAML.parse(source) as {
      on: { schedule?: { cron: string }[]; workflow_dispatch?: unknown };
    } & Workflow;
    // The user's choice (to-do 0031 task 8): weekly on the container live
    // qualification's schedule, and on demand.
    const container = Bun.YAML.parse(
      read(".github/workflows/container-live-qualification.yml"),
    ) as { on: { schedule: { cron: string }[] } };
    expect(parsed.on.schedule).toEqual(container.on.schedule);
    expect("workflow_dispatch" in parsed.on).toBe(true);
    const jobs = Object.values(parsed.jobs);
    expect(jobs.length).toBe(1);
    const job = jobs[0]!;
    expect(job["runs-on"]).toMatch(/^ubuntu-/);
    expect(job.permissions).toEqual({ contents: "read" });
    const steps = job.steps!;
    const suite = steps.findIndex((step) => (step.run ?? "").includes("test:agent:electron"));
    expect(suite).toBeGreaterThanOrEqual(0);
    // The whole suite, not a chosen subset of its specs.
    expect(steps[suite]!.run).toMatch(/mise run test:agent:electron$/);
    // A disposable display, never a Wayland compositor the runner might name.
    expect(steps[suite]!.run).toContain(
      "env -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT xvfb-run -a ",
    );
    const install = steps.findIndex((step) => /apt-get install .*xvfb/.test(step.run ?? ""));
    expect(install).toBeGreaterThanOrEqual(0);
    expect(install).toBeLessThan(suite);
    // What specs in the suite need beyond Electron: a sandbox that can start,
    // Playwright's own Chromium, and the built backend and renderer. Without
    // them every run from the first (2026-11-15) failed the same specs. Without
    // the bridges no agent is available and a startup dialog covers the window.
    for (const need of [
      "kernel.apparmor_restrict_unprivileged_userns=0",
      "bunx playwright install --with-deps chromium",
      "mise run build:bridges",
      "bun run --cwd apps/backend build",
      "bun x turbo run build --filter=@orkestrator/web",
    ]) {
      const step = steps.findIndex((candidate) => (candidate.run ?? "").includes(need));
      expect(step, need).toBeGreaterThanOrEqual(0);
      expect(step, need).toBeLessThan(suite);
    }
    // Credential-free: no secret reaches the job.
    expect(source).not.toContain("secrets.");
  });

  test("only the live PDF step lifts the runner's AppArmor user-namespace restriction", () => {
    const steps = workflow("container-live-qualification").jobs.engine!.steps!;
    const install = steps.findIndex((step) =>
      step.run?.includes("bunx playwright install --with-deps chromium"),
    );
    const pdf = steps.findIndex((step) => step.run?.includes("preview-worker-pdf"));
    expect(install).toBeGreaterThanOrEqual(0);
    expect(pdf).toBeGreaterThan(install);
    const policy = "kernel.apparmor_restrict_unprivileged_userns";
    expect(steps.filter((step) => step.run?.includes(policy))).toEqual([steps[pdf]!]);
    const run = steps[pdf]!.run!;
    expect(run).toContain(`namespace_policy=$(sysctl -n ${policy})`);
    const restore = `trap 'sudo sysctl --write ${policy}="$namespace_policy"' EXIT`;
    expect(run).toContain(restore);
    expect(run.indexOf(restore)).toBeLessThan(run.indexOf(`${policy}=0`));
    expect(run.indexOf(`${policy}=0`)).toBeLessThan(
      run.indexOf("unshare --user --map-root-user true"),
    );
    expect(run.indexOf("unshare --user --map-root-user true")).toBeLessThan(
      run.indexOf("preview-worker-pdf"),
    );
    expect(steps.findIndex((step) => step.name?.includes("Docker daemon restart"))).toBeGreaterThan(
      pdf,
    );
  });

  test("the scheduled live job runs every opt-in live container suite", () => {
    const source = read(".github/workflows/container-live-qualification.yml");
    const suites = readdirSync(join(import.meta.dir, "..", "..", "apps/backend/tests")).filter(
      (name) => /^container-live-.*\.test\.ts$/.test(name),
    );
    expect(suites.length).toBeGreaterThan(0);
    for (const suite of suites) expect(source).toContain(`./tests/${suite} --parallel=1`);
    // The container change signals' live tests and exec-cost numbers need a
    // real Linux Engine too, with the run's own image.
    for (const suite of [
      "claude-state-signal-docker",
      "claude-terminal-failed-turn-docker",
      "container-worktree-signal-docker",
      "tmux-hook-signal-docker",
      // M8: the staged ~/.claude.json allowlist and a real Claude start on it.
      "claude-config-filter-docker",
      // The remote shell's root supervisor adopts and ends real processes.
      "container-remote-shell-docker",
    ])
      expect(source).toContain(`./tests/${suite}.test.ts --parallel=1`);
    expect(source).toContain(
      "ORKESTRATOR_TEST_STATE_SIGNAL_IMAGE: ${{ env.ORKESTRATOR_QUALIFICATION_IMAGE }}",
    );
    // Design export skips without its image variable, so the step must set it.
    expect(source).toContain("./src/core/design/export-container.test.ts --parallel=1");
    expect(source).toContain(
      "ORKESTRATOR_TEST_DOCKER_DESIGN_IMAGE: ${{ env.ORKESTRATOR_QUALIFICATION_IMAGE }}",
    );
    // Review validation's real docker exec -i launch skips without its image.
    expect(source).toContain(
      "./src/core/review/validation-worker.docker-live.test.ts --parallel=1",
    );
    expect(source).toContain(
      "ORKESTRATOR_TEST_DOCKER_IMAGE: ${{ env.ORKESTRATOR_QUALIFICATION_IMAGE }}",
    );
    expect(source).toContain("apps/backend/scripts/container-exec-cost.ts --image");
    // The preview worker under its seccomp profile on a real runc: the live
    // case skips without the image, so the step refuses to run without it.
    expect(source).toContain("bash docker/artifact-preview-worker/build.sh");
    expect(source).toContain(
      'docker image inspect "$ORKESTRATOR_ARTIFACT_PREVIEW_IMAGE" > /dev/null && mise run test:logged',
    );
    expect(source).toContain(
      "./src/core/transcript-artifacts/preview-container.test.ts --parallel=1",
    );
    // Without the gate every live test skips and the job passes vacuously.
    expect(source).toContain('RUN_LIVE_DOCKER_TESTS: "1"');
    // GitHub's ranges come from one authenticated fetch, not every suite's own
    // unauthenticated one (a spent quota fails restricted firewalls closed).
    expect(source).toContain("apps/backend/scripts/github-ranges-seed.ts");
    expect(source).toContain('ORKESTRATOR_LIVE_GITHUB_RANGES_SEED=${seed}" >> "$GITHUB_ENV"');
    const parsed = Bun.YAML.parse(source) as Workflow;
    const unseeded = parsed.jobs.engine?.steps?.find(
      (step) => step.name === "Live firewall without workflow seed",
    );
    expect(unseeded?.env?.ORKESTRATOR_LIVE_GITHUB_RANGES_SEED).toBe("");
    // The backend's own fetch authenticates on this step only (#2544).
    expect(unseeded?.env?.ORKESTRATOR_QUALIFICATION_GITHUB_META_TOKEN).toBe("${{ github.token }}");
    expect(
      (parsed.jobs.engine?.steps ?? []).filter(
        (step) => step.env?.ORKESTRATOR_QUALIFICATION_GITHUB_META_TOKEN !== undefined,
      ),
    ).toHaveLength(1);
    expect(parsed.jobs.engine?.env?.ORKESTRATOR_QUALIFICATION_GITHUB_META_TOKEN).toBeUndefined();
    expect(unseeded?.run).toContain("./tests/container-live-firewall.test.ts --parallel=1");
    expect(unseeded?.run).toContain(
      "--test-name-pattern 'restricted boot fetches GitHub ranges without a workflow seed'",
    );
    expect(source).not.toContain("orkestrator-v2:latest");
  });
});

/** The five narrow job runs (efficiency plan item 2007, finding V-4) and their flags. */
const NARROW_JOBS: Record<string, ChangeFlag> = {
  "worker-context": "worker-context",
  "mobile-shell-browser": "mobile-shell",
  "claude-hook-only-windows": "claude-windows",
};
/** The test shards a pull request can skip. */
const GATED_SHARDS: Record<string, ShardFlag> = {
  "test-backend": "test-backend",
  "test-workspace": "test-workspace",
};
const LOCK_HASH = "${{ hashFiles('bun.lock', 'bridges/claude-bridge/bun.lock') }}";

describe("package sources on hosted runners", () => {
  const LIMIT = "bash scripts/ci-ubuntu-apt-sources.sh";
  const script = join(repoRoot, "scripts/ci-ubuntu-apt-sources.sh");
  // The same script from the workflow's own commit, for a job that checks out
  // another ref, which may not contain it.
  const FETCH =
    'git show "$GITHUB_SHA:scripts/ci-ubuntu-apt-sources.sh" > "$RUNNER_TEMP/ci-ubuntu-apt-sources.sh"';
  const LIMIT_FROM_COMMIT = 'bash "$RUNNER_TEMP/ci-ubuntu-apt-sources.sh"';
  // `apt` or `apt-get` as a word anywhere on a line, so not `apt-cache`, a path
  // or `apt-key=`.
  const USES_APT =
    /(?<![\w./-])(?:\/usr\/bin\/)?apt(?:-get)?(?=\s|$)|playwright install(?:-deps|.*--with-deps)/;
  // A whole `docker run` or `docker exec` command with its quoted arguments:
  // what it runs uses the container's sources, not the runner's.
  const IN_CONTAINER =
    /(?<=(?:^|[;&|(!]|\b(?:sudo|if|then|do|else))[ \t]*)docker (?:run|exec)\b(?:[^'"\n\\;&|]|\\.|"(?:[^"\\]|\\[\s\S])*"|'[^']*')*/gm;
  const WHY =
    `run \`${LIMIT}\` before this step's first APT use, or in a job that checks out another ref ` +
    `\`${FETCH}\` and \`${LIMIT_FROM_COMMIT}\`: without it, an outage of a ` +
    "third-party source on the runner image stops the job before its tests";

  /** The lines the runner's own shell runs, without comments and with continuations joined. */
  const runnerLines = (run: string) =>
    run
      .replace(/^[ \t]*#.*$/gm, "")
      .replace(/\\\n[ \t]*/g, " ")
      .replace(IN_CONTAINER, "")
      .split("\n")
      .filter((line) => line.trim() !== "");

  const indent = (line: string) => line.search(/\S/);

  /** Whether each APT use in `run` follows a limiter that always runs before it. */
  function aptUse(run: string, otherRef: boolean): { used: boolean; limited: boolean } {
    const lines = runnerLines(run);
    const isLimiter = (line: string, index: number) =>
      (!otherRef && line.trim() === LIMIT) ||
      (line.trim() === LIMIT_FROM_COMMIT && lines[index - 1]?.trim() === FETCH);
    let used = false;
    let limited = true;
    // The indentation of the limiter in force. A line indented less has left
    // the branch the limiter is in, so it no longer counts.
    let limiter = Infinity;
    for (const [index, line] of lines.entries()) {
      if (indent(line) < limiter) limiter = Infinity;
      if (isLimiter(line, index)) limiter = Math.min(limiter, indent(line));
      if (!USES_APT.test(line)) continue;
      used = true;
      if (limiter === Infinity) limited = false;
    }
    return { used, limited };
  }

  /** The steps that use APT before limiting it to Ubuntu's sources. */
  function unprotected(file: string, parsed: Workflow): { users: string[]; missing: string[] } {
    const users: string[] = [];
    const missing: string[] = [];
    for (const [job, { steps = [] }] of Object.entries(parsed.jobs)) {
      const otherRef = steps.some(
        (step) => step.uses?.startsWith("actions/checkout@") && step.with?.ref !== undefined,
      );
      for (const step of steps) {
        const { used, limited } = aptUse(step.run ?? "", otherRef);
        if (!used) continue;
        const name = `${file} > ${job} > ${step.name}`;
        users.push(name);
        if (!limited) missing.push(name);
      }
    }
    return { users, missing };
  }

  const files = readdirSync(join(repoRoot, ".github/workflows")).filter((file) =>
    /\.ya?ml$/.test(file),
  );

  test("every step that installs Ubuntu packages first drops the image's third-party sources", () => {
    const found = files.map((file) =>
      unprotected(file, Bun.YAML.parse(read(`.github/workflows/${file}`)) as Workflow),
    );
    expect(
      found.flatMap(({ missing }) => missing),
      WHY,
    ).toEqual([]);
    // Not vacuous: the scan sees plain updates and Playwright's own.
    expect(found.flatMap(({ users }) => users)).toEqual(
      expect.arrayContaining([
        "ci.yml > mobile-shell-browser > Install browser",
        "electron-qualification.yml > linux > Install isolated Linux desktop tools",
        "smoke-npm-package.yml > smoke > Install the pinned Playwright Chromium",
        "validate-bun-runtime.yml > bundled-bun > Install and validate the unpacked Linux application",
      ]),
    );
  });

  test("the scan names a step whose protection is removed or comes too late", () => {
    const source = read(".github/workflows/ci.yml");
    const scan = (text: string) => unprotected("ci.yml", Bun.YAML.parse(text) as Workflow).missing;
    expect(scan(source)).toEqual([]);
    const browser = "ci.yml > mobile-shell-browser > Install browser";
    const line = `          ${LIMIT}\n`;
    expect(scan(source.replace(line, ""))).toEqual([browser]);
    const install = "          bunx playwright install --with-deps ${{ matrix.browser }}\n";
    expect(scan(source.replace(line, "").replace(install, install + line))).toEqual([browser]);
  });

  const UPDATE = "sudo apt-get update";
  const CONTAINER =
    "docker run --rm \\\n  ubuntu:24.04 sh -c '\n    apt-get update &&\n    true\n  '";
  test.each<[string, string, { used: boolean; limited: boolean }]>([
    ["a plain command", "apt-get update", { used: true, limited: false }],
    ["a chained command", `true && ${UPDATE}`, { used: true, limited: false }],
    ["a command on a continued line", "sudo \\\n  apt-get update", { used: true, limited: false }],
    ["a command in a nested shell", `bash -c "${UPDATE}"`, { used: true, limited: false }],
    ["a plain command after the script", `${LIMIT}\napt update`, { used: true, limited: true }],
    ["the script chained", `false && ${LIMIT}\n${UPDATE}`, { used: true, limited: false }],
    [
      "the script only in an earlier branch",
      `if true; then\n  ${LIMIT}\n  ${UPDATE}\nfi\n${UPDATE}`,
      { used: true, limited: false },
    ],
    [
      "the script only in the other branch",
      `if true; then\n  ${LIMIT}\nelse\n  ${UPDATE}\nfi`,
      { used: true, limited: false },
    ],
    [
      "the script before a branch",
      `${LIMIT}\nif true; then\n  ${UPDATE}\nfi\n${UPDATE}`,
      { used: true, limited: true },
    ],
    ["a command inside a container", CONTAINER, { used: false, limited: true }],
    ["a command after a container", `${CONTAINER} && ${UPDATE}`, { used: true, limited: false }],
    [
      "names that only contain apt",
      "# apt-get update\napt-cache dumpavail\nls /etc/apt /var/cache/apt/archives\necho apt-key=1",
      { used: false, limited: true },
    ],
  ])("the scan reads %s", (_name, run, expected) => {
    expect(aptUse(run, false)).toEqual(expected);
  });

  test("a job that checks out another ref takes the script from the workflow's commit", () => {
    const used = (run: string, otherRef: boolean) => aptUse(`${run}\n${UPDATE}`, otherRef).limited;
    expect(used(LIMIT, false)).toBe(true);
    expect(used(LIMIT, true)).toBe(false);
    expect(used(`${FETCH}\n${LIMIT_FROM_COMMIT}`, true)).toBe(true);
    // Nothing put the script there.
    expect(used(LIMIT_FROM_COMMIT, true)).toBe(false);
  });

  /** Runs `command` with `sudo` and the other named tools replaced by stubs in a temporary PATH. */
  function runStubbed(
    dir: string,
    command: string[],
    stubs: Record<string, string>,
    env: Record<string, string> = {},
  ) {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    for (const [name, body] of Object.entries(stubs))
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    return Bun.spawnSync(command, {
      cwd: dir,
      env: { ...gateEnv(), PATH: `${bin}:${process.env.PATH}`, HOME: dir, ...env },
    });
  }

  const HOSTED = { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" };
  const LIMITED = "apt.conf.d/99orkestrator-ci-ubuntu-sources";

  test.each([
    ["a hosted runner", HOSTED, "Types: deb\nURIs: http://archive.ubuntu.com/ubuntu/\n", 0],
    ["a self-hosted runner", { ...HOSTED, RUNNER_ENVIRONMENT: "self-hosted" }, "URIs: x\n", 1],
    ["a developer's machine", { RUNNER_ENVIRONMENT: "" }, "URIs: x\n", 1],
    ["an image without Ubuntu's source file", HOSTED, null, 1],
    ["a source file with no source", HOSTED, "# moved\nURIs:\n", 1],
  ] as const)("the script on %s", (_name, env, sources, exitCode) => {
    const dir = mkdtempSync(join(tmpdir(), "ci-apt-sources-"));
    try {
      const apt = join(dir, "apt");
      mkdirSync(join(apt, "sources.list.d"), { recursive: true });
      mkdirSync(join(apt, "apt.conf.d"));
      const file = join(apt, "sources.list.d/ubuntu.sources");
      if (sources !== null) writeFileSync(file, sources);
      const result = runStubbed(dir, ["bash", script, apt], { sudo: 'exec "$@"' }, env);
      expect(result.exitCode).toBe(exitCode);
      if (exitCode === 0)
        expect(readFileSync(join(apt, LIMITED), "utf8")).toBe(
          `Dir::Etc::sourcelist "${file}";\nDir::Etc::sourceparts "-";\n`,
        );
      else {
        expect(readdirSync(join(apt, "apt.conf.d"))).toEqual([]);
        expect(result.stdout.toString() + result.stderr.toString()).toMatch(
          env === HOSTED ? /::error .*names no package source/ : /outside a GitHub-hosted runner/,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ["with cached packages", true, 0],
    ["without cached packages", false, 0],
    ["with cached packages and an Ubuntu source down", true, 100],
    ["without cached packages and an Ubuntu source down", false, 100],
  ] as const)("the browser install %s checks the lists strictly first", (_name, cached, status) => {
    const step = workflow("ci").jobs["mobile-shell-browser"]!.steps!.find(
      (candidate) => candidate.name === "Install browser",
    )!;
    const dir = mkdtempSync(join(tmpdir(), "ci-browser-install-"));
    try {
      const cache = join(dir, ".cache/orkestrator-apt-archives");
      mkdirSync(cache, { recursive: true });
      if (cached)
        for (const name of ["a_1_all.deb", "rejected_1_all.deb"])
          writeFileSync(join(cache, name), "cached");
      const log = join(dir, "calls.log");
      writeFileSync(log, "");
      const record = `printf '%s\\n' "\${0##*/} $*" >> "$CALLS"`;
      // The stubs touch nothing outside `dir`. `bash` stands for the script
      // tested above, and the archive directory is redirected.
      const run = step
        .run!.replaceAll("/var/cache/apt/archives", join(dir, "archives"))
        .replace("${{ matrix.browser }}", "webkit");
      mkdirSync(join(dir, "archives"));
      const result = runStubbed(
        dir,
        [Bun.which("bash")!, "-c", run],
        {
          bash: record,
          sudo: `${record}\n[[ "$1" != tee ]] || cat >/dev/null\n[[ "$*" != *" update" ]] || exit ${status}`,
          "apt-cache": record,
          // The check passes one archive and rejects the other.
          bun: `cat >/dev/null\n${record}\ncp "$2"/a_1_all.deb "$3"/`,
          bunx: record,
        },
        { CALLS: log },
      );
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(status);
      const calls = readFileSync(log, "utf8").trim().split("\n");
      const order = [
        "bash scripts/ci-ubuntu-apt-sources.sh",
        "sudo tee ",
        "sudo apt-get -o APT::Update::Error-Mode=any update",
        ...(status
          ? []
          : [
              ...(cached ? ["bun scripts/stage-playwright-apt-archives.ts", "sudo install "] : []),
              "bunx playwright install --with-deps webkit",
              "sudo apt-get autoclean",
            ]),
      ];
      // `apt-cache` runs beside the stage script in a pipe, in either order.
      const seen = calls.filter((call) => !call.startsWith("apt-cache"));
      expect(seen.map((call, index) => call.slice(0, order[index]?.length))).toEqual(order);
      // Only archives that passed the check reach APT, never the cache itself.
      const staged = seen.find((call) => call.startsWith("bun "))?.split(" ");
      if (staged) {
        const [, , from, verified] = staged;
        expect(from).toBe(cache);
        expect(verified).not.toBe(cache);
        expect(seen.filter((call) => call.startsWith("sudo install "))).toEqual([
          `sudo install -m 0644 -t ${join(dir, "archives")}/ -- ${verified}/a_1_all.deb`,
        ]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CI path gating (efficiency item 2007, V-4)", () => {
  const jobs = workflow("ci").jobs;

  test("the changes job publishes one output per path flag from its flags step", () => {
    const changes = jobs.changes!;
    expect(changes.needs).toBeUndefined();
    expect(changes.outputs).toEqual(
      Object.fromEntries(
        ALL_CHANGE_FLAGS.map((flag) => [flag, `\${{ steps.flags.outputs.${flag} }}`]),
      ),
    );
    const checkout = changes.steps!.find((step) => step.uses?.startsWith("actions/checkout@"));
    // The merge commit and its base parent are all the diff needs.
    expect(checkout?.with?.["fetch-depth"]).toBe(2);
    const flags = changes.steps!.find((step) => step.id === "flags")!;
    expect(flags.run).toContain("git diff --name-only -z --no-renames HEAD^1 HEAD");
    expect(flags.run).toContain("bun scripts/ci-changes.ts --all");
  });

  test("each of the five narrow job runs is gated on its own flag", () => {
    let runs = 0;
    for (const [id, flag] of Object.entries(NARROW_JOBS)) {
      const job = jobs[id]!;
      expect(job.needs).toBe("changes");
      expect(job.if).toBe(
        "${{ (github.event_name != 'pull_request' || !github.event.pull_request.draft) && " +
          `needs.changes.outputs.${flag} == 'true' }}`,
      );
      runs += job.strategy?.matrix.browser?.length ?? 1;
    }
    // Parity needs the context it compares, so it is skipped with it.
    const parity = jobs["worker-context-parity"]!;
    expect(parity.needs).toBe("worker-context");
    expect(parity.if).toBeUndefined();
    runs += 1;
    expect(runs).toBe(5);
    for (const [id, flag] of Object.entries(GATED_SHARDS)) {
      expect({ id, needs: jobs[id]!.needs, if: jobs[id]!.if }).toEqual({
        id,
        needs: "changes",
        if:
          "${{ (github.event_name != 'pull_request' || !github.event.pull_request.draft) && " +
          `needs.changes.outputs.${flag} == 'true' }}`,
      });
    }
    // Lint, typecheck and the root and bridge shard run on every change.
    for (const id of ["oxc", "typecheck", "test-shard"]) {
      expect({ id, needs: jobs[id]!.needs, if: jobs[id]!.if }).toEqual({
        id,
        needs: undefined,
        if: "${{ github.event_name != 'pull_request' || !github.event.pull_request.draft }}",
      });
    }
  });

  test("the required gate needs every job and has no path condition", () => {
    const gate = jobs.test!;
    const others = Object.keys(jobs).filter((id) => id !== "test");
    expect([...(gate.needs as string[])].sort()).toEqual(others.sort());
    expect(gate.if).toBe(
      "${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
    );
    expect(gate.if).not.toContain("needs.");
    expect(gate.if).not.toContain("changes");
  });

  test("the gate passes a job only when it succeeded or its path flag skipped it", () => {
    const step = jobs.test!.steps!.find((candidate) => candidate.env?.NEEDS)!;
    expect(step.env?.NEEDS).toBe("${{ toJSON(needs) }}");
    type Needs = Record<string, { result: string; outputs: Record<string, string> }>;
    const docsOnly = (): Needs => {
      const needs: Needs = {
        changes: { result: "success", outputs: formatFlagsRecord(changeFlags(["docs/README.md"])) },
      };
      for (const id of Object.keys(jobs).filter((id) => id !== "test" && id !== "changes")) {
        const skipped = id in NARROW_JOBS || id in GATED_SHARDS || id === "worker-context-parity";
        needs[id] = { result: skipped ? "skipped" : "success", outputs: {} };
      }
      return needs;
    };
    const run = (needs: Needs) =>
      Bun.spawnSync(["bash", "-c", step.run!], {
        cwd: repoRoot,
        env: { ...gateEnv(), NEEDS: JSON.stringify(needs) },
      });

    // A documentation-only pull request: the gated jobs are skipped, gate green.
    const passing = run(docsOnly());
    expect({ code: passing.exitCode, stderr: passing.stderr.toString() }).toEqual({
      code: 0,
      stderr: "",
    });
    // A narrow job skipped although its flag asked for it (its needs failed).
    const unexpected = docsOnly();
    unexpected.changes!.outputs["mobile-shell"] = "true";
    expect(run(unexpected).exitCode).toBe(1);
    // Lint, typecheck and the ungated shard are never skippable, nor is a
    // gated shard whose flag asked for it.
    for (const id of ["oxc", "typecheck", "test-shard", "changes", ...Object.keys(GATED_SHARDS)]) {
      for (const result of ["failure", "skipped", "cancelled"]) {
        const needs = docsOnly();
        const flag = GATED_SHARDS[id];
        if (flag) needs.changes!.outputs[flag] = "true";
        needs[id]!.result = result;
        const failed = run(needs);
        expect({ id, result, code: failed.exitCode }).toEqual({ id, result, code: 1 });
        expect(failed.stderr.toString()).toContain(`${id}: ${result}`);
      }
    }
    // A narrow job that ran and failed fails the gate.
    const narrowFailure = docsOnly();
    narrowFailure.changes!.outputs["claude-windows"] = "true";
    narrowFailure["claude-hook-only-windows"]!.result = "failure";
    expect(run(narrowFailure).exitCode).toBe(1);
    expect(run({}).exitCode).toBe(1);
  });

  test("path flags skip the narrow jobs for documentation and run them for their inputs", () => {
    expect(changeFlags(["docs/README.md", "docs/todo/0000-index.md", "DESIGN.md"])).toEqual(
      onlyFlags(),
    );
    // A web test reads the root AGENTS.md; no suite reads a nested one.
    expect(changeFlags(["AGENTS.md"])).toEqual(onlyFlags("test-workspace"));
    expect(changeFlags(["bridges/AGENTS.md"])).toEqual(onlyFlags());
    // Backend or bridge-only changes outside the narrow inputs skip them too.
    expect(
      changeFlags(["apps/backend/src/core/index.ts", "bridges/codex-bridge/src/index.ts"]),
    ).toEqual(onlyFlags("test-backend", "test-workspace"));
    expect(changeFlags(["docker/artifact-preview-worker/build.sh"])["worker-context"]).toBe(true);
    expect(
      changeFlags(["apps/backend/src/core/transcript-artifacts/preview-jobs.ts"])["worker-context"],
    ).toBe(true);
    expect(changeFlags(["e2e/MobileAppShellLayout.spec.ts"])["mobile-shell"]).toBe(true);
    for (const script of ["build-component-fixture.sh", "ci-ubuntu-apt-sources.sh"])
      expect(changeFlags([`scripts/${script}`])).toEqual(
        onlyFlags("mobile-shell", "test-backend", "test-workspace"),
      );
    expect(changeFlags(["apps/backend/src/core/permission-rules/request-detail.ts"])).toEqual(
      onlyFlags("mobile-shell", "test-backend", "test-workspace"),
    );
    expect(changeFlags(["packages/protocol/src/index.ts"])).toEqual(allFlags());
    expect(changeFlags(["bridges/claude-bridge/src/index.ts"])["claude-windows"]).toBe(true);
    expect(changeFlags(["tests/setup-node.ts"])["claude-windows"]).toBe(true);
    // Only the top-level test preloads, not every root test.
    expect(changeFlags(["tests/unit/ci-workflows.test.ts"])["claude-windows"]).toBe(false);
    // Toolchain, lockfile and CI changes run everything.
    for (const shared of [
      "bun.lock",
      "mise.toml",
      ".github/workflows/ci.yml",
      "scripts/ci-changes.ts",
    ])
      expect({ shared, flags: changeFlags([shared]) }).toEqual({ shared, flags: allFlags() });
  });

  test("patched-dependency guard changes run the jobs that use the test runner", () => {
    expect(changeFlags(["tests/source-guards/patched-dependencies.ts"])).toEqual(
      onlyFlags("mobile-shell", "claude-windows", "test-backend", "test-workspace"),
    );
  });

  test("a gated shard is skipped only when every changed path is known not to reach it", () => {
    const shards = (...files: string[]) => {
      const flags = changeFlags(files);
      return (Object.keys(SHARD_IGNORED_PATHS) as ShardFlag[]).filter((flag) => flags[flag]);
    };
    expect(shards("docs/todo/0000-index.md", "tests/unit/ci-workflows.test.ts")).toEqual([]);
    expect(shards("apps/web/src/App.tsx", "docs/todo/0000-index.md")).toEqual(["test-workspace"]);
    expect(shards("apps/web-public/src/LandingPage.tsx")).toEqual(["test-workspace"]);
    // The workspace packages import the backend, and the backend the others.
    for (const file of [
      "apps/backend/src/main.ts",
      "apps/desktop/electron/ipc.ts",
      "packages/cli/src/index.ts",
      "bridges/pi-bridge/src/models.ts",
      "docker/Dockerfile",
      "tests/setup.ts",
      "a-new-directory/file.ts",
    ])
      expect({ file, shards: shards(file) }).toEqual({
        file,
        shards: ["test-backend", "test-workspace"],
      });
    // Loaded by a backend fixture through a web module's `@/` import.
    expect(ignoredShardInputs("test-backend").has("apps/web/src/lib/data-saving-policy.ts")).toBe(
      true,
    );
    expect(shards("apps/web/src/lib/data-saving-policy.ts")).toEqual([
      "test-backend",
      "test-workspace",
    ]);
    // One path that may reach a shard outweighs any number that cannot.
    expect(shards("docs/a.md", "docs/b.md", "apps/web/src/App.tsx", "docker/Dockerfile")).toEqual([
      "test-backend",
      "test-workspace",
    ]);
    // An empty list is not evidence that nothing changed.
    expect(shards()).toEqual(["test-backend", "test-workspace"]);
  });

  test.each(Object.keys(SHARD_IGNORED_PATHS) as ShardFlag[])(
    "%s runs for every file its sources import or read from an ignored tree",
    (flag) => {
      const inputs = ignoredShardInputs(flag);
      // Not vacuous: each shard has known inputs in an ignored tree.
      expect([...inputs.keys()]).toContain(
        flag === "test-backend"
          ? "apps/web/src/lib/terminal-osc52.ts"
          : "docs/development/releasing.md",
      );
      const missed = [...inputs]
        .filter(([file]) => !changeFlags([file])[flag])
        .map(([file, reader]) => `${file} (named by ${reader})`);
      expect(missed, `add these to SHARD_IGNORED_PATHS["${flag}"].except`).toEqual([]);
      // An exception nothing reads any more only costs runs, but is stale.
      const stale = SHARD_IGNORED_PATHS[flag].except.filter(
        (pattern) => ![...inputs.keys()].some((file) => new Bun.Glob(pattern).match(file)),
      );
      expect(stale).toEqual([]);
    },
  );

  test.each([
    [
      "worker-context",
      [
        "docker/artifact-preview-worker/stage-context.ts",
        "docker/artifact-preview-worker/context-digest.ts",
        "apps/backend/src/core/transcript-artifacts/dependency-manifest.ts",
        "apps/backend/src/core/transcript-artifacts/preview-worker-entry.ts",
      ],
    ],
    [
      "mobile-shell",
      [
        "scripts/run-logged.ts",
        "scripts/stage-playwright-apt-archives.ts",
        "e2e/playwright.config.ts",
        "e2e/fixture-server-setup.ts",
        "apps/web/vite.fixture.config.ts",
        "e2e/fixture/browser-entry.ts",
      ],
    ],
    [
      "claude-windows",
      [
        "scripts/run-logged.ts",
        "tests/setup-node.ts",
        "bridges/claude-bridge/src/conformance-coordinator-sandbox-live.test.ts",
      ],
    ],
  ] as const)("%s runs for each local import of its entry points", (flag, entryPoints) => {
    const root = join(import.meta.dir, "..", "..");
    const ts = new Bun.Transpiler({ loader: "ts" });
    const tsx = new Bun.Transpiler({ loader: "tsx" });
    const seen = new Set<string>();
    function checkInputs(file: string): void {
      if (seen.has(file)) return;
      seen.add(file);
      expect(changeFlags([file])[flag], file).toBe(true);
      if (!/\.[cm]?tsx?$/.test(file)) return;
      for (const { path } of (file.endsWith(".tsx") ? tsx : ts).scanImports(read(file))) {
        if (!path.startsWith(".")) continue;
        const resolved = Bun.resolveSync(path, join(root, dirname(file)));
        checkInputs(relative(root, resolved).split(sep).join("/"));
      }
    }
    for (const file of entryPoints) checkInputs(file);
  });
});

function formatFlagsRecord(flags: Record<string, boolean>): Record<string, string> {
  return Object.fromEntries(Object.entries(flags).map(([flag, value]) => [flag, String(value)]));
}

describe("CI caches (efficiency item 2007, V-3)", () => {
  const jobs = workflow("ci").jobs;
  const turboKey = (scope: string) =>
    `turbo-v1-\${{ runner.os }}-\${{ runner.arch }}-${scope}-${LOCK_HASH}`;

  test("each Bun restore has a total deadline and the frozen install still runs on failure", () => {
    const key = `bun-install-v1-\${{ runner.os }}-\${{ runner.arch }}-${LOCK_HASH}`;
    for (const [job, config] of Object.entries(jobs)) {
      if (job === "changes" || job === "test") continue;

      const steps = config.steps!;
      const resolve = steps.findIndex((step) => step.id === "bun-cache");
      expect({ job, resolvesCacheDir: resolve >= 0 }).toEqual({ job, resolvesCacheDir: true });
      const [cacheDir, restore, install, save] = steps.slice(resolve, resolve + 4);
      expect(cacheDir?.run).toContain('dir="$(bun pm cache)"');
      expect(restore).toMatchObject({
        id: "bun-cache-restore",
        "timeout-minutes": 2,
        "continue-on-error": true,
      });
      expect(restore?.uses).toStartWith("actions/cache/restore@");
      expect(restore?.with).toEqual({ path: "${{ steps.bun-cache.outputs.dir }}", key });
      expect(restore?.if).toBeUndefined();
      expect(restore?.["timeout-minutes"]).toBeLessThanOrEqual(config["timeout-minutes"]! / 2);
      expect(install?.env?.BUN_CACHE_RESTORE_OUTCOME).toBe(
        "${{ steps.bun-cache-restore.outcome }}",
      );
      expect(install?.run).toContain("bun install --frozen-lockfile");
      expect(steps.filter((step) => step.run?.includes("bun install"))).toHaveLength(1);
      expect(install?.if).toBeUndefined();
      expect(install?.["continue-on-error"]).toBeUndefined();
      expect(save?.uses).toStartWith("actions/cache/save@");
      expect(save?.with).toEqual(restore?.with);
      expect(save?.if).toBe(
        "${{ steps.bun-cache-restore.outcome == 'success' && steps.bun-cache-restore.outputs.cache-hit != 'true' }}",
      );
    }
  });

  test.each([
    ["failed restore", "failure", ["pm cache rm", "install --frozen-lockfile"]],
    ["completed restore", "success", ["install --frozen-lockfile"]],
  ] as const)("uses the frozen install after a %s", (_name, status, calls) => {
    const steps = jobs.oxc!.steps!;
    const install = steps.find((step) => step.name === "Install dependencies")!;
    const lint = steps.find((step) => step.run === "mise run lint")!;
    expect(steps.indexOf(install)).toBeLessThan(steps.indexOf(lint));
    const result = Bun.spawnSync(
      ["bash", "-c", 'bun() { printf "%s\\n" "$*"; }\n' + install.run!],
      { env: { ...process.env, BUN_CACHE_RESTORE_OUTCOME: status } },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim().split("\n")).toEqual([...calls]);
  });

  test("short jobs bypass mise caching, and all other cache restores bound each segment", () => {
    const ci = workflow("ci");
    for (const job of ["changes", "oxc"]) {
      const mise = ci.jobs[job]!.steps!.find((step) => step.uses?.startsWith("jdx/mise-action@"));
      expect(mise?.with?.cache).toBe("false");
    }

    for (const [job, config] of Object.entries(ci.jobs)) {
      for (const step of config.steps ?? []) {
        const cacheEnabled =
          step.uses?.startsWith("actions/cache/restore@") ||
          (step.uses?.startsWith("jdx/mise-action@") && step.with?.cache !== "false");
        if (!cacheEnabled) continue;

        const minutes = Number(
          step.env?.SEGMENT_DOWNLOAD_TIMEOUT_MINS ??
            config.env?.SEGMENT_DOWNLOAD_TIMEOUT_MINS ??
            ci.env?.SEGMENT_DOWNLOAD_TIMEOUT_MINS,
        );
        expect({
          job,
          step: step.name,
          bounded: minutes > 0 && minutes * 2 <= config["timeout-minutes"]!,
        }).toEqual({ job, step: step.name, bounded: true });
      }
    }
  });

  for (const [id, scope] of [
    ["typecheck", "typecheck"],
    ["test-shard", "test-${{ matrix.shard }}"],
  ] as const) {
    test(`${id} restores Turbo's local cache, prunes it to this run's entries and saves it`, () => {
      const steps = jobs[id]!.steps!;
      const restore = steps.find((step) => step.name === "Restore Turbo cache")!;
      const prune = steps.find((step) => step.id === "turbo-cache-prune")!;
      const save = steps.find((step) => step.name === "Save Turbo cache")!;
      const work = steps.findIndex((step) =>
        ["mise run typecheck", "mise run test:full"].includes(step.run ?? ""),
      );
      const key = `${turboKey(scope)}-\${{ github.run_id }}-\${{ github.run_attempt }}`;
      // Only Turbo's artifact store, never the checkout or an .env file.
      expect(restore.with).toEqual({
        path: ".turbo/cache",
        key,
        "restore-keys": `${turboKey(scope)}-\nturbo-v1-\${{ runner.os }}-\${{ runner.arch }}-${scope}-\n`,
      });
      expect(save.with).toEqual({ path: ".turbo/cache", key });
      expect(prune.run).toBe("bun scripts/ci-turbo-cache-prune.ts");
      const enabled = id === "test-shard" ? "matrix.turbo-cache && " : "";
      // An explicit status function lets these steps run after a failed suite.
      expect(prune.if).toBe(`\${{ ${enabled}!cancelled() }}`);
      // Actions coerces the string output numerically against 0 (missing and
      // empty outputs coerce to 0), and checks the prune's own outcome.
      expect(save.if).toBe(
        `\${{ ${enabled}!cancelled() && steps.turbo-cache-prune.outcome == 'success' && steps.turbo-cache-prune.outputs.kept > 0 }}`,
      );
      expect(steps.indexOf(restore)).toBeLessThan(work);
      expect(work).toBeLessThan(steps.indexOf(prune));
      expect(steps.indexOf(prune)).toBeLessThan(steps.indexOf(save));
    });
  }

  test("only the shards that build through Turbo carry its cache", () => {
    const shards = SHARD_JOBS.flatMap((id) => jobs[id]!.strategy!.matrix.include!);
    expect(shards.filter((shard) => shard["turbo-cache"]).map((shard) => shard.shard)).toEqual([
      "backend",
      "backend-sensitive",
      "workspace",
    ]);
    const typecheck = jobs.typecheck!.steps!.find((step) => step.run === "mise run typecheck");
    expect(typecheck?.env?.TURBO_RUN_SUMMARY).toBe("true");
    const runShard = jobs["test-shard"]!.steps!.find((step) => step.run === "mise run test:full");
    expect(runShard?.env?.TURBO_RUN_SUMMARY).toBe("${{ matrix.turbo-cache || 'false' }}");
    for (const shard of shards.filter((shard) => shard["turbo-cache"])) {
      const selection = selectedTestGroups({ ORKESTRATOR_TEST_GROUPS: shard.groups });
      const groups = buildConcurrentGroups(4, false, undefined, "all", selection);
      const buildGroup = groups.find((group) => group.args.includes("build"));
      expect(buildGroup?.args, shard.shard).toContain("--summarize");
    }
  });

  test("test tasks stay uncached and worker counts stay outside the Turbo hash", () => {
    const turbo = JSON.parse(read("turbo.json")) as {
      tasks: Record<string, { cache?: boolean; env?: string[]; passThroughEnv?: string[] }>;
    };
    const testTasks = Object.keys(turbo.tasks).filter((name) => /^test(:|$)/.test(name));
    expect(testTasks.length).toBeGreaterThanOrEqual(3);
    for (const name of testTasks) {
      expect({ name, cache: turbo.tasks[name]!.cache }).toEqual({ name, cache: false });
      expect(turbo.tasks[name]!.env ?? []).not.toContain("ORKESTRATOR_TEST_WORKERS");
    }
    expect(turbo.tasks["test:workspace"]!.passThroughEnv).toContain("ORKESTRATOR_TEST_WORKERS");
  });

  test("the prune keeps exactly the entries the run summaries name", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-turbo-prune-"));
    try {
      const runs = join(dir, "runs");
      const cache = join(dir, "cache");
      mkdirSync(runs);
      mkdirSync(cache);
      const keep = "0123456789abcdef";
      const drop = "fedcba9876543210";
      for (const hash of [keep, drop])
        for (const suffix of [".tar.zst", "-meta.json", "-manifest.json"])
          writeFileSync(join(cache, `${hash}${suffix}`), "x");
      writeFileSync(join(cache, "README"), "not an entry");
      writeFileSync(
        join(runs, "a.json"),
        JSON.stringify({ tasks: [{ taskId: "x#build", hash: keep }, { taskId: "y" }] }),
      );
      writeFileSync(join(runs, "cut-short.json"), "{");
      const hashes = summaryTaskHashes(runs);
      expect([...hashes]).toEqual([keep]);
      expect(pruneTurboCache(cache, hashes)).toEqual({ kept: 1, removed: 1 });
      expect(readdirSync(cache).sort()).toEqual(
        ["README", `${keep}-manifest.json`, `${keep}-meta.json`, `${keep}.tar.zst`].sort(),
      );
      // No summary keeps nothing, and the workflow then skips the save.
      expect(pruneTurboCache(cache, summaryTaskHashes(join(dir, "missing")))).toEqual({
        kept: 0,
        removed: 1,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the prune publishes its retained count only after a successful pass", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-turbo-prune-output-"));
    try {
      const cache = join(dir, "cache");
      const runs = join(dir, "runs");
      const output = join(dir, "output");
      const prune = () =>
        Bun.spawnSync({
          cmd: [
            process.execPath,
            join(import.meta.dir, "../../scripts/ci-turbo-cache-prune.ts"),
            "--cache-dir",
            cache,
            "--runs-dir",
            runs,
          ],
          env: { ...process.env, GITHUB_OUTPUT: output },
        });
      const hash = "0123456789abcdef";
      mkdirSync(cache);
      writeFileSync(join(cache, `${hash}.tar.zst`), "cached build");
      writeFileSync(output, "");
      writeFileSync(runs, "not a directory");
      expect(prune().exitCode).not.toBe(0);
      expect(readFileSync(output, "utf8")).toBe("");

      rmSync(runs);
      mkdirSync(runs);
      writeFileSync(join(runs, "run.json"), JSON.stringify({ tasks: [{ hash }] }));
      expect(prune().exitCode).toBe(0);
      expect(readFileSync(output, "utf8")).toBe("kept=1\n");

      rmSync(join(runs, "run.json"));
      writeFileSync(output, "");
      expect(prune().exitCode).toBe(0);
      expect(readFileSync(output, "utf8")).toBe("kept=0\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the summary gates", () => {
  test("each needs every other job, judges any uncancelled run, and hides no failure", () => {
    for (const [file, gateId] of [
      ["ci", "test"],
      ["validate-bun-runtime", "result"],
    ] as const) {
      const jobs = workflow(file).jobs;
      const gate = jobs[gateId]!;
      const others = Object.keys(jobs).filter((id) => id !== gateId);
      expect([...(gate.needs as string[])].sort()).toEqual(others.sort());
      expect(gate.if).toBe(
        "${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
      );
      expect(gate.permissions).toEqual({ contents: "read" });
      // A job-level continue-on-error reports a failed job as a success in `needs`.
      for (const [id, job] of Object.entries(jobs)) {
        expect({ id, continueOnError: job["continue-on-error"] }).toEqual({
          id,
          continueOnError: undefined,
        });
      }
    }
  });

  test("Validate Bun runtime's gate fails for any leg that did not succeed", () => {
    const step = workflow("validate-bun-runtime").jobs.result!.steps!.find(
      (candidate) => candidate.env?.NEEDS,
    )!;
    const run = (bundledBun: string, container: string) =>
      Bun.spawnSync(["bash", "-c", step.run!], {
        cwd: repoRoot,
        env: {
          ...gateEnv(),
          NEEDS: JSON.stringify({
            "bundled-bun": { result: bundledBun, outputs: {} },
            container: { result: container, outputs: {} },
          }),
        },
      });
    expect(run("success", "success").exitCode).toBe(0);
    const failed = run("failure", "success");
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.toString().trim()).toBe("bundled-bun: failure");
    expect(run("success", "cancelled").exitCode).toBe(1);
  });

  test("only a skip the job's path flag asked for is excused", () => {
    const pathFlags = parseGateArgs(["--path-flag", "narrow=flag"]);
    expect(pathFlags).toEqual({ narrow: "flag" });
    expect(() => parseGateArgs(["--path-flag", "narrow"])).toThrow();
    expect(() => parseGateArgs(["--other", "a=b"])).toThrow();
    expect(gateFailures({}, pathFlags)).toEqual(["no jobs to check"]);
    const judge = (result: string, flag = "false") =>
      gateFailures(
        { changes: { result: "success", outputs: { flag } }, narrow: { result } },
        pathFlags,
      );
    expect(judge("success")).toEqual([]);
    expect(judge("skipped")).toEqual([]);
    expect(judge("skipped", "true")).toEqual(["narrow: skipped"]);
    for (const result of ["failure", "cancelled", "abandoned"]) {
      expect(judge(result)).toEqual([`narrow: ${result}`]);
    }
  });
});

describe("hosted macOS runners", () => {
  type Parsed = { on: unknown; jobs: Record<string, Record<string, unknown>> };

  function strings(value: unknown): string[] {
    if (typeof value === "string") return [value];
    if (value === null || typeof value !== "object") return [];
    return Object.values(value).flatMap(strings);
  }

  /**
   * Every string a job's runner can come from: anything but its own steps and
   * display name. A matrix key called `name` can hold the runner.
   */
  function runnerSources({ name: _name, steps: _steps, ...job }: Record<string, unknown>) {
    return strings(job);
  }

  /** Workflows that ask for a hosted Mac and can start without the supervising job. */
  function unprotectedMacJobs(workflows: Record<string, string>): string[] {
    return Object.entries(workflows).flatMap(([file, source]) => {
      const { on, jobs } = Bun.YAML.parse(source) as Parsed;
      const triggers =
        typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on as object);
      const onlyByHand = triggers.length === 1 && triggers[0] === "workflow_dispatch";
      if (file === LEG_WORKFLOW && onlyByHand) return [];
      // A dispatch input or reusable-workflow input can name the runner too.
      const inputs = strings(
        ["workflow_dispatch", "workflow_call"].map(
          (event) => (on as Record<string, unknown>)[event],
        ),
      );
      return Object.entries(jobs)
        .filter(([, job]) =>
          [...runnerSources(job), ...inputs].some((text) => /\bmacos-(?:\d|latest)/i.test(text)),
        )
        .map(
          ([id]) =>
            `${file}: job "${id}" asks for a GitHub-hosted Mac (triggers: ${triggers.join(", ")}). ` +
            "When GitHub has no Mac to give, it fails the whole run and turns the commit red. " +
            `Move the job to .github/workflows/${LEG_WORKFLOW}, whose only trigger is ` +
            "workflow_dispatch, and add it to MACOS_CHECKS in scripts/macos-checks.ts and to the " +
            "`check` options of macos-checks.yml (docs/development/testing-guide.md, " +
            '"macOS checks in CI").',
        );
    });
  }

  test("no pull request, push or schedule asks for one directly", () => {
    const directory = join(repoRoot, ".github/workflows");
    const files = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name));
    expect(files).toContain(LEG_WORKFLOW);
    expect(
      unprotectedMacJobs(
        Object.fromEntries(files.map((name) => [name, read(`.github/workflows/${name}`)])),
      ),
    ).toEqual([]);
  });

  test("the guard finds a Mac job however it names its runner, and says what to do", () => {
    const steps = "steps: [{ run: echo macos-15 }]";
    const found = (on: string, job: string, file = "new.yml") =>
      unprotectedMacJobs({ [file]: `on: ${on}\njobs:\n  mac: { ${job}, ${steps} }\n` });
    const [message] = found("[push]", "runs-on: macos-15");
    expect(message).toContain('new.yml: job "mac" asks for a GitHub-hosted Mac (triggers: push)');
    expect(message).toContain(`Move the job to .github/workflows/${LEG_WORKFLOW}`);
    for (const job of [
      "runs-on: macos-latest",
      "runs-on: [macos-15-xlarge]",
      'runs-on: "${{ matrix.os }}", strategy: { matrix: { os: [ubuntu-latest, macos-15] } }',
      'runs-on: "${{ matrix.r }}", strategy: { matrix: { include: [{ name: a, r: macos-26 }] } }',
      'runs-on: "${{ matrix.name }}", strategy: { matrix: { name: [ubuntu-latest, macos-15] } }',
      'runs-on: "${{ matrix.name }}", strategy: { matrix: { include: [{ name: macos-15 }] } }',
      "runs-on: \"${{ github.ref == 'x' && 'macos-15' || 'ubuntu-latest' }}\"",
      "uses: ./.github/workflows/x.yml, with: { runner: macos-15 }",
    ]) {
      expect(found("{ pull_request: {} }", job), job).toHaveLength(1);
    }
    expect(found("{ schedule: [{ cron: '1 1 * * *' }] }", "runs-on: macos-15")).toHaveLength(1);
    expect(
      found(
        "{ workflow_call: { inputs: { os: { default: macos-15 } } } }",
        'runs-on: "${{ inputs.os }}"',
      ),
    ).toHaveLength(1);
    // Even the leg workflow may not gain another trigger.
    expect(found("[workflow_dispatch, push]", "runs-on: macos-15", LEG_WORKFLOW)).toHaveLength(1);
    expect(found("[workflow_dispatch]", "runs-on: macos-15", LEG_WORKFLOW)).toEqual([]);
    expect(found("[push]", "runs-on: ubuntu-latest")).toEqual([]);
    // A display name asks for nothing.
    expect(found("[push]", "name: Like macos-15, runs-on: ubuntu-latest")).toEqual([]);
  });

  test("every check runs nightly and by hand, and has one Mac job", () => {
    const ids = Object.keys(MACOS_CHECKS);
    type Inputs = { workflow_dispatch: { inputs: { check: { options: string[] } } } };
    const supervisor = Bun.YAML.parse(read(".github/workflows/macos-checks.yml")) as Workflow & {
      on: Inputs & { schedule: { cron: string }[] };
    };
    const leg = Bun.YAML.parse(read(`.github/workflows/${LEG_WORKFLOW}`)) as Workflow & {
      on: Inputs;
    };
    // Every day: the last three cron fields are unrestricted.
    expect(supervisor.on.schedule).toHaveLength(1);
    expect(supervisor.on.schedule[0]!.cron).toMatch(/^\d+ \d+ \* \* \*$/);
    expect(supervisor.on.workflow_dispatch.inputs.check.options).toEqual(["all", ...ids]);
    expect(leg.on.workflow_dispatch.inputs.check.options).toEqual(ids);

    const [job, ...rest] = Object.values(supervisor.jobs);
    expect(rest).toEqual([]);
    expect(job!["runs-on"]).toBe("ubuntu-latest");
    expect(job!.permissions).toEqual({ actions: "write", contents: "read" });
    const run = job!.steps!.find((step) => step.run?.includes("scripts/macos-checks.ts"))!;
    // A schedule has no inputs, so it runs everything.
    expect(run.env?.CHECK).toBe("${{ inputs.check || 'all' }}");

    for (const [id, name] of Object.entries(MACOS_CHECKS)) {
      const bundled = id.startsWith("bundled-bun-");
      const legJob = leg.jobs[bundled ? "bundled-bun" : id]!;
      if (bundled) {
        expect(legJob.if).toContain(`inputs.check == '${id}'`);
        expect(legJob.name).toContain(name.match(/\((.+)\)/)![1]!);
      } else {
        expect(legJob.name).toBe(name);
        expect(legJob["runs-on"]).toBe("macos-15");
        // Parity follows the Linux job it needs, which carries its condition.
        const condition = id === "preview-worker-parity" ? leg.jobs["worker-context"]! : legJob;
        expect(condition.if).toBe(`\${{ inputs.check == '${id}' }}`);
      }
      expect(legJob["continue-on-error"]).toBeUndefined();
      expect(legJob.permissions).toEqual({ contents: "read" });
    }
    expect(leg.jobs["bundled-bun"]!["runs-on"]).toBe(
      "${{ inputs.check == 'bundled-bun-x64' && 'macos-15-intel' || 'macos-15' }}",
    );
    expect(Object.keys(leg.jobs)).toHaveLength(5);
  });

  test("every job of a leg checks out the commit its supervisor is for", () => {
    for (const [id, job] of Object.entries(workflow("macos-check-leg").jobs)) {
      const checkouts = job.steps!.filter((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkouts, id).toHaveLength(1);
      expect(checkouts[0]!.with?.ref, id).toBe("${{ inputs.sha }}");
    }
  });

  test("the Mac jobs keep the steps of the Linux jobs they were split from", () => {
    const leg = workflow("macos-check-leg").jobs;
    // Steps only Linux needs, and those whose command differs on a Mac.
    const linuxOnly = [
      "Install and validate the unpacked Linux application",
      "Install isolated Linux desktop tools",
      "Install Linux desktop libraries",
    ];
    const macCommand: Record<string, string> = {
      "Build an unpacked Electron application": "bunx electron-builder --dir --publish never",
      "Qualify native application menu":
        "playwright.electron.config.ts application-menu-electron.spec.ts --repeat-each=5 --retries=0",
      "Build the packaged test app, installing nothing": "mise run package:mac:unpacked:test",
    };
    for (const [file, linuxId, macId] of [
      ["validate-bun-runtime", "bundled-bun", "bundled-bun"],
      ["native-application-menu", "menu", "native-menu"],
      ["native-application-menu", "packaged-log-controls", "packaged-log-controls"],
    ] as const) {
      const macSteps = leg[macId]!.steps!;
      for (const step of workflow(file).jobs[linuxId]!.steps!) {
        if (linuxOnly.includes(step.name ?? "")) continue;
        const same = macSteps.find((candidate) =>
          step.name
            ? candidate.name === step.name
            : candidate.uses === step.uses && candidate.run === step.run,
        );
        const label = `${macId}: ${step.name ?? step.uses ?? step.run}`;
        expect(same, label).toBeDefined();
        expect(same!.uses, label).toBe(step.uses);
        const command = macCommand[step.name ?? ""];
        if (command) expect(same!.run, label).toContain(command);
        else expect(same!.run, label).toBe(step.run);
      }
    }
  });
});
