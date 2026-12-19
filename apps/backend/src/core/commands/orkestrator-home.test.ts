import { afterEach, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { withTemporaryStorage } from "../storage/test-support.js";
import { StorageService } from "../storage/service.js";
import { createCommandRegistry } from "./registry.js";
import type { CommandContext } from "./context.js";
import { NODE_ROUTING_EXCLUDED_COMMANDS } from "../nodes/node-routing.js";
import { toolResult } from "../control-mcp/tool-support.js";
import { HOME_RESULT_BUDGET_BYTES } from "./orkestrator-home.js";

import type { RouteId } from "@orkestrator/protocol/federation";
import {
  stopTestNodeNetworks,
  TestNodeNetwork,
  waitUntil,
} from "../nodes/node-network-test-support.js";

afterEach(stopTestNodeNetworks);

const name = "read_orkestrator_home";
const read = createCommandRegistry().get(name)!;
async function fixture(
  run: (storage: StorageService, home: string, setHome: (home: string) => void) => Promise<void>,
) {
  await withTemporaryStorage(async (storage) => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "ork-login-"));
    const login = spyOn(os, "homedir").mockReturnValue(home);
    try {
      await fs.writeFile(path.join(home, "sample"), "original");
      await run(storage, home, (value) => login.mockReturnValue(value));
    } finally {
      login.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });
}

test("lists the login home and reads bounded pages, including a link inside home", async () => {
  await fixture(async (storage, home) => {
    const ctx = { storage } as CommandContext;
    await fs.symlink("sample", path.join(home, "alias"));
    expect(await read({ operation: "list", path: "~" }, ctx)).toMatchObject({
      entries: expect.arrayContaining([{ name: "sample", kind: "file" }]),
    });
    expect(await read({ operation: "read", path: "~/alias" }, ctx)).toMatchObject({
      content: "original",
    });
    await fs.writeFile(path.join(home, "large"), "a".repeat(32767) + "ü!");
    const first = (await read({ operation: "read", path: "large" }, ctx)) as { nextOffset: number };
    expect(first.nextOffset).toBe(32767);
    expect(
      await read({ operation: "read", path: "large", offset: first.nextOffset }, ctx),
    ).toMatchObject({ content: "ü!", nextOffset: null });
    await fs.writeFile(path.join(home, "binary"), Buffer.from([0, 255]));
    expect(await read({ operation: "read", path: "binary" }, ctx)).toMatchObject({
      encoding: "base64",
      content: "AP8=",
      nextOffset: null,
    });
  });
});

test("directory pages can be continued and recheck the switch", async () => {
  await fixture(async (storage, home) => {
    const ctx = { storage } as CommandContext;
    const folder = path.join(home, "files");
    await fs.mkdir(folder);
    const names = Array.from({ length: 129 }, (_, i) => String(i));
    await Promise.all(names.map((name) => fs.writeFile(path.join(folder, name), "")));
    const input = { operation: "list", path: "~/files" };
    type Page = { entries: { name: string }[]; nextOffset: number | null };
    const first = (await read(input, ctx)) as Page;
    expect(first.nextOffset).toBe(128);
    const next = { ...input, offset: first.nextOffset };
    const last = (await read(next, ctx)) as Page;
    expect(last.nextOffset).toBeNull();
    expect([...first.entries, ...last.entries].map((entry) => entry.name).sort()).toEqual(
      names.sort(),
    );
    await storage.patchGlobalConfig({ orkestratorHomeAccess: false });
    await expect(read(next, ctx)).rejects.toThrow("disabled");
  });
});

test("refuses outside paths, links, protected data, hard links and every mutation", async () => {
  await fixture(async (storage, home) => {
    const data = path.join(home, ".ork");
    const own = new StorageService(data);
    await own.init();
    const ctx = { storage: own } as CommandContext;
    const outside = path.join(storage.getDataDir(), "home-other");
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "file"), "outside");
    await fs.symlink(outside, path.join(home, "escape"));
    await fs.symlink(path.join(outside, "file"), path.join(home, "outside"));
    await fs.link(path.join(outside, "file"), path.join(home, "hard"));
    await fs.symlink(data, path.join(home, "config"));
    for (const input of [
      "../home-other/file",
      "~/../home-other/file",
      outside,
      "escape",
      "escape/file",
      "outside",
      "hard",
      ".ork",
      "config",
      "config/config.json",
      "~/sample\0x",
    ]) {
      for (const operation of ["list", "read"])
        await expect(read({ operation, path: input }, ctx)).rejects.toThrow("denied");
    }
    const before = await fs.readdir(home);
    for (const operation of ["create", "write", "modify", "move", "delete"]) {
      expect(() =>
        read({ operation, path: "~/sample", destination: "~/new", content: "changed" }, ctx),
      ).toThrow("operation");
    }
    expect(await fs.readdir(home)).toEqual(before);
    expect(await fs.readFile(path.join(home, "sample"), "utf8")).toBe("original");
  });
});

test("each connected machine checks its own switch, including after reconnect", async () => {
  await fixture(async (command, home, setHome) => {
    await withTemporaryStorage(async (leaf) => {
      const desk = path.join(home, "desk");
      const remote = path.join(home, "remote");
      await fs.mkdir(desk);
      await fs.mkdir(remote);
      await fs.writeFile(path.join(desk, "id"), "desk");
      await fs.writeFile(path.join(remote, "id"), "remote");
      setHome(desk);
      const network = new TestNodeNetwork();
      const localNode = await network.add("desk", { forceRegistration: true });
      const remoteNode = await network.add("remote");
      remoteNode.helloOverrides = { domains: { system: { min: 1, max: 2 } } };
      const leafContext = { storage: leaf, nodes: remoteNode.service } as CommandContext;
      remoteNode.commands.set(name, async (args) => {
        setHome(remote);
        try {
          return await read(args, leafContext);
        } finally {
          setHome(desk);
        }
      });
      const { nodeId } = await localNode.service.addNode({
        routes: [
          { id: "primary" as RouteId, kind: "https", enabled: true, origin: remoteNode.origin },
        ],
        token: remoteNode.token,
      });
      const connected = () =>
        waitUntil(() => localNode.service.link(nodeId)?.connected === true, "home node link");
      await connected();
      const ctx = { storage: command, nodes: localNode.service } as CommandContext;
      const input = { operation: "read", path: "~/id", nodeId };
      expect(NODE_ROUTING_EXCLUDED_COMMANDS.has(name)).toBe(true);
      await expect(read({ ...input, controllerId: "bk_other" }, leafContext)).rejects.toThrow(
        "not attached",
      );
      expect(await read(input, ctx)).toMatchObject({ content: "remote" });
      expect(await read({ ...input, operation: "list", path: "~" }, ctx)).toMatchObject({
        entries: [{ name: "id", kind: "file" }],
      });
      await leaf.patchGlobalConfig({ orkestratorHomeAccess: false });
      await expect(read(input, ctx)).rejects.toThrow("disabled");
      await expect(read({ ...input, operation: "list", path: "~" }, ctx)).rejects.toThrow(
        "disabled",
      );
      expect(await read({ ...input, nodeId: "bk_desk" }, ctx)).toMatchObject({ content: "desk" });
      await localNode.service.updateNode({ nodeId, enabled: false });
      await expect(read(input, ctx)).rejects.toThrow("not connected");
      leafContext.storage = new StorageService(leaf.getDataDir());
      await leafContext.storage.init();
      await localNode.service.updateNode({ nodeId, enabled: true });
      await connected();
      await expect(read(input, ctx)).rejects.toThrow("disabled");
      await leafContext.storage.patchGlobalConfig({ orkestratorHomeAccess: true });
      await command.patchGlobalConfig({ orkestratorHomeAccess: false });
      await expect(read({ ...input, nodeId: "bk_desk" }, ctx)).rejects.toThrow("disabled");
      expect(await read(input, ctx)).toMatchObject({ content: "remote" });
    });
  });
});

test("a revocation survives an unreadable config, a stale backup and a restart", async () => {
  await fixture(async (storage) => {
    const ctx = { storage } as CommandContext;
    const input = { operation: "read", path: "~/sample" };
    // Fresh install: no stored preference follows the default of on.
    expect(await storage.orkestratorHomeAccessAllowed()).toBe(true);
    expect(await read(input, ctx)).toMatchObject({ content: "original" });
    // An unrelated save first, so the newest backup is default-on.
    await storage.patchGlobalConfig({ terminalHistoryEnabled: false });
    await storage.patchGlobalConfig({ orkestratorHomeAccess: false });
    const config = path.join(storage.getDataDir(), "config.json");
    const backup = JSON.parse(await fs.readFile(`${config}.bak.1`, "utf8"));
    expect(backup.global.orkestratorHomeAccess).toBeUndefined();
    for (const broken of ["{not json", ""]) {
      await fs.writeFile(config, broken);
      expect(await storage.orkestratorHomeAccessAllowed()).toBe(false);
      await expect(read(input, ctx)).rejects.toThrow("disabled");
      await expect(read({ operation: "list", path: "~" }, ctx)).rejects.toThrow("disabled");
    }
    // A restart recovers config.json from the default-on backup; the denial stays.
    const restarted = new StorageService(storage.getDataDir());
    // init runs the config schema migration, which rewrites the recovered copy.
    await restarted.init();
    await restarted.patchGlobalConfig({ terminalHistoryEnabled: true });
    expect((await restarted.loadOwnConfig()).global.orkestratorHomeAccess).toBe(false);
    await expect(read(input, { storage: restarted } as CommandContext)).rejects.toThrow("disabled");
    // Only an explicit change turns it back on.
    await restarted.patchGlobalConfig({ orkestratorHomeAccess: true });
    expect(await read(input, { storage: restarted } as CommandContext)).toMatchObject({
      content: "original",
    });
  });
});

test("a whole-settings save that predates the switch keeps the opt-out; reset clears it", async () => {
  await fixture(async (storage) => {
    const ctx = { storage } as CommandContext;
    const earlier = (await storage.loadOwnConfig()).global;
    expect(earlier.orkestratorHomeAccess).toBeUndefined();
    await storage.patchGlobalConfig({ orkestratorHomeAccess: false });
    await storage.updateGlobalConfig({ ...earlier, terminalHistoryEnabled: false });
    expect((await storage.loadOwnConfig()).global.orkestratorHomeAccess).toBe(false);
    await storage.saveConfig({ ...(await storage.loadOwnConfig()), global: earlier });
    expect((await storage.loadOwnConfig()).global.orkestratorHomeAccess).toBe(false);
    await expect(read({ operation: "read", path: "~/sample" }, ctx)).rejects.toThrow("disabled");
    // A fresh storage instance (a reconnect or restart) reads the same.
    const reopened = new StorageService(storage.getDataDir());
    await reopened.init();
    expect((await reopened.loadOwnConfig()).global.orkestratorHomeAccess).toBe(false);
    const result = await storage.resetGlobalSettings(
      ["orkestratorHomeAccess"],
      [{ key: "orkestratorHomeAccess", present: true, value: false }],
    );
    expect(result.status).toBe("reset");
    expect((await storage.loadOwnConfig()).global.orkestratorHomeAccess).toBeUndefined();
    expect(await read({ operation: "read", path: "~/sample" }, ctx)).toMatchObject({
      content: "original",
    });
  });
});

test("malformed values are refused before storage, and a stored one denies", async () => {
  await fixture(async (storage) => {
    const ctx = { storage } as CommandContext;
    const config = path.join(storage.getDataDir(), "config.json");
    const before = await fs.readFile(config, "utf8").catch(() => null);
    for (const value of ["false", null, 0]) {
      await expect(
        storage.patchGlobalConfig({ orkestratorHomeAccess: value as never }),
      ).rejects.toThrow("on or off");
      const global = (await storage.loadOwnConfig()).global;
      await expect(
        storage.updateGlobalConfig({ ...global, orkestratorHomeAccess: value as never }),
      ).rejects.toThrow("on or off");
    }
    expect(await fs.readFile(config, "utf8").catch(() => null)).toBe(before);
    // A hand-edited file: typed reads still decode, and access is denied.
    await storage.patchGlobalConfig({ terminalHistoryEnabled: false });
    const stored = JSON.parse(await fs.readFile(config, "utf8"));
    stored.global.orkestratorHomeAccess = "yes";
    await fs.writeFile(config, JSON.stringify(stored));
    expect((await storage.loadOwnConfig()).global.orkestratorHomeAccess).toBe(false);
    await expect(read({ operation: "read", path: "~/sample" }, ctx)).rejects.toThrow("disabled");
  });
});

test("escape-heavy pages fit the bridges' result limits and continue exactly", async () => {
  await fixture(async (storage, home) => {
    const ctx = { storage } as CommandContext;
    const bytes = Buffer.concat([
      Buffer.from("\n".repeat(40_000)),
      Buffer.from('\u0001"é😀'.repeat(3_000)),
      Buffer.from("END-MARKER"),
    ]);
    await fs.writeFile(path.join(home, "escaped"), bytes);
    // Pi cuts at 50,000 characters, Cursor at 50,000 UTF-8 bytes.
    const piText = (text: string) => text.slice(0, 50_000);
    const cursorText = (text: string) =>
      Buffer.from(text)
        .subarray(0, 50_000)
        .toString("utf8")
        .replace(/\uFFFD$/, "");
    const pages: Buffer[] = [];
    let offset: number | null = 0;
    for (let guard = 0; offset !== null && guard < 100; guard += 1) {
      const result = (await read({ operation: "read", path: "~/escaped", offset }, ctx)) as {
        content: string;
        encoding: string;
        nextOffset: number | null;
      };
      const text = toolResult(result).content[0]!.text;
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(HOME_RESULT_BUDGET_BYTES);
      for (const formatted of [piText(text), cursorText(text)]) {
        expect(JSON.parse(formatted)).toEqual(result);
      }
      pages.push(Buffer.from(result.content, result.encoding === "base64" ? "base64" : "utf8"));
      offset = result.nextOffset;
    }
    expect(offset).toBeNull();
    expect(Buffer.concat(pages).equals(bytes)).toBe(true);
  });
});

test("escape-heavy folder entries are paged within the result budget", async () => {
  await fixture(async (storage, home) => {
    const ctx = { storage } as CommandContext;
    const folder = path.join(home, "escapes");
    await fs.mkdir(folder);
    const names = Array.from({ length: 100 }, (_, i) => `${"\u0001".repeat(200)}${i}`);
    await Promise.all(names.map((name) => fs.writeFile(path.join(folder, name), "")));
    type Page = { entries: { name: string }[]; nextOffset: number | null };
    const seen: string[] = [];
    let offset: number | null = 0;
    for (let guard = 0; offset !== null && guard < 20; guard += 1) {
      const page = (await read({ operation: "list", path: "~/escapes", offset }, ctx)) as Page;
      expect(Buffer.byteLength(toolResult(page).content[0]!.text)).toBeLessThanOrEqual(
        HOME_RESULT_BUDGET_BYTES,
      );
      seen.push(...page.entries.map((entry) => entry.name));
      offset = page.nextOffset;
    }
    expect(offset).toBeNull();
    expect(seen.sort()).toEqual(names.sort());
  });
});

test("credential stores under ~ are refused, also through a link", async () => {
  await fixture(async (storage, home) => {
    const ctx = { storage } as CommandContext;
    await fs.mkdir(path.join(home, ".ssh"));
    await fs.writeFile(path.join(home, ".ssh", "id_ed25519"), "PRIVATE");
    await fs.mkdir(path.join(home, ".claude"));
    await fs.writeFile(path.join(home, ".claude", ".credentials.json"), "{}");
    await fs.writeFile(path.join(home, ".claude", "settings.json"), "{}");
    await fs.mkdir(path.join(home, "dotfiles", "aws"), { recursive: true });
    await fs.writeFile(path.join(home, "dotfiles", "aws", "credentials"), "KEY");
    await fs.symlink(path.join(home, "dotfiles", "aws"), path.join(home, ".aws"));
    await fs.symlink(".ssh", path.join(home, "keys"));
    for (const input of [
      "~/.ssh",
      "~/.ssh/id_ed25519",
      "~/keys/id_ed25519",
      "~/.claude/.credentials.json",
      "~/.aws/credentials",
      "~/dotfiles/aws/credentials",
    ]) {
      for (const operation of ["list", "read"])
        await expect(read({ operation, path: input }, ctx)).rejects.toThrow("denied");
    }
    // The rest of ~ stays readable, names of protected folders included.
    expect(await read({ operation: "read", path: "~/.claude/settings.json" }, ctx)).toMatchObject({
      content: "{}",
    });
    expect(await read({ operation: "list", path: "~" }, ctx)).toMatchObject({
      entries: expect.arrayContaining([{ name: ".ssh", kind: "directory" }]),
    });
  });
});

test("a connected machine whose system domain predates home reads is refused", async () => {
  await fixture(async (command) => {
    await withTemporaryStorage(async (leaf) => {
      const network = new TestNodeNetwork();
      const localNode = await network.add("desk", { forceRegistration: true });
      const remoteNode = await network.add("remote");
      remoteNode.helloOverrides = { domains: { system: { min: 1, max: 1 } } };
      let served = 0;
      remoteNode.commands.set(name, async (args) => {
        served += 1;
        return read(args, { storage: leaf, nodes: remoteNode.service } as CommandContext);
      });
      const { nodeId } = await localNode.service.addNode({
        routes: [
          { id: "primary" as RouteId, kind: "https", enabled: true, origin: remoteNode.origin },
        ],
        token: remoteNode.token,
      });
      await waitUntil(() => localNode.service.link(nodeId)?.connected === true, "home node link");
      const ctx = { storage: command, nodes: localNode.service } as CommandContext;
      await expect(read({ operation: "read", path: "~/sample", nodeId }, ctx)).rejects.toThrow();
      expect(served).toBe(0);
    });
  });
});
