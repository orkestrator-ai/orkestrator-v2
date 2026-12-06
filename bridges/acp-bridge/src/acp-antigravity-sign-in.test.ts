import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { resolve } from "node:path";
import { nativeFetch, sharedBridge, temporaryDirectory } from "./acp-test-harness.js";

// Its own bridge: a recorded sign-in refusal is process-wide for a minute.
const shared = sharedBridge({ ACP_PROVIDER: "antigravity" });

describe("Antigravity without a login", () => {
  test("a refused session/new leaves a deferred session that reports sign-in required", async () => {
    await shared.agentEnv({ FAKE_ACP_NEW_AUTH_REQUIRED: "1" });
    const { base, headers } = shared;
    const created = await nativeFetch(`${base}/session/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    shared.track(id);
    const status = (await nativeFetch(`${base}/session/${id}/status`, { headers }).then(
      (response) => response.json(),
    )) as { readiness?: { state: string; message: string; signIn?: { hint?: string } } };
    expect(status.readiness).toMatchObject({
      state: "authentication-required",
      signIn: { hint: "Open a terminal and run agy acp --login." },
    });
    // Fixed text, never the agent's own words.
    expect(status.readiness?.message).toContain("agy acp --login");
    const auth = (await nativeFetch(`${base}/global/auth`, { headers }).then((response) =>
      response.json(),
    )) as { state: string };
    expect(auth.state).toBe("needs-auth");
  });
});

describe("Antigravity account catalogue", () => {
  const discovery = sharedBridge({ ACP_PROVIDER: "antigravity" });
  test("model discovery does not reuse a catalogue after the current login fails", async () => {
    const { base, headers } = discovery;
    const models = await nativeFetch(`${base}/global/models`, { headers });
    expect(models.ok).toBe(true);
    expect(((await models.json()) as { models: unknown[] }).models.length).toBeGreaterThan(0);
    await discovery.agentEnv({ FAKE_ACP_NEW_AUTH_REQUIRED: "1" });
    // The login fails on a session request; that refusal ends the reuse.
    const created = await nativeFetch(`${base}/session/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(created.status).toBe(201);
    discovery.track(((await created.json()) as { id: string }).id);
    const refused = await nativeFetch(`${base}/global/models`, { headers });
    expect(refused.status).toBe(401);
  });
});

describe("Antigravity model list reuse", () => {
  const discovery = sharedBridge({ ACP_PROVIDER: "antigravity" });
  test("listings in a row share one probe child", async () => {
    const file = resolve(await temporaryDirectory(), "initialize.jsonl");
    await discovery.agentEnv({ FAKE_ACP_INITIALIZE_REQUEST_FILE: file });
    const { base, headers } = discovery;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const models = await nativeFetch(`${base}/global/models`, { headers });
      expect(models.ok).toBe(true);
      expect(((await models.json()) as { models: unknown[] }).models.length).toBeGreaterThan(0);
    }
    const started = (await fs.readFile(file, "utf8")).trim().split("\n");
    expect(started).toHaveLength(1);
  });
});

describe("Antigravity catalogue probe and reuse boundaries", () => {
  test("a refusal during teardown expires the in-flight result and forces a fresh probe", async () => {
    const { AcpProcess, configureRefusal, listNormalizedModels } = await catalogueFixture();
    const enteredClose = Promise.withResolvers<void>();
    const releaseClose = Promise.withResolvers<void>();
    const closeOriginal = AcpProcess.prototype.close;
    const close = spyOn(AcpProcess.prototype, "close").mockImplementationOnce(async function (
      this: InstanceType<typeof AcpProcess>,
    ) {
      enteredClose.resolve();
      await releaseClose.promise;
      await closeOriginal.call(this);
    });
    const first = listNormalizedModels();
    // Also observe an unexpected early rejection while waiting for the gate.
    void first.catch(() => {});
    let separate: InstanceType<typeof AcpProcess> | undefined;
    try {
      await Promise.race([enteredClose.promise, first]);
      await configureRefusal();
      separate = new AcpProcess();
      await separate.initialize();
      await expect(separate.request("session/new", { cwd: process.cwd() }, 10_000)).rejects.toThrow(
        "agy acp --login",
      );
      releaseClose.resolve();
      await expect(first).rejects.toThrow("agy acp --login");
      await expect(listNormalizedModels()).rejects.toThrow("agy acp --login");
    } finally {
      releaseClose.resolve();
      await first.catch(() => {});
      await separate?.close();
      close.mockRestore();
    }
  });

  test("a model list expires at its reuse limit and when the clock goes backward", async () => {
    const { AcpProcess, ANTIGRAVITY_MODEL_REUSE_MS, listNormalizedModels } =
      await catalogueFixture();
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const initialize = spyOn(AcpProcess.prototype, "initialize");
    try {
      expect(await listNormalizedModels()).not.toHaveLength(0);
      clock.mockReturnValue(start + ANTIGRAVITY_MODEL_REUSE_MS - 1);
      expect(await listNormalizedModels()).not.toHaveLength(0);
      expect(initialize).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(start + ANTIGRAVITY_MODEL_REUSE_MS);
      expect(await listNormalizedModels()).not.toHaveLength(0);
      expect(initialize).toHaveBeenCalledTimes(2);
      clock.mockReturnValue(start);
      expect(await listNormalizedModels()).not.toHaveLength(0);
      expect(initialize).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
      initialize.mockRestore();
    }
  });
});

async function catalogueFixture() {
  const directory = await temporaryDirectory();
  const envFile = resolve(directory, "agent-env.json");
  const overrides = {
    ACP_PROVIDER: "antigravity",
    ACP_AGENT_PATH: resolve(import.meta.dir, "testing/fake-agent.ts"),
    ACP_PROVIDER_CONFIG: undefined,
    ACP_STATE_DIR: directory,
    ACP_MEASURE_COMMAND_CHANGES: "0",
    CWD: import.meta.dir,
    FAKE_ACP_ENV_FILE: envFile,
  };
  const previous = Object.entries(overrides).map(([key]) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // The agent env file is evaluated by the fake child, at process start.
  restoreCatalogueEnv = () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const { AcpProcess } = await import("./acp-context.js");
  const { resetAcpSignInStateForTests } = await import("./acp-credentials.js");
  const models = await import("./acp-persistence.js");
  resetAcpSignInStateForTests();
  return {
    AcpProcess,
    ...models,
    configureRefusal: () =>
      fs.writeFile(envFile, JSON.stringify({ FAKE_ACP_NEW_AUTH_REQUIRED: "1" })),
  };
}

let restoreCatalogueEnv: (() => void) | undefined;
afterEach(() => {
  restoreCatalogueEnv?.();
  restoreCatalogueEnv = undefined;
});
