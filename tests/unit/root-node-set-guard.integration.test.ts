// Slow tier (`*.integration.test.ts`): runs the real root preload in two
// `bun test` processes. The unit checks of the guard are in
// root-test-sets.test.ts.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NODE_ONLY_TEST_ENV } from "../node-only";

const repositoryRoot = path.resolve(import.meta.dir, "../..");
const fixtureDirectory = mkdtempSync(path.join(tmpdir(), "root-node-set-guard-"));
afterAll(() => rmSync(fixtureDirectory, { recursive: true, force: true }));

const fixture = path.join(fixtureDirectory, "touches-dom.test.ts");
writeFileSync(
  fixture,
  [
    'import { expect, test } from "bun:test";',
    'test("renders into the document", () => {',
    '  const element = document.createElement("div");',
    '  expect(element.tagName).toBe("DIV");',
    "});",
    "",
  ].join("\n"),
);

async function runFixture(nodeOnly: boolean): Promise<{ status: number; output: string }> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.NODE_ENV;
  delete env[NODE_ONLY_TEST_ENV];
  if (nodeOnly) env[NODE_ONLY_TEST_ENV] = "1";
  // The repository root's bunfig.toml preloads tests/root-preload.ts.
  const child = Bun.spawn([process.execPath, "test", fixture, "--parallel=1"], {
    cwd: repositoryRoot,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { status, output: `${stdout}\n${stderr}` };
}

describe("the root preload", () => {
  test("a DOM-touching file passes with the DOM preload", async () => {
    const { status, output } = await runFixture(false);
    expect({ status, passed: output.includes("1 pass") }).toEqual({ status: 0, passed: true });
  });

  test("the same file in the node set fails with the message naming the fix", async () => {
    const { status, output } = await runFixture(true);
    expect(status).not.toBe(0);
    expect(output).toContain("NodeOnlyDomAccessError");
    expect(output).toContain("`document` is not available");
    expect(output).toContain("scripts/root-node-test-files.ts");
  });
});
