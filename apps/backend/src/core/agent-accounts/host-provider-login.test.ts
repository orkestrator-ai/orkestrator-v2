import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import type { HostProviderLoginProgress } from "@orkestrator/protocol/agent-accounts";
import type { CommandContext } from "../commands/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import { portableInputRevisionDirectory, stagePortableInputs } from "../portable-inputs.js";
import { BackendRuntime } from "../backend-runtime.js";
import { startAgentAccountLogin } from "./accounts.js";
import {
  GOOGLE_AI_ULTRA_NOTICE,
  grokDevicePrompt,
  HostProviderLogins,
  piPrompt,
} from "./host-provider-login.js";
import {
  waitForFileCommand,
  waitForFileScript,
} from "../../../../../tests/helpers/fake-script-wait.js";

const registry = createCommandRegistry();
let root: string;
let context: CommandContext;
let accounts: { active: Record<string, string>; loginGeneration?: Record<string, string> };
const saved = new Map<string, string | undefined>();
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "worker-provider-"));
  for (const [name, value] of Object.entries({
    HOME: root,
    CODEX_HOME: path.join(root, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(root, ".claude"),
    GROK_HOME: path.join(root, ".grok"),
    PI_CODING_AGENT_DIR: "",
    XAI_API_KEY: "",
    GROK_AUTH_PROVIDER_COMMAND: "",
    GROK_AUTH_METHOD_ID: "",
    ORKESTRATOR_PORTABLE_WORKER: "1",
  })) {
    saved.set(name, process.env[name]);
    process.env[name] = value;
  }
  accounts = { active: {} };
  context = {
    appRoot: root,
    resourceRoot: root,
    toolchainBinDir: root,
    storage: {
      getDataDir: () => root,
      loadConfig: async () => ({ global: {} }),
      loadEnvironments: async () => [],
      agentAccounts: {
        loadAgentAccounts: async () => accounts,
        mutateAgentAccounts: async (
          change: (store: typeof accounts) => { store: typeof accounts; result: unknown },
        ) => {
          const { store, result } = change(accounts);
          accounts = store;
          return result;
        },
      },
    },
    runtime: new BackendRuntime({ emit: () => undefined }),
    emit: () => {},
  } as unknown as CommandContext;
});
afterEach(async () => {
  context.runtime.shutdown();
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});

async function fake(name: string, body: string) {
  await writeFile(path.join(root, name), "#!/bin/sh\nset -eu\n" + body, { mode: 0o700 });
}
async function call(verb: string, platform: string, args: Record<string, unknown> = {}) {
  const result = await registry.get(verb + "_host_provider_login")!({ platform, ...args }, context);
  expect(JSON.stringify(result)).not.toContain("fixture-secret");
  return result as HostProviderLoginProgress;
}
async function wait(platform: string, ready: (state: HostProviderLoginProgress) => boolean) {
  const deadline = Date.now() + 4000;
  do {
    const progress = await call("get", platform);
    if (ready(progress)) return progress;
    await Bun.sleep(10);
  } while (Date.now() < deadline);
  throw new Error("Login did not reach the expected state.");
}
const status = (platform: string) =>
  registry.get("get_agent_sign_in_status")!({ platform }, context);
const completed = (platform: string) => wait(platform, (p) => p.state !== "pending");

test("Grok device auth survives polling, feeds local and container logins, and signs out on the worker", async () => {
  await fake(
    "grok",
    `
 if [ "$1" = logout ]; then rm "$GROK_HOME/auth.json"; exit; fi
 [ "$*" = "login --device-auth" ]
 echo 'To sign in, open this URL in your browser:' >&2
 echo '  https://auth.x.ai/device?user_code=ABCD-1234' >&2
 echo 'Confirm this code in your browser:' >&2
 echo '  ABCD-1234' >&2
 ${waitForFileScript("approve")}
 mkdir -p "$GROK_HOME"
 echo '{"grok":{"access_token":"fixture-secret","refresh_token":"private-refresh"}}' > "$GROK_HOME/auth.json"
 `,
  );
  expect(await status("grok")).toMatchObject({ state: "signed-out" });
  const start = await call("start", "grok", { action: "oauth" });
  const prompt = await wait("grok", (p) => Boolean(p.url));
  expect(prompt).toMatchObject({
    operationId: start.operationId,
    url: "https://auth.x.ai/device?user_code=ABCD-1234",
    userCode: "ABCD-1234",
  });
  expect((await call("cancel", "grok", { operationId: "stale" })).state).toBe("pending");
  await writeFile(path.join(root, "approve"), "");
  expect((await completed("grok")).state).toBe("succeeded");
  expect(await status("grok")).toMatchObject({ state: "signed-in", signOut: true });
  expect(await registry.get("read_host_agent_sign_ins")!({}, context)).toMatchObject({
    grok: { state: "signed-in" },
  });
  const stage = async (id: string) => {
    const { revision } = await stagePortableInputs(root, id, new Set(["grok"]), {
      home: root,
      agentTest: false,
    });
    return readFile(
      path.join(portableInputRevisionDirectory(root, id, revision), "grok-home/auth.json"),
      "utf8",
    );
  };
  const staged = await stage("first");
  expect(staged).toContain("fixture-secret");
  expect(staged).not.toContain("private-refresh");
  await call("start", "grok", { action: "logout" });
  expect((await completed("grok")).state).toBe("succeeded");
  expect(await status("grok")).toMatchObject({ state: "signed-out" });
  await expect(stage("second")).rejects.toThrow("ENOENT");
});

test("a Grok sign-in cannot open a page on the machine it runs on", async () => {
  // Every way Grok has of opening one resolves to Orkestrator's no-op.
  await fake(
    "grok",
    `
 case "$BROWSER" in *" "*|"") exit 3;; esac
 for opener in "$BROWSER" open xdg-open; do command -v "$opener" >> "$HOME/openers"; done
 echo 'https://auth.x.ai/device' >&2
 echo 'Then enter this code: ABCD-1234' >&2
 `,
  );
  await call("start", "grok", { action: "oauth" });
  expect((await completed("grok")).state).toBe("succeeded");
  const openers = (await readFile(path.join(root, "openers"), "utf8")).trim().split("\n");
  const shim = path.join(root, "agent-accounts", ".login-shim");
  expect(openers).toEqual(
    ["orkestrator-no-browser", "open", "xdg-open"].map((name) => path.join(shim, name)),
  );
});

test("on a Mac, Grok's sign-in is started through the page blocker and its sign-out is not", async () => {
  await fake("grok", "exit 0\n");
  const { hostLogins } = context.runtime.accounts;
  hostLogins.loginHost = { platform: "darwin", exists: () => true };
  // The command the slot is handed, never run: this may not be a Mac.
  const prepared: Array<{ executable: string; args: string[] }> = [];
  const start = spyOn(hostLogins, "start").mockImplementation((_platform, _action, prepare) => {
    void prepare().then(({ executable, args }) => prepared.push({ executable, args }));
    return { state: "pending" };
  });
  try {
    for (const action of ["oauth", "logout"]) {
      const count = prepared.length;
      await call("start", "grok", { action });
      const deadline = Date.now() + 4_000;
      while (prepared.length === count && Date.now() < deadline) await Bun.sleep(5);
    }
  } finally {
    start.mockRestore();
  }
  const grok = path.join(root, "grok");
  expect(prepared).toEqual([
    {
      executable: "/usr/bin/sandbox-exec",
      args: ["-p", "(version 1)(allow default)(deny lsopen)", grok, "login", "--device-auth"],
    },
    { executable: grok, args: ["logout"] },
  ]);
});

test("a Mac that cannot block the page refuses Grok's sign-in before starting it", async () => {
  await fake("grok", 'echo "$*" >> "$HOME/started"\n');
  context.runtime.accounts.hostLogins.loginHost = { platform: "darwin", exists: () => false };
  expect(await status("grok")).toMatchObject({ hostSignIn: { available: false } });
  await expect(call("start", "grok", { action: "oauth" })).rejects.toThrow(
    "grok login --device-auth",
  );
  expect((await call("get", "grok")).state).toBe("idle");
  expect(await Bun.file(path.join(root, "started")).exists()).toBe(false);
});

test("Antigravity uses no-browser, binds paste-back to one attempt and verifies status on the machine", async () => {
  await fake(
    "antigravity",
    `
 if [ "$*" = "login --status" ]; then test -f "$HOME/approved"; exit; fi
 if [ "$*" = logout ]; then rm "$HOME/approved"; exit; fi
 [ "$*" = "login --no-browser" ]
 echo 'https://accounts.google.com/o/oauth2/v2/auth?state=fake'
 read -r code
 [ "$code" = "fixture-secret" ]
 touch "$HOME/approved"
 `,
  );
  await call("start", "antigravity", { action: "oauth" });
  const { operationId } = await wait("antigravity", (p) => !!p.needsCode);
  await expect(
    call("submit", "antigravity", { operationId: "stale", code: "fixture-secret" }),
  ).rejects.toThrow("not waiting");
  await call("submit", "antigravity", { operationId, code: "fixture-secret" });
  expect((await completed("antigravity")).state).toBe("succeeded");
  expect(await status("antigravity")).toMatchObject({ state: "signed-in" });
  await call("start", "antigravity", { action: "logout" });
  expect((await completed("antigravity")).state).toBe("succeeded");
  expect(await status("antigravity")).toMatchObject({ state: "signed-out" });
});

test("never sends arbitrary Grok output or a polling token to Settings", async () => {
  expect(
    grokDevicePrompt(
      "https://auth.x.ai/device?device_code=private\nThen enter this code: ABCD-EFGH\n",
    ),
  ).toBeUndefined();
  expect(grokDevicePrompt("https://auth.x.ai/device\nThen enter this code: ABCD-EFGH\n")).toEqual({
    url: "https://auth.x.ai/device",
    userCode: "ABCD-EFGH",
  });
  await fake("grok", "echo 'Error fixture-secret' >&2\nexit 1");
  await call("start", "grok", { action: "oauth" });
  expect((await completed("grok")).state).toBe("failed");
});

test("Pi keys travel by stdin only, cancellation stops a waiting browser login", async () => {
  const bridge = path.join(root, "bridges/pi-bridge");
  await mkdir(path.join(bridge, "dist"), { recursive: true });
  await writeFile(
    path.join(bridge, "dist/index.js"),
    `
 if(process.argv.slice(2).includes("fixture-secret"))process.exit(2);
 if(process.argv[4]==="api-key"){
   const key=await Bun.stdin.text();
   process.exit(key.trim()==="fixture-secret"?0:1);
 }
 process.stdout.write('ORK_LOGIN {"url":"https://auth.openai.com/codex/device","userCode":"FAKE-CODE"}\\n');
 await Bun.stdin.text();
 `,
  );
  await call("start", "pi", { action: "api-key", providerId: "openai", apiKey: "fixture-secret" });
  expect((await completed("pi")).state).toBe("succeeded");
  await call("start", "pi", { action: "oauth", providerId: "openai" });
  const { operationId } = await wait("pi", (p) => p.userCode === "FAKE-CODE");
  await call("cancel", "pi", { operationId });
  expect(await completed("pi")).toEqual({ state: "idle" });
});

test.each(["claude", "codex"] as const)(
  "only a portable worker can clear its %s host login and the operation excludes sign-in",
  async (platform) => {
    await fake(
      platform,
      `
 [ "$*" = "${platform === "claude" ? "auth logout" : "logout"}" ]
 ${waitForFileScript("confirm")}
 rm "$HOME/fixture-login"
 `,
    );
    await writeFile(path.join(root, "fixture-login"), "fixture-secret");
    process.env.ORKESTRATOR_PORTABLE_WORKER = "0";
    await expect(call("start", platform, { action: "logout" })).rejects.toThrow("Accounts");
    process.env.ORKESTRATOR_PORTABLE_WORKER = "1";
    await call("start", platform, { action: "logout" });
    await expect(
      startAgentAccountLogin(context, platform, { executable: path.join(root, platform) }),
    ).rejects.toThrow("Wait for sign-out");
    const before = accounts.loginGeneration?.[platform];
    const stale = context.runtime.localServers.markLoginStale.bind(context.runtime.localServers);
    const staleMarked: string[] = [];
    context.runtime.localServers.markLoginStale = (name: string) => {
      staleMarked.push(name);
      stale(name);
    };
    await writeFile(path.join(root, "confirm"), "");
    const done = await completed(platform);
    // Success is visible only after the new generation was written: every
    // delivery that captured the removed login re-checks it and stops.
    expect(done.state).toBe("succeeded");
    expect(accounts.loginGeneration?.[platform]).toBeString();
    expect(accounts.loginGeneration?.[platform]).not.toBe(before);
    expect(staleMarked).toContain(platform);
    await expect(readFile(path.join(root, "fixture-login"))).rejects.toThrow("ENOENT");
  },
);

test("a portable worker's Codex sign-out removes the login new containers are staged from", async () => {
  await mkdir(path.join(root, ".codex"), { recursive: true });
  await writeFile(
    path.join(root, ".codex", "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "fixture-secret" }),
  );
  await fake("codex", '[ "$*" = logout ]\nrm "$CODEX_HOME/auth.json"');
  const stage = async (id: string) => {
    const { revision } = await stagePortableInputs(root, id, new Set(["codex"]), {
      home: root,
      agentTest: false,
    });
    const directory = portableInputRevisionDirectory(root, id, revision);
    const glob = new Bun.Glob("**/auth.json");
    const texts: string[] = [];
    for await (const file of glob.scan({ cwd: directory, dot: true }))
      texts.push(await readFile(path.join(directory, file), "utf8"));
    return texts.join("\n");
  };
  expect(await stage("before")).toContain("fixture-secret");
  await call("start", "codex", { action: "logout" });
  expect((await completed("codex")).state).toBe("succeeded");
  expect(await stage("after").catch(() => "")).not.toContain("fixture-secret");
});

test("a failed host sign-out keeps the login generation", async () => {
  await fake("claude", "exit 1");
  await call("start", "claude", { action: "logout" });
  expect((await completed("claude")).state).toBe("failed");
  expect(accounts.loginGeneration).toBeUndefined();
});

test("Pi forwards Anthropic's code=true flag but never an authorization code", () => {
  const line = (url: string) => `ORK_LOGIN ${JSON.stringify({ url, needsCode: true })}\n`;
  const anthropic =
    "https://claude.ai/oauth/authorize?code=true&client_id=c&response_type=code&state=v";
  expect(piPrompt(line(anthropic))).toEqual({ url: anthropic, needsCode: true });
  for (const url of [
    "https://claude.ai/oauth/authorize?code=abc&state=v",
    "https://claude.ai/oauth/authorize?code=true&code=true",
    "https://claude.ai/oauth/authorize?code=TRUE",
    "https://claude.ai/other?code=true",
    "https://evil.test/oauth/authorize?code=true",
    "https://auth.openai.com/oauth/authorize?code=true",
    "https://claude.ai/oauth/authorize?code=true&access_token=a",
    "https://accounts.google.com/o/oauth2/v2/auth?id_token=a",
  ])
    expect(piPrompt(line(url))).toBeUndefined();
});

/** A fake Pi bridge child. It exits like the real one: 0 saved, 3 cancelled. */
async function fakePi(body: string) {
  const bridge = path.join(root, "bridges/pi-bridge");
  await mkdir(path.join(bridge, "dist"), { recursive: true });
  await writeFile(
    path.join(bridge, "dist/index.js"),
    `
 import { existsSync, writeFileSync } from "node:fs";
 const root = ${JSON.stringify(root)};
 const [provider, action] = process.argv.slice(3);
 process.on("SIGTERM", () => {
   writeFileSync(root + "/terminated", "");
   process.exit(existsSync(root + "/committed") ? 0 : 3);
 });
 ${body}
 setInterval(() => {}, 1000);
 `,
  );
}
const PI_DEVICE =
  'process.stdout.write(\'ORK_LOGIN {"url":"https://auth.openai.com/codex/device","userCode":"FAKE-CODE"}\\n\');';

test("a Pi cancel lets the child stop cooperatively and reports idle when nothing was saved", async () => {
  await fakePi(PI_DEVICE);
  await call("start", "pi", { action: "oauth", providerId: "openai-codex" });
  const { operationId } = await wait("pi", (p) => p.userCode === "FAKE-CODE");
  const cancelling = await call("cancel", "pi", { operationId });
  expect(cancelling).toMatchObject({ state: "pending", cancelling: true });
  expect(await completed("pi")).toEqual({ state: "idle" });
  expect(await Bun.file(path.join(root, "terminated")).exists()).toBe(true);
});

test("a Pi cancel that lands after the write reports the saved login, not idle", async () => {
  await fakePi(PI_DEVICE);
  await call("start", "pi", { action: "oauth", providerId: "openai-codex" });
  const { operationId } = await wait("pi", (p) => p.userCode === "FAKE-CODE");
  await writeFile(path.join(root, "committed"), "");
  await call("cancel", "pi", { operationId });
  expect(await completed("pi")).toMatchObject({ state: "succeeded", operationId });
});

test("a Pi key setup that needs more than one value says so, and known ones are refused up front", async () => {
  await fakePi("process.exit(action === 'api-key' ? 4 : 1);");
  await call("start", "pi", { action: "api-key", providerId: "openai", apiKey: "fixture-secret" });
  expect(await completed("pi")).toMatchObject({
    state: "failed",
    error: expect.stringContaining("needs more than an API key"),
  });
  await expect(
    call("start", "pi", {
      action: "api-key",
      providerId: "amazon-bedrock",
      apiKey: "fixture-secret",
    }),
  ).rejects.toThrow("needs more than an API key");
  expect((await call("get", "pi")).state).toBe("failed");
});

test("Google AI Ultra's browser step carries the fixed data-use notice, other providers none", async () => {
  await fakePi(
    'process.stdout.write(\'ORK_LOGIN {"url":"https://accounts.google.com/o/oauth2/v2/auth?state=s","needsCode":true}\\n\');',
  );
  await call("start", "pi", { action: "oauth", providerId: "google-ai-ultra" });
  const ultra = await wait("pi", (p) => Boolean(p.url));
  expect(ultra).toMatchObject(GOOGLE_AI_ULTRA_NOTICE);
  await call("cancel", "pi", { operationId: ultra.operationId });
  await completed("pi");
  await call("start", "pi", { action: "oauth", providerId: "openai" });
  const other = await wait("pi", (p) => Boolean(p.url));
  expect(other.notice).toBeUndefined();
});

test.each([
  ["grok", "GROK_HOME"],
  ["pi", "PI_CODING_AGENT_DIR"],
] as const)(
  "%s sign-in is refused when %s moves the store away from what containers are staged from",
  async (platform, name) => {
    process.env[name] = path.join(root, "elsewhere");
    // What a client reads before it offers the sign-in at all.
    expect(await status(platform)).toMatchObject({
      hostSignIn: { available: false, reason: expect.stringContaining(name) },
    });
    await expect(
      call("start", platform, {
        action: "oauth",
        ...(platform === "pi" ? { providerId: "openai" } : {}),
      }),
    ).rejects.toThrow(name);
    expect((await call("get", platform)).state).toBe("idle");
  },
);

describe("HostProviderLogins timing", () => {
  let logins: HostProviderLogins;
  afterEach(() => logins.shutdown());
  const sh = (script: string) => async () => ({
    executable: "/bin/sh",
    args: ["-c", script],
    env: process.env,
    cwd: root,
  });
  const marker = (name: string) => Bun.file(path.join(root, name)).exists();
  async function settle(platform: "pi" | "grok" = "pi") {
    const deadline = Date.now() + 4000;
    while (logins.progress(platform).state === "pending" && Date.now() < deadline)
      await Bun.sleep(10);
    return logins.progress(platform);
  }
  const prompt = `printf 'ORK_LOGIN {"url":"https://auth.openai.com/x","needsCode":true}\\n'`;
  const loop = waitForFileCommand("never-written", '"$PWD"');
  const trap = (exit: number) => `trap 'touch terminated; exit ${exit}' TERM`;

  test("a login that never shows its browser step expires and its child is stopped", async () => {
    logins = new HostProviderLogins({ promptMs: 100 });
    logins.start("pi", "oauth", sh(`${trap(3)}; ${loop}`), () => undefined);
    expect(await settle()).toMatchObject({
      state: "failed",
      error: "Sign-in expired. Start it again.",
    });
    expect(await marker("terminated")).toBe(true);
  });

  test("an approval that never comes expires after its own, longer limit", async () => {
    logins = new HostProviderLogins({ promptMs: 100, approvalMs: 300 });
    const started = Date.now();
    logins.start("pi", "oauth", sh(`${trap(3)}; ${prompt}; ${loop}`), () => undefined);
    while (!logins.progress("pi").needsCode) await Bun.sleep(10);
    expect(await settle()).toMatchObject({ state: "failed" });
    // The browser step replaced the 100 ms prompt limit with the approval
    // limit, so the attempt lived at least that long.
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  });

  test("a write that finishes while the login expires is reported saved", async () => {
    logins = new HostProviderLogins({ promptMs: 100, approvalMs: 100 });
    logins.start("pi", "oauth", sh(`${trap(0)}; ${prompt}; ${loop}`), () => undefined);
    expect(await settle()).toMatchObject({ state: "succeeded" });
  });

  test("unbounded output without a browser step is cut off", async () => {
    logins = new HostProviderLogins();
    logins.start(
      "grok",
      "oauth",
      sh(`${trap(3)}; head -c 70000 /dev/zero | tr '\\0' x; ${loop}`),
      () => undefined,
    );
    expect(await settle("grok")).toMatchObject({ state: "failed" });
  });

  test("a child that ignores the stop request is killed after the grace period", async () => {
    logins = new HostProviderLogins({ stopGraceMs: 100 });
    const { operationId } = logins.start(
      "pi",
      "oauth",
      sh(`trap '' TERM; ${prompt}; ${loop}`),
      () => undefined,
    );
    while (!logins.progress("pi").url) await Bun.sleep(10);
    expect(logins.cancel("pi", operationId!)).toMatchObject({ cancelling: true });
    expect(await settle()).toEqual({ state: "idle" });
  });

  test("shutdown asks a Pi child to stop rather than killing it mid-write", async () => {
    logins = new HostProviderLogins();
    logins.start("pi", "oauth", sh(`${trap(3)}; ${prompt}; ${loop}`), () => undefined);
    while (!logins.progress("pi").url) await Bun.sleep(10);
    logins.shutdown();
    const deadline = Date.now() + 4000;
    while (!(await marker("terminated")) && Date.now() < deadline) await Bun.sleep(10);
    expect(await marker("terminated")).toBe(true);
    expect(() => logins.start("pi", "oauth", sh("true"), () => undefined)).toThrow("shutting down");
  });

  test("success waits for the completion work before it is shown", async () => {
    logins = new HostProviderLogins();
    const release = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    logins.start("grok", "logout", sh("true"), () => {
      reached.resolve();
      return release.promise;
    });
    // The child has exited and the completion work is running.
    await reached.promise;
    expect(logins.progress("grok").state).toBe("pending");
    release.resolve();
    expect(await settle("grok")).toMatchObject({ state: "succeeded" });
  });
});
