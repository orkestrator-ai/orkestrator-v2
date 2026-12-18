import { test, expect } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "./pi-sdk.js";
import { settingsLogin } from "./settings-login.js";

test("Pi writes and removes a key in its own store without printing the value", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-pi-"));
  try {
    const authPath = join(root, "auth.json");
    const runtime = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: false,
    });
    const lines: string[] = [];
    const run = (action: string) =>
      settingsLogin(
        "anthropic",
        action,
        runtime,
        async () => "fixture-secret",
        (line) => lines.push(line),
      );
    await run("api-key");
    expect(JSON.parse(await readFile(authPath, "utf8")).anthropic).toMatchObject({
      type: "api_key",
      key: "fixture-secret",
    });
    await run("logout");
    expect(await readFile(authPath, "utf8")).not.toContain("fixture-secret");
    expect(lines).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi selects a headless method and forwards only device instructions", async () => {
  const lines: string[] = [];
  const runtime: Pick<ModelRuntime, "login" | "logout"> = {
    async login(_id, _type, interaction) {
      const method = await interaction.prompt({
        type: "select",
        message: "Choose",
        options: [
          { id: "browser", label: "Browser" },
          { id: "device_code", label: "Remote" },
        ],
      });
      expect(method).toBe("device_code");
      interaction.notify({ type: "info", message: "private" });
      interaction.notify({
        type: "device_code",
        verificationUri: "https://auth.openai.com/codex/device",
        userCode: "ABCD-EFGH",
      });
      return { type: "api_key", key: "fixture-secret" };
    },
    async logout() {},
  };
  await settingsLogin(
    "openai",
    "oauth",
    runtime,
    async () => "",
    (line) => lines.push(line),
  );
  expect(lines).toEqual([
    'ORK_LOGIN {"url":"https://auth.openai.com/codex/device","userCode":"ABCD-EFGH"}\n',
  ]);
});
