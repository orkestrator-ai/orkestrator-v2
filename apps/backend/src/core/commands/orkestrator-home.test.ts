import { afterEach, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { withTemporaryStorage } from "../storage/test-support.js";
import { StorageService } from "../storage/service.js";
import { createCommandRegistry } from "./registry.js";
import type { CommandContext } from "./context.js";
import { NODE_ROUTING_EXCLUDED_COMMANDS } from "../nodes/node-routing.js";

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
