import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ModelRuntime } from "./pi-sdk.js";
import {
  literalConfigValue,
  readSettingsInput,
  runSettingsLogin,
  SETTINGS_LOGIN_EXIT,
  settingsLogin,
} from "./settings-login.js";

type Runtime = Parameters<typeof settingsLogin>[2];
type Interaction = Parameters<Runtime["login"]>[2];
type Options = Parameters<Runtime["login"]>[3];

async function withRoot<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "worker-pi-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A runtime whose provider login is `flow`, run against the real adapter. */
function fakeRuntime(
  flow: (interaction: Interaction, options: Options) => Promise<unknown>,
): Runtime & { stored: unknown[] } {
  const stored: unknown[] = [];
  return {
    stored,
    async login(_id, _type, interaction, options) {
      const credential = await flow(interaction, options);
      stored.push(credential);
      return credential as never;
    },
    async logout() {},
  };
}

async function run(
  providerId: string,
  action: string,
  runtime: Runtime,
  inputs: string[] = [],
  signal?: AbortSignal,
) {
  const lines: string[] = [];
  await settingsLogin(
    providerId,
    action,
    runtime,
    async () => inputs.shift() ?? "",
    (line) => lines.push(line),
    { signal, login: { getDeviceId: () => "6f1c1c1e-5b84-4c1c-9f0b-0d7e2c9a4b11" } },
  );
  return lines;
}

test("Pi writes and removes a key in its own store without printing the value", async () => {
  await withRoot(async (root) => {
    const authPath = join(root, "auth.json");
    const runtime = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: false,
    });
    const lines = await run("anthropic", "api-key", runtime, ["fixture-secret"]);
    expect(JSON.parse(await readFile(authPath, "utf8")).anthropic).toMatchObject({
      type: "api_key",
      key: "fixture-secret",
    });
    await run("anthropic", "logout", runtime);
    expect(await readFile(authPath, "utf8")).not.toContain("fixture-secret");
    expect(lines).toEqual([]);
  });
});

test("a key is stored as a literal: no command runs and no environment is read", async () => {
  await withRoot(async (root) => {
    const authPath = join(root, "auth.json");
    const marker = join(root, "PWNED");
    const keys = [`!touch ${marker}`, "$HOME", "${HOME}x", "a$$b$!c", "plain!$"];
    for (const key of keys) {
      const runtime = await ModelRuntime.create({
        authPath,
        modelsPath: null,
        allowModelNetwork: false,
      });
      await run("anthropic", "api-key", runtime, [key]);
      const stored = JSON.parse(await readFile(authPath, "utf8")).anthropic.key as string;
      expect(stored).toBe(literalConfigValue(key));
      // A fresh runtime resolves every stored key while it loads; that is
      // where an unescaped `!` command ran.
      const reread = await ModelRuntime.create({
        authPath,
        modelsPath: null,
        allowModelNetwork: false,
      });
      expect(reread.getProviderAuthStatus("anthropic").source).toBe("stored");
    }
    expect(existsSync(marker)).toBe(false);
  });
});

test("literal encoding follows Pi's escapes", () => {
  expect(literalConfigValue("sk-plain")).toBe("sk-plain");
  expect(literalConfigValue("!cmd")).toBe("$!cmd");
  expect(literalConfigValue("$HOME")).toBe("$$HOME");
  expect(literalConfigValue("!$x")).toBe("$!$$x");
  expect(literalConfigValue("a!b")).toBe("a!b");
});

test("Pi selects a headless method and forwards only device instructions", async () => {
  const runtime = fakeRuntime(async (interaction) => {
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
    interaction.notify({ type: "progress", message: "private progress" });
    interaction.notify({
      type: "device_code",
      verificationUri: "https://auth.openai.com/codex/device",
      userCode: "ABCD-EFGH",
    });
    return { type: "oauth" };
  });
  expect(await run("openai-codex", "oauth", runtime)).toEqual([
    'ORK_LOGIN {"url":"https://auth.openai.com/codex/device","userCode":"ABCD-EFGH"}\n',
  ]);
});

test("OpenAI's ChatGPT sign-in gets the installation's device ID and takes the pasted redirect", async () => {
  const runtime = fakeRuntime(async (interaction, options) => {
    // pi-ai 1.9.1 throws before showing a URL when this is missing.
    expect(options?.getDeviceId?.()).toMatch(/^[0-9a-f-]{36}$/);
    interaction.notify({ type: "auth_url", url: "https://auth.openai.com/oauth/authorize?x=1" });
    const pasted = await interaction.prompt({ type: "manual_code", message: "Paste" });
    expect(pasted).toBe("http://localhost:1455/auth/callback?code=c&state=s");
    return { type: "oauth" };
  });
  const lines = await run("openai", "oauth", runtime, [
    "http://localhost:1455/auth/callback?code=c&state=s",
  ]);
  expect(lines).toEqual([
    'ORK_LOGIN {"url":"https://auth.openai.com/oauth/authorize?x=1","needsCode":true}\n',
  ]);
  expect(runtime.stored).toHaveLength(1);
});

test("the default device ID is Pi's own, stable across operations", async () => {
  await withRoot(async (root) => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;
    try {
      const seen: string[] = [];
      const createRuntime = async () =>
        fakeRuntime(async (_interaction, options) => {
          seen.push(options!.getDeviceId!());
          return { type: "oauth" };
        });
      for (let attempt = 0; attempt < 2; attempt++)
        expect(
          await runSettingsLogin("openai", "oauth", {
            createRuntime,
            input: new PassThrough(),
            output: () => undefined,
          }),
        ).toBe(SETTINGS_LOGIN_EXIT.SAVED);
      expect(seen[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(seen[1]).toBe(seen[0]);
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });
});

test("Anthropic picks copy-code and forwards its authorize link", async () => {
  const url = "https://claude.ai/oauth/authorize?code=true&client_id=c&response_type=code&state=v";
  const runtime = fakeRuntime(async (interaction) => {
    expect(
      await interaction.prompt({
        type: "select",
        message: "Select Anthropic login method:",
        options: [
          { id: "browser", label: "Browser login (default)" },
          { id: "copy_code", label: "Copy code login (headless)" },
        ],
      }),
    ).toBe("copy_code");
    interaction.notify({ type: "auth_url", url, instructions: "private" });
    expect(await interaction.prompt({ type: "manual_code", message: "Paste" })).toBe("code#v");
    return { type: "oauth" };
  });
  expect(await run("anthropic", "oauth", runtime, ["code#v"])).toEqual([
    `ORK_LOGIN ${JSON.stringify({ url, needsCode: true })}\n`,
  ]);
});

test("Google AI Ultra's own notice is not forwarded (the backend shows a fixed one)", async () => {
  const runtime = fakeRuntime(async (interaction) => {
    interaction.notify({ type: "auth_url", url: "https://accounts.google.com/o/oauth2/v2/auth" });
    interaction.notify({
      type: "info",
      message: "Google may log and review prompts and responses.",
      links: [{ label: "terms", url: "https://ai.google.dev/gemini-api/terms" }],
    });
    await interaction.prompt({ type: "manual_code", message: "Paste" });
    return { type: "oauth" };
  });
  const lines = await run("google-ai-ultra", "oauth", runtime, ["http://127.0.0.1/cb?state=s"]);
  expect(lines).toEqual([
    'ORK_LOGIN {"url":"https://accounts.google.com/o/oauth2/v2/auth","needsCode":true}\n',
  ]);
});

test.each([
  [
    "a method choice before the key (Amazon Bedrock)",
    async (interaction: Interaction) => {
      await interaction.prompt({
        type: "select",
        message: "method",
        options: [{ id: "bearer-token", label: "Bearer token" }],
      });
      return { type: "api_key", key: await interaction.prompt({ type: "secret", message: "k" }) };
    },
  ],
  [
    "an account ID after the key (Cloudflare)",
    async (interaction: Interaction) => {
      const key = await interaction.prompt({ type: "secret", message: "k" });
      const accountId = await interaction.prompt({ type: "text", message: "account" });
      return { type: "api_key", key, env: { CLOUDFLARE_ACCOUNT_ID: accountId } };
    },
  ],
])("a key setup with %s is refused before anything is stored", async (_name, flow) => {
  const runtime = fakeRuntime(flow);
  const error = await run("amazon-bedrock", "api-key", runtime, ["fixture-secret"]).catch(
    (cause: unknown) => cause,
  );
  expect(error).toMatchObject({ exitCode: SETTINGS_LOGIN_EXIT.NEEDS_MORE });
  expect(runtime.stored).toEqual([]);
  expect(
    await runSettingsLogin("amazon-bedrock", "api-key", {
      createRuntime: async () => fakeRuntime(flow),
      input: (async function* () {
        yield "fixture-secret\n";
      })(),
      output: () => undefined,
    }),
  ).toBe(SETTINGS_LOGIN_EXIT.NEEDS_MORE);
});

test("a store change whose local snapshot refresh failed is reported saved", async () => {
  const synchronizationError = Object.assign(new Error("fixture-secret in provider output"), {
    name: "CredentialSynchronizationError",
  });
  const lines: string[] = [];
  for (const action of ["api-key", "logout"]) {
    const exit = await runSettingsLogin("anthropic", action, {
      createRuntime: async () => ({
        login: async () => {
          throw synchronizationError;
        },
        logout: async () => {
          throw synchronizationError;
        },
      }),
      input: (async function* () {
        yield "fixture-secret\n";
      })(),
      output: (line) => lines.push(line),
    });
    expect(exit).toBe(SETTINGS_LOGIN_EXIT.SAVED);
  }
  expect(lines.join("")).not.toContain("fixture-secret");
});

test("a cancel stops a login waiting for its code without storing anything", async () => {
  const controller = new AbortController();
  const input = new PassThrough();
  const runtime = fakeRuntime(async (interaction) => {
    interaction.notify({ type: "auth_url", url: "https://example.test/auth" });
    const code = await interaction.prompt({ type: "manual_code", message: "Paste" });
    return { type: "oauth", code };
  });
  const exit = runSettingsLogin("openai", "oauth", {
    createRuntime: async () => runtime,
    input,
    output: () => controller.abort(),
    signal: controller.signal,
  });
  expect(await exit).toBe(SETTINGS_LOGIN_EXIT.CANCELLED);
  expect(runtime.stored).toEqual([]);
});

test("the input reader takes one bounded line and refuses a closed or oversized pipe", async () => {
  const signal = new AbortController().signal;
  const from = (...chunks: string[]) =>
    (async function* () {
      yield* chunks;
    })();
  expect(await readSettingsInput(from("  abc", "def  \nrest"), signal)).toBe("abcdef");
  await expect(readSettingsInput(from("no newline"), signal)).rejects.toThrow("Missing");
  await expect(readSettingsInput(from("x".repeat(8194)), signal)).rejects.toThrow("too large");
  // 8,192 characters plus the newline is the largest accepted line.
  expect(await readSettingsInput(from("y".repeat(8192) + "\n"), signal)).toHaveLength(8192);
});

test("an unknown action exits 1 without creating a runtime", async () => {
  let created = false;
  expect(
    await runSettingsLogin("openai", "bogus", {
      createRuntime: async () => {
        created = true;
        return fakeRuntime(async () => ({}));
      },
    }),
  ).toBe(SETTINGS_LOGIN_EXIT.FAILED);
  expect(created).toBe(false);
});

test("the entry point's --settings-login branch answers with an exit code and never serves", () => {
  // `bogus` fails validation before Pi or a network is touched; a branch that
  // fell through to start() would bind a port and never exit on its own.
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dir, "index.ts"), "--settings-login", "openai", "bogus"],
    {
      cwd: import.meta.dir,
      env: { ...process.env, PI_BRIDGE_LIBRARY_ONLY: "", PI_BRIDGE_PORT: "1" },
      timeout: 20_000,
      encoding: "utf8",
    },
  );
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
});
