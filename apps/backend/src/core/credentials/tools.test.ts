import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFile, mkdir, symlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { AgentToolsServer, type AgentToolConnection } from "../agent-tools.js";
import { FakeOpenCode2Server } from "../opencode2/fake-server.test-support.js";
import { openCode2TabMcpServer } from "../opencode2/permissions.js";
import { OpenCode2Provider } from "../opencode2/provider.js";
import {
  createCredentialHarness,
  fakeSpawner,
  TEST_SECRET,
  type CredentialHarness,
} from "./service-test-support.js";

/**
 * The credential tools on the real agent tool server: who gets them, that
 * the caller is the credential's tab and never an argument, and that no
 * answer carries a value.
 */

const CREDENTIAL_TOOLS = [
  "request_credential",
  "get_credential_request",
  "list_credential_grants",
  "run_with_credential",
  "http_request_with_credential",
  "get_credential_operation",
  "cancel_credential_operation",
];

let h: CredentialHarness;
let server: AgentToolsServer;

beforeEach(async () => {
  const spawner = fakeSpawner(({ env }) => ({ stdout: `got ${env.API_TOKEN ?? "nothing"}\n` }));
  h = await createCredentialHarness({ spawnProcess: spawner.spawnProcess });
  server = new AgentToolsServer(h.storage, "127.0.0.1");
  await server.start();
  server.setCredentialToolHost(h.service);
});

afterEach(async () => {
  await server.stop();
  await h.close();
});

async function call(tabId: string | undefined, method: string, params?: Record<string, unknown>) {
  return callConnection(server.connection("env-1", "project-1", "host", tabId), method, params);
}

async function callConnection(
  { url, token }: AgentToolConnection,
  method: string,
  params?: Record<string, unknown>,
) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
  const text = await response.text();
  const line = text.startsWith("{")
    ? text
    : text
        .split("\n")
        .find((entry) => entry.startsWith("data: "))
        ?.slice("data: ".length);
  return {
    raw: text,
    body: JSON.parse(line ?? "{}") as {
      result?: {
        tools?: { name: string }[];
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
        content?: { text: string }[];
      };
    },
  };
}

async function stubbedRelease(worktree: string) {
  const repository = resolve(import.meta.dir, "../../../../..");
  const bin = join(worktree, "bin");
  const version = "2.30.0-beta";
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const config = Bun.TOML.parse(await Bun.file(join(repository, "mise.toml")).text()) as {
    tasks: Record<string, unknown>;
  };
  const taskNames = ["release:publish", "publish:cli", "smoke:cli"];
  await mkdir(bin);
  await writeFile(
    join(worktree, "mise.toml"),
    Bun.TOML.stringify({
      tasks: Object.fromEntries(taskNames.map((name) => [name, config.tasks[name]])),
    }),
  );
  for (const file of [
    "electron-builder.release.config.ts",
    "scripts/release-desktop.ts",
    "scripts/release-workflow.ts",
    "scripts/arch-package-check.ts",
    "scripts/arch-package-dependencies.ts",
    "scripts/publish-cli.ts",
    "scripts/mac-update-feed.ts",
    "scripts/release-approval.ts",
  ]) {
    const destination = join(worktree, file);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(repository, file), destination);
  }
  for (const name of ["protocol", "toolchain"]) {
    const directory = join(worktree, "packages", name);
    await mkdir(directory, { recursive: true });
    await symlink(join(repository, "packages", name, "src"), join(directory, "src"), "dir");
  }
  await writeFile(join(worktree, "package.json"), JSON.stringify({ version, build: {} }));
  await mkdir(join(worktree, "packages", "cli"));
  await writeFile(join(worktree, "packages", "cli", "package.json"), JSON.stringify({ version }));
  const packageSha256 = "c".repeat(64);
  const archRun = (status: string, conclusion: string) =>
    JSON.stringify([
      {
        databaseId: 1,
        displayTitle: `Check the Arch package of v${version} (${packageSha256})`,
        status,
        conclusion,
        url: "https://example.invalid/runs/1",
      },
    ]);
  const archRunListed = join(worktree, "arch-run-listed");
  const stubs = {
    bun: `case "$*" in
      'run --cwd packages/cli smoke:pack') echo smoke-stub ;;
      'publish --cwd packages/cli --access public --tag beta')
        test "$NPM_CONFIG_TOKEN" = '${TEST_SECRET}' || exit 87
        echo npm-stub ;;
      'scripts/release-desktop.ts '*|scripts/publish-cli.ts) exec "$FIXTURE_REAL_BUN" "$@" ;;
      *) exit 88 ;;
    esac`,
    git: `case "$1" in
      status) ;;
      rev-parse) echo '${sha}' ;;
      ls-remote) printf '%s\\t%s\\n' '${sha}' "$3" ;;
      -C) exit 1 ;;
      *) exit 88 ;;
    esac`,
    gh: `case "$1 $2" in
      'api --paginate') echo '{"id":100,"tag":"v${version}","draft":true,"assets":["app.dmg","app.zip","app.AppImage","app.pacman","toolchain-pins.json","beta-mac.yml","beta-linux.yml"]}' ;;
      'api repos/orkestrator-ai/orkestrator-v2/releases/100/assets?per_page=100') echo '{"id":700,"name":"app.pacman","digest":"sha256:${packageSha256}"}' ;;
      # The Arch package check is in flight at the first look and has passed at the next.
      'run list')
        if [ -e '${archRunListed}' ]; then echo '${archRun("completed", "success")}'
        else : >'${archRunListed}'; echo '${archRun("in_progress", "")}'; fi ;;
      'release download') echo 'minimumSystemVersion: "22.0.0"' ;;
      'release edit') echo release-edit-stub ;;
      *) exit 88 ;;
    esac`,
    curl: "exit 22",
  };
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  }
  const mise = Bun.which("mise");
  if (!mise) throw new Error("mise is required to run the release task fixture");
  await symlink(mise, join(bin, "mise"));
  return {
    PATH: [bin, "/usr/bin", "/bin"].join(delimiter),
    FIXTURE_REAL_BUN: process.execPath,
    MISE_TRUSTED_CONFIG_PATHS: worktree,
    MISE_GLOBAL_CONFIG_FILE: join(worktree, "mise-global.toml"),
    MISE_SYSTEM_CONFIG_FILE: join(worktree, "mise-system.toml"),
  };
}

describe("credential tools", () => {
  test("both tab-scoped and environment-wide (OpenCode) connections list them", async () => {
    for (const tabId of ["tab-1", undefined]) {
      const listed = await call(tabId, "tools/list");
      const names = listed.body.result?.tools?.map((tool) => tool.name) ?? [];
      for (const name of CREDENTIAL_TOOLS) expect(names).toContain(name);
    }
  });

  test("an environment-wide request shows on the tab it names, and its grant works for every tab", async () => {
    const asked = await call(undefined, "tools/call", {
      name: "request_credential",
      arguments: {
        label: "API token",
        purpose: "Run the integration tests",
        use: "command",
        envVar: "API_TOKEN",
        tabId: "tab-2",
        waitSeconds: 0,
      },
    });
    const requestId =
      (asked.body.result?.structuredContent as { requestId: string } | undefined)?.requestId ??
      "missing";
    const onTab = h.service.tabSnapshot({ environmentId: "env-1", tabId: "tab-2" });
    expect(onTab.requests.map((each) => each.id)).toEqual([requestId]);
    expect(h.service.tabSnapshot({ environmentId: "env-1", tabId: "tab-1" }).requests).toEqual([]);
    const [pending] = onTab.requests;
    const { grant } = await h.service.approve({
      requestId: pending!.id,
      revision: pending!.revision,
      source: { kind: "value", value: TEST_SECRET },
    });
    for (const tabId of [undefined, "tab-1"]) {
      const run = await call(tabId, "tools/call", {
        name: "run_with_credential",
        arguments: { grantId: grant.id, command: "make test", waitSeconds: 20 },
      });
      expect(run.body.result?.structuredContent).toMatchObject({ state: "succeeded" });
      expect(run.raw).not.toContain(TEST_SECRET);
    }
  });

  test("an environment-wide request without a tab id shows on every tab", async () => {
    const asked = await call(undefined, "tools/call", {
      name: "request_credential",
      arguments: {
        label: "Key",
        purpose: "x",
        use: "command",
        envVar: "API_TOKEN",
        waitSeconds: 0,
      },
    });
    const requestId =
      (asked.body.result?.structuredContent as { requestId: string } | undefined)?.requestId ??
      "missing";
    for (const tabId of ["tab-1", "tab-2"]) {
      const snapshot = h.service.tabSnapshot({ environmentId: "env-1", tabId });
      expect(snapshot.requests.map((each) => each.id)).toEqual([requestId]);
    }
  });

  test("request, approve and run: the agent sees a grant and filtered output only", async () => {
    const asked = await call("tab-1", "tools/call", {
      name: "request_credential",
      arguments: {
        label: "API token",
        purpose: "Run the integration tests",
        use: "command",
        envVar: "API_TOKEN",
        waitSeconds: 0,
        // Not an input of the tool: the caller is always the credential's tab.
        tabId: "tab-2",
      },
    });
    const request = asked.body.result?.structuredContent as { requestId: string; state: string };
    expect(request.state).toBe("pending");
    const snapshot = h.service.tabSnapshot({ environmentId: "env-1", tabId: "tab-1" });
    expect(snapshot.requests.map((each) => each.id)).toContain(request.requestId);

    const [pending] = snapshot.requests;
    await h.service.approve({
      requestId: pending!.id,
      revision: pending!.revision,
      source: { kind: "value", value: TEST_SECRET },
    });
    const status = await call("tab-1", "tools/call", {
      name: "get_credential_request",
      arguments: { requestId: request.requestId, waitSeconds: 0 },
    });
    const granted = status.body.result?.structuredContent as {
      state: string;
      grant: { grantId: string };
    };
    expect(granted.state).toBe("granted");

    const run = await call("tab-1", "tools/call", {
      name: "run_with_credential",
      arguments: { grantId: granted.grant.grantId, command: "make test", waitSeconds: 20 },
    });
    expect(run.body.result?.structuredContent).toMatchObject({
      state: "succeeded",
      stdout: "got [redacted]\n",
    });
    expect(run.raw).not.toContain(TEST_SECRET);
    expect(status.raw).not.toContain(TEST_SECRET);
  });

  test("another tab of the environment sees and uses the grant", async () => {
    const request = await h.service.requestAccess(h.caller, {
      label: "API token",
      purpose: "x",
      use: "command",
      bindingName: "API_TOKEN",
    });
    const { grant } = await h.service.approve({
      requestId: request.id,
      revision: request.revision,
      source: { kind: "value", value: TEST_SECRET },
    });
    const listed = await call("tab-2", "tools/call", {
      name: "list_credential_grants",
      arguments: {},
    });
    const grants =
      (listed.body.result?.structuredContent as { grants: { grantId: string }[] } | undefined)
        ?.grants ?? [];
    expect(grants.map((each) => each.grantId)).toEqual([grant.id]);
    const run = await call("tab-2", "tools/call", {
      name: "run_with_credential",
      arguments: { grantId: grant.id, command: "true", waitSeconds: 20 },
    });
    expect(run.body.result?.structuredContent).toMatchObject({ state: "succeeded" });
  });

  test("an approved saved npm credential reaches the local release tasks", async () => {
    const command = "mise run release:publish -- --npm-local";
    const env = await stubbedRelease(h.worktree);
    h.setLaunch({ target: "worktree", cwd: h.worktree, env, shell: "/bin/sh" });
    // Keep all workstation commands in the fixture. A non-login shell keeps
    // the stub PATH, and the real mise task graph runs the real release scripts.
    const spawner = fakeSpawner(({ args, env }) => {
      if (args[1] !== command) return { code: 88 };
      const result = Bun.spawnSync(["/bin/sh", "-c", command], {
        cwd: h.worktree,
        env,
        timeout: 5_000,
      });
      return {
        code: result.exitCode ?? 1,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    });
    const service = h.restart({ spawnProcess: spawner.spawnProcess });
    server.setCredentialToolHost(service);
    const saved = await service.createConnection({
      name: "npm publish token",
      value: TEST_SECRET,
      projectIds: ["project-1"],
    });
    const tool = (name: string, args: Record<string, unknown>) =>
      call("tab-1", "tools/call", { name, arguments: args });
    const asked = await tool("request_credential", {
      label: "npm publish token",
      purpose: "Publish the tagged Orkestrator release from this Mac",
      use: "command",
      envVar: "NPM_CONFIG_TOKEN",
      suggestedConnection: saved.name,
      command,
      waitSeconds: 0,
    });
    const request = asked.body.result?.structuredContent as { requestId: string; state: string };
    expect(request.state).toBe("pending");
    const { requestId } = request;
    const status = () => tool("get_credential_request", { requestId, waitSeconds: 0 });
    expect((await status()).body.result?.structuredContent).toMatchObject({ state: "pending" });
    expect(spawner.spawned).toHaveLength(0);
    const pending = service.tabSnapshot({ environmentId: "env-1", tabId: "tab-1" }).requests[0]!;
    await service.approve({
      requestId,
      revision: pending.revision,
      source: { kind: "connection", connectionId: saved.id },
    });
    const granted = (await status()).body.result?.structuredContent as {
      state: string;
      grant: { grantId: string; source: string };
    };
    expect(granted).toMatchObject({
      state: "granted",
      grant: { source: "saved: npm publish token" },
    });
    const run = await tool("run_with_credential", {
      grantId: granted.grant.grantId,
      command,
      timeoutSeconds: 3600,
      idempotencyKey: "release-publish-fixture",
      waitSeconds: 20,
    });
    const result = run.body.result?.structuredContent;
    expect(result).toMatchObject({ state: "succeeded", exitCode: 0 });
    expect(result?.stdout).toContain("smoke-stub");
    expect(result?.stdout).toContain("Publishing with the npm token in NPM_CONFIG_TOKEN.");
    expect(result?.stdout).toContain("npm-stub");
    expect(result?.stdout).toContain("release-edit-stub");
    expect(run.raw).not.toContain("browser approval");
    expect(run.raw).not.toContain(TEST_SECRET);
  }, 10_000);
});

test("a native OpenCode read-only turn denies credential dispatch at the provider and MCP", async () => {
  const fake = new FakeOpenCode2Server();
  const provider = new OpenCode2Provider(fake.client(), { monitorEvents: false });
  try {
    const sessionId = await provider.createSession("build", "Fixture");
    const grants = await Promise.all(
      ["command", "http"].map(async (use) => {
        const request = await h.service.requestAccess(h.caller, {
          label: "Fixture token",
          purpose: "Fixture",
          use,
          bindingName: "API_TOKEN",
          hosts: ["api.example.com"],
        });
        return (
          await h.service.approve({
            requestId: request.id,
            revision: request.revision,
            source: { kind: "value", value: TEST_SECRET },
          })
        ).grant;
      }),
    );
    const connection = server.connection("env-1", "project-1", "host", h.caller.tabId);
    await provider.send(sessionId, "Review only", {
      requestId: "fixture-review",
      readOnly: true,
      agentMcp: connection,
    });
    const config = fake.mcp.get(openCode2TabMcpServer(sessionId))?.config as {
      headers: { Authorization: string };
    };
    const token = config.headers.Authorization.replace(/^Bearer /u, "");
    expect(token === connection.readOnlyToken && token !== connection.token).toBe(true);
    const list = await callConnection({ url: connection.url, token }, "tools/list");
    expect(list.body.result?.tools?.some(({ name }) => CREDENTIAL_TOOLS.includes(name))).toBe(
      false,
    );
    const operations = [
      { name: "run_with_credential", arguments: { grantId: grants[0]!.id, command: "fixture" } },
      {
        name: "http_request_with_credential",
        arguments: {
          grantId: grants[1]!.id,
          method: "POST",
          url: "https://api.example.com",
          body: "fixture",
        },
      },
    ];
    for (const operation of operations) {
      const permissions = fake.calls
        .filter((call) => call.method === "PATCH" && call.path === `/api/session/${sessionId}`)
        .flatMap((call) => (call.body as { permissions?: unknown[] }).permissions ?? []);
      expect(permissions).toContainEqual({
        action: `*_${operation.name}`,
        resource: "*",
        effect: "deny",
      });
      const rejected = await callConnection(
        { url: connection.url, token },
        "tools/call",
        operation,
      );
      expect(rejected.body.result?.isError ?? "error" in rejected.body).toBe(true);
    }
    expect(h.service.overview().operations).toEqual([]);
    expect(h.service.overview().grants.every((grant) => grant.uses === 0)).toBe(true);
  } finally {
    await provider.dispose();
    fake.stop();
  }
});

test("a tmux connection has no credential tools and keeps ordinary tools", async () => {
  const connection = server.connection("env-1", "project-1", "host", "tmux-1", {
    credentialsDisabled: true,
  });
  const result = await callConnection(connection, "tools/list");
  const names = result.body.result?.tools?.map(({ name }) => name) ?? [];
  expect(names.length).toBeGreaterThan(0);
  expect(names.some((name) => CREDENTIAL_TOOLS.includes(name))).toBe(false);
  server.revokeTab("env-1", "tmux-1");
  expect((await callConnection(connection, "tools/list")).body.result).toBeUndefined();
});
