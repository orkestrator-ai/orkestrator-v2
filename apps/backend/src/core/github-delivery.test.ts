import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BackendRuntime } from "./backend-runtime.js";
import type { CommandContext } from "./commands/context.js";
import { buildSyncContainerGitHubCredentialCommand } from "./commands/files.js";
import { createCommandRegistry } from "./commands/registry.js";
import * as shell from "./shell.js";
import { createEnvironment, StorageService } from "./storage/service.js";
import {
  GitHubDeliveryWorker,
  githubDeliverySnapshot,
  reconcileGithubDelivery,
  retryGithubDelivery,
} from "./github-delivery.js";

let root: string;
let context: CommandContext;
let worker: GitHubDeliveryWorker;
const commands = createCommandRegistry();
const writes: string[] = [];
let status = "running";
let onWrite: () => Promise<void>;
async function open() {
  const storage = new StorageService(root);
  await storage.init();
  context = {
    storage,
    runtime: new BackendRuntime({ emit: () => undefined }),
    emit: () => undefined,
  } as unknown as CommandContext;
  worker = new GitHubDeliveryWorker(context);
}
async function close() {
  await worker.stop();
  context.runtime.shutdown();
  context.storage.close();
}
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "github-delivery-"));
  await open();
  writes.length = 0;
  status = "running";
  onWrite = async () => {};
  spyOn(shell, "runCommand").mockImplementation(async (name, args, options) => {
    if (name === "docker" && args?.[0] === "exec") {
      writes.push(String(options?.stdin));
      await onWrite();
    }
    return { stdout: name === "docker" ? status : "synthetic-host", stderr: "", exitCode: 0 };
  });
  await context.storage.addEnvironment({
    ...createEnvironment("project", { name: "inactive" }),
    containerId: "fixture",
    status: "stopped",
  });
});
afterEach(async () => {
  await close();
  mock.restore();
  await rm(root, { recursive: true, force: true });
});
async function waitForDelivery() {
  for (let i = 0; i < 200; i++) {
    const snapshot = await githubDeliverySnapshot(context, 0);
    if (snapshot.operation?.state === "succeeded") return snapshot;
    await Bun.sleep(10);
  }
  throw new Error("Delivery did not complete");
}

test("a disconnected save survives restart, an inactive environment and a concurrent replacement", async () => {
  await commands.get("patch_global_config")!(
    { patch: { containerGitHubCredential: "pat" } },
    context,
  );
  const initial = await context.storage.githubIntent();
  expect(initial).toBeDefined();
  // Discard the acknowledgement. No propagation command follows it.
  await commands.get("set_github_token")!({ token: "synthetic-original" }, context);
  const saved = await context.storage.githubIntent();
  expect(saved?.operationId).not.toBe(initial?.operationId);
  await close();
  await open();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  onWrite = async () => {
    entered.resolve();
    await release.promise;
  };
  worker.start();
  try {
    await entered.promise;
    const other = { ...context };
    const active = await commands.get("get_github_delivery")!({ offset: 0 }, other);
    expect(active).toMatchObject({
      operation: {
        operationId: saved?.operationId,
        state: "running",
        results: [{ state: "applying" }],
      },
    });
    await commands.get("set_github_token")!({ token: "synthetic-replacement" }, other);
  } finally {
    release.resolve();
  }
  const completed = await waitForDelivery();
  expect(writes).toEqual(["synthetic-original", "synthetic-replacement"]);
  expect(JSON.stringify([completed, await context.storage.githubDelivery.read()])).not.toContain(
    "synthetic",
  );
  await commands.get("set_github_token")!({ token: null }, context);
  await waitForDelivery();
  expect(writes.at(-1)).toBe("");
  await commands.get("update_global_config")!(
    {
      global: {
        ...(await context.storage.loadConfig()).global,
        containerGitHubCredential: "host-cli",
      },
    },
    context,
  );
  await waitForDelivery();
  expect(writes.at(-1)).toBe("synthetic-host");
  const beforeLogin = await context.storage.githubIntent();
  await context.storage.githubHostLoginCompleted();
  expect((await context.storage.githubIntent())?.operationId).not.toBe(beforeLogin?.operationId);
  await waitForDelivery();
  await commands.get("patch_global_config")!(
    { patch: { containerGitHubCredential: "none" } },
    context,
  );
  const cleared = await waitForDelivery();
  expect(writes.at(-1)).toBe("");
  await close();
  await open();
  expect(await githubDeliverySnapshot(context, 0)).toEqual(cleared);
  await reconcileGithubDelivery(context);
  await context.storage.githubHostLoginCompleted();
  expect(await githubDeliverySnapshot(context, 0)).toEqual(cleared);
  expect(writes).toHaveLength(6);
});

test("bounded failures survive reload, a retry is conditional on owner and revision, startup repairs a stopped container", async () => {
  await context.storage.setGitHubToken("synthetic-canary");
  onWrite = async () => {
    throw new Error("synthetic-canary");
  };
  const clock = spyOn(Date, "now");
  let now = Date.now();
  clock.mockImplementation(() => now);
  try {
    for (let i = 0; i < 5; i++) {
      await reconcileGithubDelivery(context);
      now += 20000;
    }
  } finally {
    clock.mockRestore();
  }
  expect(writes).toHaveLength(3);
  await close();
  await open();
  const snapshot = await githubDeliverySnapshot(context, 0);
  expect(snapshot.operation).toMatchObject({ state: "failed", actions: ["retry"] });
  expect(JSON.stringify([snapshot, await context.storage.githubDelivery.read()])).not.toContain(
    "synthetic",
  );
  const expected = {
    installationId: snapshot.installationId,
    operationId: snapshot.operation!.operationId,
    revision: snapshot.operation!.revision,
  };
  expect(await retryGithubDelivery(context, { ...expected, installationId: "other" })).toBe(false);
  expect(
    await Promise.all([
      retryGithubDelivery(context, expected),
      retryGithubDelivery(context, expected),
    ]),
  ).toEqual([true, false]);
  status = "stopped";
  await reconcileGithubDelivery(context);
  const item = (await githubDeliverySnapshot(context, 0)).operation!.results[0]!;
  expect(item.state).toBe("stopped");
  onWrite = async () => {};
  await reconcileGithubDelivery(context, {
    environmentId: item.environmentId,
    containerId: "fixture",
  });
  expect((await githubDeliverySnapshot(context, 0)).operation?.state).toBe("succeeded");
});

test("a stopped environment catches up on an external start without repeating completed peers", async () => {
  const env = createEnvironment("project", { name: "second" });
  await context.storage.addEnvironment({ ...env, containerId: "second", status: "running" });
  await context.storage.patchGlobalConfig({ containerGitHubCredential: "pat" });
  await context.storage.setGitHubToken("synthetic-pat");
  status = "stopped";
  await reconcileGithubDelivery(context);
  status = "running";
  await reconcileGithubDelivery(context, { environmentId: env.id, containerId: "second" });
  const partial = await githubDeliverySnapshot(context, 0);
  expect(partial.operation).toMatchObject({ total: 2, updated: 1, actions: ["refresh"] });
  worker.start();
  worker.containerStarted("fixture");
  expect((await waitForDelivery()).operation?.updated).toBe(2);
  expect(writes).toEqual(["synthetic-pat", "synthetic-pat"]);
});

test("an uncertain exec checks its receipt and a delayed older revision cannot reinstall a token", async () => {
  const credential = path.join(root, "credential");
  const apply = async (sequence: number, token: string) => {
    const script = buildSyncContainerGitHubCredentialCommand(credential, undefined, {
      sequence,
      resume: true,
    });
    const child = Bun.spawn(
      [
        "bash",
        "-c",
        "git() { return 0; }\ncommand -v flock >/dev/null || flock() { return 0; }\n" + script,
      ],
      {
        stdin: new Blob([token]),
        stdout: "ignore",
        stderr: "ignore",
        env: { HOME: root, PATH: process.env.PATH },
      },
    );
    return child.exited;
  };
  expect(await apply(2, "synthetic-current")).toBe(0);
  expect(await apply(2, "unexpected-replay")).toBe(0);
  expect(await apply(1, "synthetic-old")).not.toBe(0);
  expect(await readFile(credential, "utf8")).toBe("synthetic-current");
  expect(await apply(3, "")).toBe(0);
  expect(await readFile(credential, "utf8")).toBe("");
});
