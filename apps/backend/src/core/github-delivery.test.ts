import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { tmpdir } from "node:os";
import path from "node:path";
import { BackendRuntime } from "./backend-runtime.js";
import type { CommandContext } from "./commands/context.js";
import { buildSyncContainerGitHubCredentialCommand } from "./commands/files.js";
import { createCommandRegistry } from "./commands/registry.js";
import * as shell from "./shell.js";
import { createEnvironment, StorageService } from "./storage/service.js";
import { StorageContext } from "./storage/context.js";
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
const execs: { containerId: string; script: string }[] = [];
let status = "running";
let statusOf: (id: string) => string;
let host: () => Promise<string>;
let onWrite: () => Promise<void>;
let fixtureId: string;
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
  execs.length = 0;
  status = "running";
  statusOf = () => status;
  host = async () => "synthetic-host";
  onWrite = async () => {};
  spyOn(shell, "runCommand").mockImplementation(async (name, args, options) => {
    if (name === "docker" && args?.[0] === "exec") {
      writes.push(String(options?.stdin));
      execs.push({ containerId: String(args[2]), script: String(args.at(-1)) });
      await onWrite();
    }
    if (name === "docker") {
      const state = statusOf(String(args?.at(-1)));
      if (state === "missing") throw new Error("Error: No such object: synthetic");
      return { stdout: state, stderr: "", exitCode: 0 };
    }
    return { stdout: await host(), stderr: "", exitCode: 0 };
  });
  const fixture = await context.storage.addEnvironment({
    ...createEnvironment("project", { name: "inactive" }),
    containerId: "fixture",
    status: "stopped",
  });
  fixtureId = fixture.id;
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

test("portable worker shares its local login only on opt-in and clears inactive containers on removal", async () => {
  const { storage } = context;
  const login = path.join(root, "worker-github", "hosts.yml");
  host = async () => JSON.parse(await readFile(login, "utf8"))["github.com"]?.oauth_token ?? "";
  await storage.setWorkerGitHub("gho_fixture", false);
  expect((await stat(login)).mode & 0o777).toBe(0o600);
  await reconcileGithubDelivery(context);
  expect(writes.at(-1)).toBe("");
  await storage.setWorkerGitHub("gho_fixture", true);
  await reconcileGithubDelivery(context);
  expect(writes.at(-1)).toBe("gho_fixture");
  await storage.setWorkerGitHub("gho_rotated", true);
  await reconcileGithubDelivery(context);
  expect(writes.at(-1)).toBe("gho_rotated");
  await storage.setWorkerGitHub(null, false);
  await reconcileGithubDelivery(context);
  expect(writes.at(-1)).toBe("");
  expect(await host()).toBe("");
  expect(await readFile(login + ".bak.1", "utf8")).not.toContain("gho_");
  expect(JSON.stringify(await githubDeliverySnapshot(context, 0))).not.toContain("gho_");
});

test("a local-only replacement is never published under the previous container opt-in", async () => {
  const { storage } = context;
  const login = path.join(root, "worker-github", "hosts.yml");
  host = async () => JSON.parse(await readFile(login, "utf8"))["github.com"]?.oauth_token ?? "";
  await storage.setWorkerGitHub("gho_shared", true);
  const save = StorageContext.prototype.saveSensitiveJson;
  const blocked = spyOn(StorageContext.prototype, "saveSensitiveJson").mockImplementation(
    async function (this: StorageContext, file, value, options) {
      if (path.basename(file) === "config.json") throw new Error("Config unavailable");
      return save.call(this, file, value, options);
    },
  );
  try {
    await expect(storage.setWorkerGitHub("gho_local", false)).rejects.toThrow("Config unavailable");
  } finally {
    blocked.mockRestore();
  }
  const start = { environmentId: fixtureId, containerId: "fixture" };
  await reconcileGithubDelivery(context, start);
  expect(writes.at(-1)).toBe("gho_shared");
  await storage.setWorkerGitHub("gho_local", false);
  await reconcileGithubDelivery(context, start);
  expect(writes.at(-1)).toBe("");
  expect(await host()).toBe("gho_local");
});

test("a removal that fails part way still withdraws the token from containers after a restart", async () => {
  const login = path.join(root, "worker-github", "hosts.yml");
  host = async () => JSON.parse(await readFile(login, "utf8"))["github.com"]?.oauth_token ?? "";
  await context.storage.setWorkerGitHub("gho_shared", true, { owner: "bk_command" });
  const start = { environmentId: fixtureId, containerId: "fixture" };
  await reconcileGithubDelivery(context, start);
  expect(writes.at(-1)).toBe("gho_shared");
  const save = StorageContext.prototype.saveSensitiveJson;
  const blocked = spyOn(StorageContext.prototype, "saveSensitiveJson").mockImplementation(
    async function (this: StorageContext, file, value, options) {
      if (path.basename(file) === "hosts.yml") throw new Error("Disk failure");
      return save.call(this, file, value, options);
    },
  );
  try {
    await expect(context.storage.setWorkerGitHub(null, false)).rejects.toThrow("Disk failure");
  } finally {
    blocked.mockRestore();
  }
  // The container removal was committed before the live login was touched,
  // so a restart replays it although the local copy is still there (the
  // command node retries the unconfirmed removal).
  await close();
  await open();
  expect((await context.storage.loadConfig()).global.containerGitHubCredential).toBe("none");
  expect(await host()).toBe("gho_shared");
  await reconcileGithubDelivery(context, start);
  expect(writes.at(-1)).toBe("");
  expect(await context.storage.setWorkerGitHub(null, false)).toBe(true);
  expect(await host()).toBe("");
  expect(await context.storage.workerGitHubState()).toEqual({ present: false });
});

test("a removal for another command node leaves the worker's login and container sharing alone", async () => {
  const login = path.join(root, "worker-github", "hosts.yml");
  host = async () => JSON.parse(await readFile(login, "utf8"))["github.com"]?.oauth_token ?? "";
  await context.storage.setWorkerGitHub("gho_owned", true, { owner: "bk_first" });
  const intent = await context.storage.githubIntent();
  expect(
    await context.storage.setWorkerGitHub(null, false, {
      onlyIf: (owner) => owner === "bk_second",
    }),
  ).toBe(false);
  expect(await host()).toBe("gho_owned");
  expect(await context.storage.githubIntent()).toEqual(intent);
  expect((await context.storage.loadConfig()).global.containerGitHubCredential).toBe("host-cli");
  const gitconfig = await readFile(path.join(root, "worker-github", "gitconfig"), "utf8");
  expect(gitconfig).toContain("insteadOf = git@github.com:");
  expect((await stat(path.join(root, "worker-github", "owner.json"))).mode & 0o777).toBe(0o600);
});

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
      generation: 1,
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

function runScript(
  script: string,
  stdin: string,
  home: string,
  options: { shimGit?: boolean } = {},
) {
  const shims = `${options.shimGit ? "git() { return 0; }\n" : ""}command -v flock >/dev/null || flock() { return 0; }\n`;
  return Bun.spawn(["bash", "-c", shims + script], {
    stdin: new Blob([stdin]),
    stdout: "ignore",
    stderr: "ignore",
    env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
  }).exited;
}

test("a delayed clear cannot undo a later write of the same revision", async () => {
  const credential = path.join(root, "credential");
  const script = (generation: number, unavailable: boolean) =>
    buildSyncContainerGitHubCredentialCommand(credential, undefined, {
      sequence: 7,
      generation,
      resume: false,
      unavailable,
    });
  // The retry (generation 2) lands first; the earlier unavailable-host clear
  // (generation 1) arrives late.
  expect(await runScript(script(2, false), "synthetic-recovered", root, { shimGit: true })).toBe(0);
  expect(await runScript(script(1, true), "", root, { shimGit: true })).not.toBe(0);
  expect(await readFile(credential, "utf8")).toBe("synthetic-recovered");
  expect((await readFile(`${credential}.done`, "utf8")).trim()).toBe("7 2");
  // A receipt from before generations existed still orders by revision.
  await writeFile(`${credential}.revision`, "8\n");
  expect(await runScript(script(1, false), "synthetic-older", root, { shimGit: true })).not.toBe(0);
});

for (const helper of [undefined, "/usr/local/bin/orkestrator-git-credential"]) {
  test(`a Git cleanup that fails publishes no receipt (${helper ? "helper" : "rewrite"} image)`, async () => {
    const home = path.join(root, helper ? "helper-home" : "rewrite-home");
    await mkdir(home, { recursive: true });
    const credential = path.join(home, "credential");
    const env = { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { env });
    git(
      "config",
      "--global",
      "url.https://x-access-token:synthetic-old@github.com/.insteadOf",
      "https://github.com/",
    );
    const script = buildSyncContainerGitHubCredentialCommand(credential, helper, {
      sequence: 5,
      generation: 1,
      resume: true,
    });
    await writeFile(path.join(home, ".gitconfig.lock"), "");
    expect(await runScript(script, "", home)).not.toBe(0);
    expect(await Bun.file(`${credential}.done`).exists()).toBe(false);
    await rm(path.join(home, ".gitconfig.lock"));
    expect(await runScript(script, "", home)).toBe(0);
    expect((await readFile(`${credential}.done`, "utf8")).trim()).toBe("5 1");
    expect(git("config", "--global", "--list").stdout.toString()).not.toContain("synthetic-old");
  });
}

test("a start the backend missed after the retry budget ran out is applied on restart", async () => {
  await context.storage.patchGlobalConfig({ containerGitHubCredential: "pat" });
  await context.storage.setGitHubToken("synthetic-pat");
  status = "stopped";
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
  expect(writes).toEqual([]);
  await close();
  // Docker starts the container while no backend is watching: no event.
  status = "running";
  await open();
  worker.start();
  await waitForDelivery();
  expect(writes).toEqual(["synthetic-pat"]);
});

test("an unassigned container that got a token is cleared later, counted, and forgotten once removed", async () => {
  await context.storage.patchGlobalConfig({ containerGitHubCredential: "pat" });
  await context.storage.setGitHubToken("synthetic-pat");
  await reconcileGithubDelivery(context, { containerId: "loose" });
  expect(execs.map((e) => e.containerId)).toEqual(["loose"]);
  await close();
  await open();
  await context.storage.setGitHubToken(null);
  await reconcileGithubDelivery(context);
  const cleared = await githubDeliverySnapshot(context, 0);
  expect(cleared.operation).toMatchObject({ state: "succeeded", total: 2, updated: 2 });
  expect(cleared.operation?.results).toContainEqual({ environmentId: "", state: "updated" });
  expect(execs.slice(1)).toEqual(
    expect.arrayContaining([expect.objectContaining({ containerId: "loose" })]),
  );
  expect(writes.slice(1)).toEqual(["", ""]);
  expect(JSON.stringify(cleared)).not.toContain("loose");
  statusOf = (id) => (id === "loose" ? "missing" : status);
  worker.start();
  for (let i = 0; i < 200; i++) {
    if ((await githubDeliverySnapshot(context, 0)).operation?.total === 1) break;
    await Bun.sleep(10);
  }
  expect((await githubDeliverySnapshot(context, 0)).operation?.total).toBe(1);
});

test("a running container attached after a clear is cleared without a start, and removal leaves the totals", async () => {
  await context.storage.patchGlobalConfig({ containerGitHubCredential: "pat" });
  await context.storage.patchGlobalConfig({ containerGitHubCredential: "none" });
  await reconcileGithubDelivery(context);
  expect((await githubDeliverySnapshot(context, 0)).operation).toMatchObject({
    state: "succeeded",
    total: 1,
  });
  const attached = await context.storage.addEnvironment({
    ...createEnvironment("project", { name: "attached" }),
    containerId: "attached",
    status: "running",
  });
  worker.start();
  for (let i = 0; i < 200 && execs.at(-1)?.containerId !== "attached"; i++) await Bun.sleep(10);
  expect((await waitForDelivery()).operation).toMatchObject({ total: 2, updated: 2 });
  expect(execs.filter((e) => e.containerId === "fixture")).toHaveLength(1);
  await context.storage.removeEnvironment(attached.id);
  context.storage.wakeGitHubDelivery();
  for (let i = 0; i < 200; i++) {
    if ((await githubDeliverySnapshot(context, 0)).operation?.total === 1) break;
    await Bun.sleep(10);
  }
  expect((await githubDeliverySnapshot(context, 0)).operation).toMatchObject({
    total: 1,
    updated: 1,
  });
});

test("a signed-out host login clears access without failing the start; a failed clear still does", async () => {
  await context.storage.patchGlobalConfig({ containerGitHubCredential: "host-cli" });
  host = async () => {
    throw new Error("signed out");
  };
  await reconcileGithubDelivery(context, { environmentId: fixtureId, containerId: "fixture" });
  expect(writes).toEqual([""]);
  expect(execs[0]!.script).not.toContain('> "$credential_file.done"');
  const pending = await githubDeliverySnapshot(context, 0);
  expect(pending.operation).toMatchObject({ state: "running", actions: ["refresh"] });
  expect(pending.operation?.results).toEqual([{ environmentId: fixtureId, state: "failed" }]);
  onWrite = async () => {
    throw new Error("synthetic exec failure");
  };
  await expect(
    reconcileGithubDelivery(context, { environmentId: fixtureId, containerId: "fixture" }),
  ).rejects.toThrow("GitHub credential update failed");
});

test("a save during a start's token lookup is re-planned instead of failing the start", async () => {
  await context.storage.patchGlobalConfig({ containerGitHubCredential: "host-cli" });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  host = async () => {
    entered.resolve();
    await release.promise;
    return "synthetic-host";
  };
  const starting = reconcileGithubDelivery(context, {
    environmentId: fixtureId,
    containerId: "fixture",
  });
  await entered.promise;
  await context.storage.patchGlobalConfig({ containerGitHubCredential: "none" });
  release.resolve();
  await starting;
  expect(writes).toEqual([""]);
  expect((await githubDeliverySnapshot(context, 0)).operation).toMatchObject({
    state: "succeeded",
  });
});

test("a repository-settings patch keeps the intent, and a start with no intent mints one", async () => {
  await reconcileGithubDelivery(context, { environmentId: fixtureId, containerId: "fixture" });
  const minted = await context.storage.githubIntent();
  expect(minted?.sequence).toBeGreaterThan(0);
  expect(execs[0]!.script).toContain(`revision="${minted!.sequence} 1"`);
  await context.storage.setGitHubToken("synthetic-pat");
  const intent = await context.storage.githubIntent();
  await context.storage.publicOperations.patchRepositorySettingsAtRevision(
    "project",
    undefined,
    (current) => current,
  );
  expect(await context.storage.githubIntent()).toEqual(intent);
  await reconcileGithubDelivery(context, { environmentId: fixtureId, containerId: "fixture" });
  expect(execs.at(-1)!.script).toContain(`revision="${intent!.sequence} 1"`);
});

test("a failed target is logged without its cause's text", async () => {
  const logs = captureLogs();
  try {
    await context.storage.setGitHubToken("synthetic-secret");
    onWrite = async () => {
      throw new Error("rejected synthetic-secret");
    };
    const result = await reconcileGithubDelivery(context, "legacy");
    expect(result.failed).toEqual([[fixtureId, "GitHub credential update failed"]]);
    const record = await logs.waitForRecord((r) => r.event === "github-delivery.target-failed");
    expect(record.fields).toMatchObject({ environmentId: fixtureId, mode: "legacy" });
    expect(logs.lines.join("\n")).not.toContain("synthetic-secret");
  } finally {
    logs.restore();
  }
});

test("an interrupted write is resumed under its own generation; a new attempt gets the next one", async () => {
  await context.storage.setGitHubToken("synthetic-pat");
  const intent = (await context.storage.githubIntent())!;
  await reconcileGithubDelivery(context, "legacy");
  // The process died after Docker may have applied generation 1.
  await context.storage.githubDelivery.serialize(async (save) => {
    const row = (await context.storage.githubDelivery.read())!;
    Object.assign(row.targets[0]!, {
      state: "applying",
      generation: 1,
      effect: "token",
      retryAt: 0,
    });
    await save(row);
  });
  await reconcileGithubDelivery(context);
  expect(execs.at(-1)!.script).toContain(`revision="${intent.sequence} 1"`);
  expect(execs.at(-1)!.script).toContain('"$credential_file.done" 2>/dev/null)" = "$revision"');
  await reconcileGithubDelivery(context, "legacy");
  expect(execs.at(-1)!.script).toContain(`revision="${intent.sequence} 2"`);
});

test("two backends on one store hand the delivery lease over per container without losing rows", async () => {
  const env = createEnvironment("project", { name: "second" });
  await context.storage.addEnvironment({ ...env, containerId: "second", status: "running" });
  await context.storage.patchGlobalConfig({ containerGitHubCredential: "pat" });
  await context.storage.setGitHubToken("synthetic-pat");
  const secondStorage = new StorageService(root);
  await secondStorage.init();
  const other = { ...context, storage: secondStorage } as CommandContext;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  onWrite = async () => {
    entered.resolve();
    await release.promise;
  };
  try {
    const first = reconcileGithubDelivery(context);
    await entered.promise;
    const second = reconcileGithubDelivery(other, { environmentId: env.id, containerId: "second" });
    // A status read never waits behind the held lease.
    expect((await githubDeliverySnapshot(other, 0)).operation?.total).toBe(2);
    release.resolve();
    await Promise.all([first, second]);
  } finally {
    release.resolve();
  }
  const settled = await githubDeliverySnapshot(other, 0);
  expect(settled.operation).toMatchObject({ state: "succeeded", total: 2, updated: 2 });
  expect(await context.storage.githubDelivery.read()).toEqual(
    await secondStorage.githubDelivery.read(),
  );
  secondStorage.close();
});
