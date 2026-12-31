import { existsSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { LOCAL_SERVER_POLL_OVERRIDE_ENV } from "../src/core/commands/server-health.js";
import * as credentialModes from "../src/core/containers/credential-mode.js";
import { createCommandFixtures } from "./command-fixtures";

const {
  commandTesting,
  createCommandRegistry,
  createContext,
  createEnvironment,
  createHash,
  createTempDir,
  fs,
  path,
  withFakeDocker,
} = await createCommandFixtures();

type ServerStart = { hostPort: number; wasRunning: boolean; authToken: string };

const CURSOR_KEY = "fake-cursor-key";
const HELD_TOKEN = "H".repeat(43);

/**
 * A container whose bridge is already running and holds `FAKE_BRIDGE_TOKEN_FILE`.
 * `pkill` ends it; a launch writes nothing, so a token can only come from the
 * running bridge or from the start's own mint.
 */
const DOCKER_SCRIPT = `#!/bin/sh
case "$1" in
  inspect) printf 'running\\n'; exit 0 ;;
  port) printf '127.0.0.1:%s\\n' "$FAKE_BRIDGE_HOST_PORT"; exit 0 ;;
  exec)
    printf '%s\\n' "$*" >> "$FAKE_DOCKER_EXEC_LOG"
    case "$*" in
      *"/run/orkestrator-bridge/"*) exit 0 ;;
      *"ss -Hltne"*) exit 0 ;;
      *"cat > /tmp/.orkestrator-start-"*) cat > /dev/null; exit 0 ;;
      *setsid*) : > "$FAKE_BRIDGE_LAUNCHED"; exit 0 ;;
      *pkill*) : > "$FAKE_BRIDGE_STOPPED"; exit 0 ;;
      *"cat /tmp/"*"-bridge-token"*) cat "$FAKE_BRIDGE_TOKEN_FILE" 2>/dev/null || true; exit 0 ;;
      *"cat /tmp/orkestrator-ai/cursor-api-key-fingerprint"*)
        printf '%s' "$FAKE_CURSOR_FINGERPRINT"; exit 0 ;;
      *"cat /tmp/orkestrator-ai/claude-github-env-fingerprint"*)
        printf '%s' '${commandTesting.CLAUDE_GITHUB_ENV_FINGERPRINT}'; exit 0 ;;
    esac
    exit 0 ;;
esac
exit 0
`;

describe("reusing a container bridge that is slow to answer", () => {
  let modeSpy: ReturnType<typeof spyOn>;
  const previous = new Map<string, string | undefined>();
  const setEnv = (name: string, value: string) => {
    if (!previous.has(name)) previous.set(name, process.env[name]);
    process.env[name] = value;
  };

  beforeEach(() => {
    modeSpy = spyOn(credentialModes, "containerCredentialMode").mockResolvedValue("token-file");
    setEnv(LOCAL_SERVER_POLL_OVERRIDE_ENV, "5");
    setEnv("ORKESTRATOR_LOG_LEVEL", "warn,bridge=debug");
  });
  afterEach(() => {
    modeSpy.mockRestore();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    previous.clear();
  });

  /** Starts `provider` once; the bridge misses its first `missed` health checks. */
  async function start(provider: string, missed: number, heldToken: string | null) {
    const stateDir = await createTempDir(`ork-${provider}-slow-bridge-`);
    const file = (name: string) => path.join(stateDir, name);
    if (heldToken) await fs.writeFile(file("token"), heldToken);
    setEnv("FAKE_BRIDGE_TOKEN_FILE", file("token"));
    setEnv("FAKE_BRIDGE_LAUNCHED", file("launched"));
    setEnv("FAKE_BRIDGE_STOPPED", file("stopped"));
    setEnv(
      "FAKE_CURSOR_FINGERPRINT",
      `sdk:${createHash("sha256").update(CURSOR_KEY).digest("hex")}`,
    );

    const containerId = `container-${provider}-slow`;
    const { context } = createContext(
      createEnvironment({
        id: `env-${provider}-slow`,
        environmentType: "containerized",
        containerId,
        status: "running",
      }),
      { globalConfig: { cursorApiKey: CURSOR_KEY, enabledAgentPlatforms: [provider] } },
    );

    let checks = 0;
    const answers = () => {
      checks += 1;
      if (existsSync(file("launched"))) return true;
      return checks > missed && !existsSync(file("stopped"));
    };
    const bridge = http.createServer((request, response) => {
      if (!answers()) {
        request.socket.destroy();
        return;
      }
      // Only Claude's start checks the token it is about to return.
      const refused =
        request.url === "/global/auth-check" &&
        request.headers["x-orkestrator-claude-token"] !== heldToken;
      response.writeHead(refused ? 401 : 200).end();
    });
    await new Promise<void>((resolve, reject) => {
      bridge.once("error", reject);
      bridge.listen(0, "127.0.0.1", resolve);
    });
    const hostPort = (bridge.address() as AddressInfo).port;
    setEnv("FAKE_BRIDGE_HOST_PORT", String(hostPort));
    let started: ServerStart | undefined;
    const captured = captureLogs();
    try {
      await withFakeDocker(DOCKER_SCRIPT, async () => {
        started = (await createCommandRegistry().get(`start_${provider}_server`)?.(
          { containerId },
          context,
        )) as ServerStart;
      });
      return {
        hostPort,
        started,
        launched: existsSync(file("launched")),
        stopped: existsSync(file("stopped")),
      };
    } finally {
      captured.restore();
      bridge.closeAllConnections();
      await new Promise<void>((resolve) => bridge.close(() => resolve()));
    }
  }

  for (const provider of ["pi", "cursor", "grok", "codex", "claude"]) {
    // One miss is an ordinary pause. Two outlast a single probe and the recheck
    // before a launch. Four use up the whole wait, so only that recheck finds it.
    test.each([1, 2, 4])(
      `${provider} keeps the running bridge and its token after %s missed health checks`,
      async (missed) => {
        const result = await start(provider, missed, HELD_TOKEN);
        expect(result.started).toEqual({
          hostPort: result.hostPort,
          wasRunning: true,
          authToken: HELD_TOKEN,
        });
        expect(result).toMatchObject({ launched: false, stopped: false });
      },
    );

    // The Claude start's own replacement cases are in commands-registry-servers.
    if (provider === "claude") continue;
    test(`${provider} replaces a late bridge that holds no token`, async () => {
      const result = await start(provider, 1, null);
      expect(result.started).toMatchObject({ hostPort: result.hostPort, wasRunning: false });
      expect(result.started?.authToken).toMatch(/^okb_/);
      expect(result).toMatchObject({ launched: true, stopped: true });
    });
  }
});
