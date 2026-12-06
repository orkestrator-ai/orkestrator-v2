import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ROOT_NODE_TEST_FILES } from "../../scripts/root-test-sets";

const classifier = path.resolve(import.meta.dir, "../../scripts/classify-root-test-files.ts");
const passing = "tests/unit/classifier-passing.test.ts";
const blocked = "tests/unit/flaky-tests-index.test.ts";

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "root-classifier-"));
  mkdirSync(path.join(root, "tests/unit"), { recursive: true });
  mkdirSync(path.join(root, "scripts"));
  const list = path.join(root, "scripts/root-node-test-files.ts");
  writeFileSync(list, "original list");
  writeFileSync(
    path.join(root, passing),
    'import { test } from "bun:test"; test("passes", () => {});',
  );
  const ready = path.join(root, "descendant.pid");
  writeFileSync(
    path.join(root, blocked),
    `
    import { test } from "bun:test";
    test("blocks", async () => {
      const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
        stdout: "inherit", stderr: "inherit",
      });
      await Bun.write(${JSON.stringify(ready)}, String(child.pid));
      await child.exited;
    }, 15000);
  `,
  );
  return { root, ready, list };
}

function launch(root: string, timeout: number) {
  const launcher = path.join(root, "launch.ts");
  writeFileSync(
    launcher,
    `
    import { runClassifier } from ${JSON.stringify(classifier)};
    process.exitCode = await runClassifier(
      ["--jobs=1", "--write", ${JSON.stringify(blocked)}, ${JSON.stringify(passing)}],
      import.meta.dir, ${timeout},
    );
  `,
  );
  const child = Bun.spawn([process.execPath, launcher], {
    cwd: root,
    stdout: "pipe",
    stderr: "inherit",
  });
  return { child, output: new Response(child.stdout).text() };
}

function expectStopped(ready: string) {
  const pid = readFileSync(ready, "utf8");
  expect(pid).toMatch(/^\d+$/);
  // A killed orphan may briefly remain as a zombie until the OS reaps it.
  const state = spawnSync("ps", ["-o", "stat=", "-p", pid], { encoding: "utf8" });
  expect(state.error).toBeUndefined();
  expect(state.stdout.trim()).toMatch(/^(?:Z.*)?$/);
}

test("SIGTERM reaps a live classifier group without starting another test or writing the list", async () => {
  const { root, ready, list } = fixture();
  const { child, output } = launch(root, 4_000);
  try {
    const deadline = Date.now() + 3_000;
    while (!existsSync(ready) && child.exitCode === null && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(existsSync(ready)).toBe(true);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(143);
    expect(await output).not.toContain("Node set:");
    expect(readFileSync(list, "utf8")).toBe("original list");
    expectStopped(ready);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

test("a timeout kills descendants and named writes drop only the failed classification", async () => {
  const { root, ready, list } = fixture();
  const { child, output } = launch(root, 1_500);
  try {
    expect(await child.exited).toBe(0);
    expect(await output).toContain(`DOM  ${blocked}: timed out`);
    expectStopped(ready);
    const contents = readFileSync(list, "utf8");
    expect(contents).not.toContain(blocked);
    expect(contents).toContain(passing);
    for (const unselected of ROOT_NODE_TEST_FILES.filter((file) => file !== blocked)) {
      expect(contents).toContain(JSON.stringify(unselected));
    }
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);
