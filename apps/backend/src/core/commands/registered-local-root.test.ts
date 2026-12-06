import { afterEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEnvironment } from "../storage/shared-core.js";
import { findRegisteredLocalRoot } from "./registered-local-root.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ork-local-root-")));
  roots.push(root);
  const worktrees = ["one", "two", "three"].map((name) => path.join(root, name));
  for (const worktree of worktrees) await fs.mkdir(worktree);
  const outside = path.join(root, "outside");
  await fs.mkdir(outside);
  const environments = worktrees.map((worktreePath, index) => ({
    ...createEnvironment("project", { name: `env-${index}`, environmentType: "local" }),
    worktreePath,
  }));
  const calls: string[] = [];
  const realpath = (value: string) => {
    calls.push(value);
    return fs.realpath(value);
  };
  return { root, worktrees, outside, environments, calls, realpath };
}

test("an editor root that is a stored worktree path is found with no realpath call", async () => {
  const { worktrees, environments, calls, realpath } = await fixture();
  const found = await findRegisteredLocalRoot(environments, worktrees[2]!, realpath);
  expect(found?.id).toBe(environments[2]!.id);
  // A trailing separator resolves to the same string.
  expect((await findRegisteredLocalRoot(environments, `${worktrees[1]}/`, realpath))?.id).toBe(
    environments[1]!.id,
  );
  expect(calls).toEqual([]);
});

test("a symlinked spelling of a worktree still resolves to its environment", async () => {
  const { root, worktrees, environments, calls, realpath } = await fixture();
  const alias = path.join(root, "alias");
  await fs.symlink(worktrees[1]!, alias);
  const found = await findRegisteredLocalRoot(environments, alias, realpath);
  expect(found?.id).toBe(environments[1]!.id);
  expect(calls.length).toBeGreaterThan(0);
});

test("a symlink out of every worktree, or an unregistered directory, is refused", async () => {
  const { root, outside, environments, realpath } = await fixture();
  const escape = path.join(root, "escape");
  await fs.symlink(outside, escape);
  expect(await findRegisteredLocalRoot(environments, escape, realpath)).toBeUndefined();
  expect(await findRegisteredLocalRoot(environments, outside, realpath)).toBeUndefined();
  expect(
    await findRegisteredLocalRoot(environments, path.join(root, "missing"), realpath),
  ).toBeUndefined();
});

test("a container environment is never a local root, even with a matching path", async () => {
  const { worktrees, environments, realpath } = await fixture();
  const container = {
    ...environments[0]!,
    environmentType: "containerized" as const,
  };
  expect(await findRegisteredLocalRoot([container], worktrees[0]!, realpath)).toBeUndefined();
});
