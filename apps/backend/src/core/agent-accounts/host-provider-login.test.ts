import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import type { HostProviderLoginProgress } from "@orkestrator/protocol/agent-accounts";
import type { CommandContext } from "../commands/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import { portableInputRevisionDirectory, stagePortableInputs } from "../portable-inputs.js";
import { BackendRuntime } from "../backend-runtime.js";
import { startAgentAccountLogin } from "./accounts.js";
import { grokDevicePrompt } from "./host-provider-login.js";

const registry = createCommandRegistry();
let root: string;
let context: CommandContext;
const saved = new Map<string, string | undefined>();
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "worker-provider-"));
  for (const [name, value] of Object.entries({
    HOME: root,
    CODEX_HOME: path.join(root, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(root, ".claude"),
    GROK_HOME: path.join(root, ".grok"),
    XAI_API_KEY: "",
    GROK_AUTH_PROVIDER_COMMAND: "",
    GROK_AUTH_METHOD_ID: "",
    ORKESTRATOR_PORTABLE_WORKER: "1",
  })) {
    saved.set(name, process.env[name]);
    process.env[name] = value;
  }
  context = {
    appRoot: root,
    resourceRoot: root,
    toolchainBinDir: root,
    storage: {
      getDataDir: () => root,
      agentAccounts: { loadAgentAccounts: async () => ({ active: {} }) },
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
 while [ ! -f approve ]; do sleep 0.02; done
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
 while [ ! -f confirm ]; do sleep 0.02; done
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
    await writeFile(path.join(root, "confirm"), "");
    expect((await completed(platform)).state).toBe("succeeded");
    await expect(readFile(path.join(root, "fixture-login"))).rejects.toThrow("ENOENT");
  },
);
