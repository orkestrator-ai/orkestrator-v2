import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * The repository's command surface lives in `mise.toml`, not in root
 * `package.json` scripts. That move is only safe while three things stay true:
 * every command the repository used to expose still exists, every document and
 * workflow that names a task names one that is defined, and no instruction
 * survives telling a reader to run a root script that was deleted.
 *
 * `mise tasks validate` in CI checks that the task definitions are internally
 * well-formed. It cannot see the prose, the workflows, or the commands that
 * used to exist, which is what these guards cover.
 */

const root = path.resolve(import.meta.dir, "..", "..");
const read = (relativePath: string) => readFileSync(path.join(root, relativePath), "utf8");

type MiseTask = { run?: string | string[]; env?: Record<string, string>; depends?: string[] };

const miseTasks = (): Record<string, MiseTask> =>
  (Bun.TOML.parse(read("mise.toml")) as { tasks: Record<string, MiseTask> }).tasks;

/**
 * Every script the root `package.json` exposed before the mise migration.
 *
 * This is the promise the repository made to its developers, its CI, its
 * documentation, and its own error messages. A task quietly dropped during a
 * later reshuffle would otherwise fail only when somebody ran it.
 */
const ROOT_COMMAND_SURFACE = [
  "dev",
  "dev:test",
  "dev:status",
  "dev:login",
  "dev:stop",
  "dev:reset",
  "dev:web",
  "dev:web-public",
  "dev:renderer",
  "dev:ios",
  "start:web",
  "start:web-public",
  "build",
  "build:desktop",
  "build:backend",
  "build:cli",
  "build:renderer",
  "build:web-public",
  "build:electron",
  "build:claude-bridge",
  "build:codex-bridge",
  "build:acp-bridge",
  "build:pi-bridge",
  "build:cursor-bridge",
  "build:all",
  "download:bun",
  "download:agent",
  "download:claude",
  "download:opencode",
  "download:codex",
  "download:grok",
  "download:pi",
  "download:binaries",
  "codex:protocol",
  "codex:protocol:check",
  "setup",
  "pack:cli",
  "smoke:cli",
  "publish:cli",
  "preview",
  "test",
  "test:slow",
  "test:full",
  "test:all",
  "test:logged",
  "test:browser",
  "test:agent:browser",
  "test:agent:browser:isolated",
  "test:agent:design:isolated",
  "test:agent:docker",
  "test:agent:electron",
  "test:ios",
  "test:unit",
  "typecheck",
  "format",
  "format:check",
  "lint",
  "lint:fix",
  "check",
  "verify:toolchains:live",
  "verify:packaged-backend",
  "verify:codex:protocol",
  "docker:build",
  "docker:build:dev",
  "package:mac",
  "package:linux",
  "package:release",
] as const;

const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".turbo",
  "logos",
  "output",
]);

/**
 * `test-fixtures/agent-project` is a separate project copied into agent-test
 * profiles. Its `package.json` scripts are its own, so its README saying
 * `bun run dev` is correct rather than stale.
 */
const SKIPPED_TREES = ["test-fixtures"];

/**
 * Dated records of runs that already happened. They quote the commands exactly
 * as they were typed at the time, so rewriting them would falsify the record.
 */
const HISTORICAL_TREES = ["docs/development/flaky-tests.md", "docs/tests/flaky-tests"];

function markdownFiles(): string[] {
  const found: string[] = [];
  const walk = (relativeDirectory: string) => {
    for (const entry of readdirSync(path.join(root, relativeDirectory), { withFileTypes: true })) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (
        SKIPPED_TREES.some((tree) => relativePath === tree || relativePath.startsWith(`${tree}/`))
      )
        continue;
      if (
        HISTORICAL_TREES.some(
          (tree) => relativePath === tree || relativePath.startsWith(`${tree}/`),
        )
      )
        continue;
      if (entry.isDirectory()) {
        // Dot directories and generated output are not repository documents.
        // In-tree `.protocol-*` fixtures from older runs must not be scanned.
        if (entry.name.startsWith(".") || SKIPPED_DIRECTORIES.has(entry.name)) continue;
        walk(relativePath);
      } else if (entry.name.endsWith(".md")) {
        found.push(relativePath);
      }
    }
  };
  walk("");
  return found;
}

/**
 * Prose wraps, so `bun run` and the command it names routinely land on
 * different lines. The stale `bun run test:all` that survived the migration
 * did exactly that and escaped a line-by-line search, so every scan here
 * tolerates a single newline between the runner and its argument.
 */
const wrappedInvocation = (runner: "bun" | "mise") =>
  new RegExp(String.raw`\b${runner} run(?:[ \t]+|[ \t]*\n[ \t]*)([\w:.-]+<?)`, "g");

const lineNumberAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

function workflowFiles(): string[] {
  return readdirSync(path.join(root, ".github/workflows"))
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .map((name) => `.github/workflows/${name}`);
}

describe("mise task surface", () => {
  test.each(["test:full", "test:all"])("%s explicitly runs every test tier", (task) => {
    expect(miseTasks()[task]?.env?.ORKESTRATOR_TEST_TIER).toBe("all");
  });

  test("the default suite leaves the slow tier to its own task", () => {
    const tasks = miseTasks();
    expect(tasks.test?.env?.ORKESTRATOR_TEST_TIER).toBeUndefined();
    expect(tasks["test:slow"]?.env?.ORKESTRATOR_TEST_TIER).toBe("slow");
    expect(tasks["test:slow"]?.run).toBe(tasks.test?.run);
  });

  test("every command the repository used to expose as a root script is a mise task", () => {
    const tasks = miseTasks();

    for (const command of ROOT_COMMAND_SURFACE) {
      expect(tasks[command]?.run, `mise.toml is missing the \`${command}\` task`).toBeTruthy();
    }
  });

  test("the root manifest declares only Turbo root tasks, so mise is the only command surface", () => {
    const manifest = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
    const turbo = JSON.parse(read("turbo.json")) as { tasks: Record<string, unknown> };
    const tasks = miseTasks();

    // A script reintroduced here would work locally and silently diverge from
    // the task every document, workflow, and error message points at. The one
    // exception is a script Turbo needs to cache a root-level check (`//#name`
    // in turbo.json): it is reached only through the mise task that runs Turbo.
    for (const name of Object.keys(manifest.scripts ?? {})) {
      expect(
        turbo.tasks[`//#${name}`],
        `root script ${name} is not a Turbo root task`,
      ).toBeDefined();
      const runners = Object.values(tasks).filter((task) =>
        [task.run ?? []]
          .flat()
          .some((command) => /\bturbo\b/.test(command) && command.includes(name)),
      );
      expect(runners.length, `no mise task runs the ${name} root task`).toBeGreaterThan(0);
    }
    expect(Object.keys(manifest.scripts ?? {})).toEqual(["typecheck:root"]);
  });

  test("every mise task a document names is defined", () => {
    const tasks = miseTasks();
    const files = markdownFiles();
    expect(files.length).toBeGreaterThan(0);

    let referenced = 0;
    for (const file of files) {
      const text = read(file);
      // `download:<claude|codex|opencode>` is a documented placeholder rather
      // than a task name. Capture any trailing `<` so those stay recognisable
      // and drop them — a lookahead would backtrack into the shorter prefix.
      for (const match of text.matchAll(wrappedInvocation("mise"))) {
        const task = match[1]!;
        if (task.includes("<")) continue;
        referenced += 1;
        expect(
          tasks[task]?.run,
          `${file}:${lineNumberAt(text, match.index)} runs \`mise run ${task}\``,
        ).toBeTruthy();
      }
    }
    expect(referenced).toBeGreaterThan(0);
  });

  test("no document tells you to run a deleted root package script", () => {
    // This is the drift that ended the root `scripts` block: prose kept naming
    // `bun run <script>` long after the script stopped existing, and a guard
    // scoped to one runbook could not see it. `bun run --cwd <workspace>`
    // still addresses a real workspace manifest and stays legal.
    const offenders: string[] = [];

    for (const file of markdownFiles()) {
      const text = read(file);
      const lines = text.split("\n");
      for (const match of text.matchAll(wrappedInvocation("bun"))) {
        const script = match[1];
        if (script === "--cwd") continue;
        const lineNumber = lineNumberAt(text, match.index);
        // The agent-test fixture is a different project with its own scripts,
        // so an instruction naming it is talking about that manifest rather
        // than this one. Prose wraps, so accept the qualifier on the line the
        // command starts on or the one before it.
        const context = lines.slice(Math.max(0, lineNumber - 2), lineNumber).join(" ");
        if (context.includes("fixture")) continue;
        offenders.push(`${file}:${lineNumber}: bun run ${script}`);
      }
    }

    expect(offenders).toEqual([]);
  });

  test("every workspace script a document names is declared by that workspace", () => {
    // The counterpart to the ban above: `bun run --cwd <workspace> <script>` is
    // the one legal `bun run` form left, so it has to point at a script that
    // the named manifest actually declares.
    let referenced = 0;

    for (const file of markdownFiles()) {
      const text = read(file);
      for (const match of text.matchAll(/\bbun run --cwd (\S+) ([\w:.-]+)/g)) {
        const workspace = match[1]!;
        const script = match[2]!;
        referenced += 1;
        const manifest = JSON.parse(read(`${workspace}/package.json`)) as {
          scripts?: Record<string, string>;
        };
        expect(
          manifest.scripts?.[script],
          `${file}:${lineNumberAt(text, match.index)} runs \`bun run --cwd ${workspace} ${script}\``,
        ).toBeTruthy();
      }
    }

    expect(referenced).toBeGreaterThan(0);
  });

  test("every mise task the CI workflows run is defined", () => {
    const tasks = miseTasks();
    const files = workflowFiles();
    expect(files.length).toBeGreaterThan(0);

    let referenced = 0;
    for (const file of files) {
      const text = read(file);
      for (const match of text.matchAll(wrappedInvocation("mise"))) {
        referenced += 1;
        expect(
          tasks[match[1]!]?.run,
          `${file}:${lineNumberAt(text, match.index)} runs \`mise run ${match[1]}\``,
        ).toBeTruthy();
      }
    }
    expect(referenced).toBeGreaterThan(0);
  });

  test("CI validates the task definitions themselves", () => {
    // Everything above checks that names resolve. Only mise can tell whether a
    // definition is well-formed, so the CI workflow has to keep asking it.
    expect(read(".github/workflows/ci.yml")).toContain("mise tasks validate");
  });
});

test("one-shot browser tasks own setup/cleanup and reserve their workspace without double admission", () => {
  const tasks = miseTasks();
  const policy = JSON.parse(read(".orkestrator-test-scheduler.json"));
  const full = "mise run test:agent:browser:isolated";
  const design = "mise run test:agent:design:isolated";
  expect(tasks["test:agent:browser:isolated"]!.run).toBe(
    "bun apps/desktop/scripts/test-agent-browser-isolated.ts",
  );
  expect(tasks["test:agent:design:isolated"]!.run).toBe(
    "bun apps/desktop/scripts/test-agent-browser-isolated.ts --design",
  );
  for (const command of [full, design]) {
    expect(policy.commandProfiles[command].resources).toEqual(["workspace:*"]);
    expect(policy.commandProfiles[command].noProgressTimeoutMs).toBe(300_000);
    expect(policy.cooperativeCommands).not.toContain(command);
  }
  expect(policy.commandProfiles[full].covers).toContain(design);
});

// The scheduler matches a command's whole text. An unlisted name makes the inner
// runner refuse to start, and a listed one without its profile loses the locks.
test("a logged aggregate run is scheduled like the run it wraps", () => {
  const { cooperativeCommands, commandProfiles } = JSON.parse(
    read(".orkestrator-test-scheduler.json"),
  ) as {
    cooperativeCommands: string[];
    commandProfiles: Record<string, { resources?: string[]; covers?: string[] }>;
  };
  const wrapped = cooperativeCommands.flatMap((command) => {
    const inner = /^mise run test:logged -- --name \S+ -- (.+)$/.exec(command)?.[1];
    return inner ? [{ command, inner }] : [];
  });
  expect(wrapped.map(({ command }) => command)).toContain(
    "mise run test:logged -- --name default-suite -- mise run test",
  );
  expect(wrapped.map(({ command }) => command)).toContain(
    "mise run test:logged -- --name slow-tier -- mise run test:slow",
  );
  for (const { command, inner } of wrapped) {
    expect(cooperativeCommands, command).toContain(inner);
    expect(commandProfiles[command]?.resources, command).toEqual(
      commandProfiles[inner]!.resources!,
    );
    expect(commandProfiles[command]?.covers, command).toContain(inner);
  }
});

// A new host or a Playwright upgrade otherwise fails every browser test with
// "Executable doesn't exist" (review validation on a fresh machine, 2026-10-31).
test("suites that launch Playwright's Chromium install it first without pruning other builds", () => {
  const tasks = miseTasks();
  expect(tasks["playwright:install"]!.run).toBe(
    "bunx playwright install --no-remove --no-progress chromium",
  );
  for (const task of [
    "test:browser",
    "test:agent:browser",
    "test:agent:browser:isolated",
    "test:agent:design:isolated",
    "test:agent:docker",
  ]) {
    expect(tasks[task]!.depends).toContain("playwright:install");
  }
});

// On Linux, Chromium aborts loopback requests whenever a host interface changes
// (flake 2340); both suites need only loopback, so they run in their own network.
test("the component and public-site browser suites run in a loopback-only network", () => {
  const run = miseTasks()["test:browser"]!.run as string;
  for (const [variable, config] of [
    ["ORKESTRATOR_E2E_PORT", "e2e/playwright.config.ts"],
    ["ORKESTRATOR_PUBLIC_E2E_PORT", "e2e/public-site/playwright.config.ts"],
  ])
    // Review validation on the host network takes its own port for each suite.
    expect(run).toContain(
      `bun scripts/loopback-network.ts --free-port ${variable} -- bunx playwright test --config ${config}`,
    );
  expect(run).not.toMatch(/&& bunx playwright/);
});

test("the live coordinator suite runs only when asked for", () => {
  const tasks = miseTasks();
  const policy = JSON.parse(read(".orkestrator-test-scheduler.json"));
  // Real provider turns cost tokens: the suite has its own task and its own
  // Playwright config, and nothing that runs by default may reach its spec.
  expect(tasks["test:agent:coordinator"]!.run).toBe(
    "bun apps/desktop/scripts/test-agent-coordinator-live.ts",
  );
  expect(read("e2e/agent-testing/playwright.coordinator.config.ts")).toContain(
    'testMatch: ["coordinator-live.spec.ts"]',
  );
  for (const config of [
    "e2e/agent-testing/playwright.browser.config.ts",
    "e2e/agent-testing/playwright.electron.config.ts",
  ]) {
    expect(read(config)).not.toContain("coordinator-live");
  }
  // The component suite's `*.spec.ts` would otherwise sweep it in.
  expect(read("e2e/playwright.config.ts")).toContain('"agent-testing/**"');
  expect(JSON.stringify(policy)).not.toContain("test:agent:coordinator");
  // The aggregate may run the live suite's own deterministic support tests
  // (`coordinator-live-account-fixtures.integration.test.ts`), never its spec
  // or runner.
  const aggregate = read("scripts/test-all.ts");
  expect(aggregate).not.toContain("coordinator-live.spec");
  expect(aggregate).not.toContain("test-agent-coordinator-live");
  for (const workflow of workflowFiles()) {
    expect(read(workflow)).not.toContain("test:agent:coordinator");
  }
});

test("paused interaction qualification has an opt-in task and its helper regressions run by default", () => {
  const tasks = miseTasks();
  expect(tasks["test:agent:paused-interactions"]!.run).toBe(
    "bunx playwright test --config e2e/agent-testing/playwright.paused-interactions.config.ts",
  );
  // Discovery loads the spec by default; billed turns still require the explicit flag.
  expect(tasks["test:agent:paused-interactions"]!.env).toBeUndefined();
  expect(read("scripts/test-all.ts")).toContain(
    '"./e2e/agent-testing/paused-interactions-live-support.test.ts"',
  );
  expect(read("e2e/agent-testing/playwright.browser.config.ts")).not.toContain(
    "paused-interactions-live.spec.ts",
  );
});

test("opt-in service preview checks have tasks that never run by default", () => {
  const tasks = miseTasks();
  const docker = String(tasks["test:preview:docker"]!.run);
  // Docker journeys need an explicit image; nothing picks one silently.
  expect(docker).toContain(":?Set ORKESTRATOR_TEST_DOCKER_PREVIEW_IMAGE");
  expect(docker).toContain("./src/core/previews/docker.test.ts");
  expect(tasks["test:preview:browser"]!.run).toBe("bash scripts/test-preview-browser.sh");
  expect(tasks["test:preview:bench"]!.env).toEqual({
    ORKESTRATOR_PREVIEW_BENCH: "1",
    ORKESTRATOR_TEST_VERBOSE_CONSOLE: "1",
  });
  const policy = JSON.stringify(JSON.parse(read(".orkestrator-test-scheduler.json")));
  for (const name of ["test:preview:docker", "test:preview:browser", "test:preview:bench"]) {
    expect(policy).not.toContain(name);
    expect(read("scripts/test-all.ts")).not.toContain(name);
    for (const workflow of workflowFiles()) expect(read(workflow)).not.toContain(name);
  }
});

test("the Electron suite builds what its specs start", () => {
  const tasks = miseTasks();
  const suite = tasks["test:agent:electron"]!;
  // The task names the config: the ownership guard reads mise.toml for it.
  expect(suite.run).toBe(
    "bash scripts/test-agent-electron.sh bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts",
  );
  expect(suite.depends).toEqual(["build:backend-renderer:test", "playwright:install"]);
  const build = String(tasks["build:backend-renderer:test"]!.run);
  expect(build).toStartWith("env -u ORKESTRATOR_BUILD_COMMIT ");
  for (const name of ["@orkestrator/backend", "@orkestrator/web"])
    expect(build).toContain(`--filter=${name}`);
});

// ui-performance 2007: it boots a profile and takes minutes, so it follows the
// real-stack suites' rule and stays out of every default run.
test("the interaction timing harness has an on-demand task that never runs by default", () => {
  const tasks = miseTasks();
  expect(tasks["timing:interactions"]!.run).toBe("bun apps/desktop/scripts/timing-interactions.ts");
  expect(tasks["timing:interactions"]!.depends).toContain("playwright:install");
  expect(read("e2e/agent-testing/playwright.interaction-timing.config.ts")).toContain(
    'testMatch: ["interaction-timing.spec.ts", "interaction-timing-probe.spec.ts"]',
  );
  const fixtureConfig = "e2e/agent-testing/playwright.interaction-probe.config.ts";
  expect(read(fixtureConfig)).toContain('testMatch: "interaction-timing-probe.spec.ts"');
  expect(read(fixtureConfig)).not.toContain("globalSetup");
  expect(read(".github/workflows/ci.yml")).toContain(`--config ${fixtureConfig}`);
  for (const config of [
    "e2e/agent-testing/playwright.browser.config.ts",
    "e2e/agent-testing/playwright.electron.config.ts",
  ]) {
    expect(read(config)).not.toContain("interaction-timing");
  }
  const policy = JSON.stringify(JSON.parse(read(".orkestrator-test-scheduler.json")));
  expect(policy).not.toContain("timing:interactions");
  const aggregate = read("scripts/test-all.ts");
  expect(aggregate).not.toContain("interaction-timing.spec");
  expect(aggregate).not.toContain("timing-interactions");
  // Only the reducer's unit test runs by default.
  expect(aggregate).toContain('"./e2e/agent-testing/interaction-timing-reducer.test.ts"');
  for (const workflow of workflowFiles()) {
    expect(read(workflow)).not.toContain("timing:interactions");
    expect(read(workflow)).not.toContain("interaction-timing");
  }
});
