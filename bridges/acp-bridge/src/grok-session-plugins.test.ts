import { expect, test } from "bun:test";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { CAPABILITY_SESSION_PLUGINS_DIR_ENV } from "@orkestrator/protocol/capability-resources";
import {
  capabilityTreeDigest,
  readSessionPluginTree,
} from "@orkestrator/protocol/node/capability-session-plugin";
import { nativeFetch, spawnBridge, stopChild, temporaryDirectory } from "./acp-test-harness.js";

test("native Grok receives only its owning session's verified plugin on new and load", async () => {
  const root = await temporaryDirectory();
  const stateDirectory = await temporaryDirectory();
  const requests = join(root, "requests.jsonl");
  const auth = join(root, "auth.json");
  const directory = join(root, "a".repeat(40));
  const skill = "skills/private-skill/SKILL.md";
  await mkdir(join(directory, ".claude-plugin"), { recursive: true });
  await mkdir(join(directory, "skills", "private-skill"), { recursive: true });
  await writeFile(
    join(directory, ".claude-plugin", "plugin.json"),
    '{"name":"orkestrator-session"}',
  );
  await writeFile(join(directory, skill), "approved skill");
  const binding = {
    directory,
    treeDigest: capabilityTreeDigest((await readSessionPluginTree(directory, root)).files),
  };
  const options = {
    stateDirectory,
    env: {
      ACP_PROVIDER: "grok",
      CWD: root,
      GROK_AUTH_FILE: auth,
      XAI_API_KEY: undefined,
      GROK_AUTH_PROVIDER_COMMAND: undefined,
      FAKE_ACP_GROK_PLUGIN_CAPABILITY: "1",
      FAKE_ACP_SESSION_REQUEST_FILE: requests,
      [CAPABILITY_SESSION_PLUGINS_DIR_ENV]: root,
    },
  };
  let bridge = await spawnBridge(options);
  const post = (path: string, body: object) =>
    nativeFetch(bridge.base + path, {
      method: "POST",
      headers: bridge.headers,
      body: JSON.stringify(body),
    });
  const readRequests = async () =>
    (await readFile(requests, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { method: string; native: boolean; meta?: { pluginDirs?: string[] } },
      );

  const owner = await post("/session/create", {
    clientSessionKey: "owner",
    capabilityPluginBindings: [binding],
  });
  expect(owner.status).toBe(201);
  const { id } = (await owner.json()) as { id: string };
  await writeFile(auth, "{}");
  expect((await post(`/session/${id}/attach`, {})).status).toBe(200);
  expect((await post("/session/create", { clientSessionKey: "sibling" })).status).toBe(201);
  const [ownerNew, sibling] = await readRequests();
  expect(ownerNew).toMatchObject({ method: "session/new", native: true });
  expect(ownerNew?.meta?.pluginDirs).toHaveLength(1);
  expect(await readFile(join(ownerNew!.meta!.pluginDirs![0]!, skill), "utf8")).toBe(
    "approved skill",
  );
  expect(sibling?.meta?.pluginDirs).toBeUndefined();
  expect((await post(`/session/${id}/prompt`, { prompt: "without the binding" })).status).toBe(409);
  expect(
    (
      await post(`/session/${id}/prompt`, {
        prompt: "read-only",
        readOnly: true,
        capabilityPluginBindings: [binding],
      })
    ).status,
  ).toBe(409);
  expect((await post(`/session/${id}/fork`, {})).status).toBe(409);

  await stopChild(bridge.child);
  await expect(access(ownerNew!.meta!.pluginDirs![0]!)).rejects.toMatchObject({ code: "ENOENT" });
  bridge = await spawnBridge(options);
  expect((await post(`/session/${id}/attach`, {})).status).toBe(200);
  const load = (await readRequests()).at(-1);
  expect(load).toMatchObject({ method: "session/load", native: true });
  expect(load?.meta?.pluginDirs).toHaveLength(1);
  expect(await readFile(join(load!.meta!.pluginDirs![0]!, skill), "utf8")).toBe("approved skill");

  await stopChild(bridge.child);
  bridge = await spawnBridge({
    ...options,
    env: { ...options.env, FAKE_ACP_GROK_PLUGIN_CAPABILITY: undefined },
  });
  expect((await post(`/session/${id}/attach`, {})).status).toBe(409);
  expect(await readRequests()).toHaveLength(3);
});
