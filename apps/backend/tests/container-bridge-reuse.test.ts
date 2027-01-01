import { existsSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import {
  containerBridgeAnswers,
  type ContainerBridgeStart,
  reuseOrStartContainerBridge,
} from "../src/core/commands/containers.js";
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
const ROTATED_TOKEN = "R".repeat(43);

/**
 * A container whose bridge is already running and holds `FAKE_BRIDGE_TOKEN_FILE`.
 * `pkill` ends it; a launch writes nothing, so a token can only come from the
 * running bridge or from the start's own mint. `FAKE_ROOT_CREDENTIAL`, when it
 * exists, is what root's token file and socket scan say, and reading it is noted
 * in `FAKE_ROOT_CREDENTIAL.read`.
 */
const DOCKER_SCRIPT = `#!/bin/sh
case "$1" in
  inspect) printf 'running\\n'; exit 0 ;;
  port) printf '127.0.0.1:%s\\n' "$FAKE_BRIDGE_HOST_PORT"; exit 0 ;;
  exec)
    printf '%s\\n' "$*" >> "$FAKE_DOCKER_EXEC_LOG"
    case "$*" in
      *"cat /run/orkestrator-bridge/"*)
        if [ -f "$FAKE_ROOT_CREDENTIAL" ]; then
          cat "$FAKE_ROOT_CREDENTIAL"
          : > "$FAKE_ROOT_CREDENTIAL.read"
        fi
        exit 0 ;;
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

/** Root's token file, then its scan of the port: one socket, and the recorded one. */
function rootCredential(token: string, socket: string, recorded: string): string {
  const [inode, cookie] = socket.split(":");
  return [
    token,
    "",
    `listener-record ${recorded}`,
    `listener-socket LISTEN 0 512 0.0.0.0:4101 0.0.0.0:* uid:1000 ino:${inode} sk:${cookie} <->`,
    "listener-scan-complete",
    "",
  ].join("\n");
}

interface SlowBridge {
  /** How many `/global/auth-check` requests get no answer. */
  missedAuthChecks?: number;
  /** What the running bridge accepts, when that is not the token it is on file with. */
  acceptedToken?: string;
  /** Root's file at first, and after it was read once while the bridge was silent. */
  root?: { before: string; after: string };
  /** Signs the container in to this Claude account before the start. */
  switchToAccount?: string;
}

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
  async function start(
    provider: string,
    missed: number,
    heldToken: string | null,
    slow: SlowBridge = {},
  ) {
    const stateDir = await createTempDir(`ork-${provider}-slow-bridge-`);
    const file = (name: string) => path.join(stateDir, name);
    if (heldToken) await fs.writeFile(file("token"), heldToken);
    if (slow.root) await fs.writeFile(file("root"), slow.root.before);
    setEnv("FAKE_ROOT_CREDENTIAL", file("root"));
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
      {
        dataDir: stateDir,
        globalConfig: { cursorApiKey: CURSOR_KEY, enabledAgentPlatforms: [provider] },
      },
    );
    if (slow.switchToAccount) {
      const home = path.join(stateDir, "agent-accounts", "claude", slow.switchToAccount);
      await fs.mkdir(home, { recursive: true });
      await fs.writeFile(path.join(home, ".claude.json"), "{}");
      const active = { claude: slow.switchToAccount };
      context.storage.agentAccounts.loadAgentAccounts = (async () => ({
        version: 1,
        accounts: [],
        active,
      })) as never;
    }

    let checks = 0;
    let authChecks = 0;
    const answers = () => {
      checks += 1;
      if (existsSync(file("launched"))) return true;
      return checks > missed && !existsSync(file("stopped"));
    };
    const accepted = slow.acceptedToken ?? heldToken;
    let rootChanged = false;
    const handle = async (request: http.IncomingMessage, response: http.ServerResponse) => {
      if (!answers()) {
        request.socket.destroy();
        return;
      }
      if (slow.root && !rootChanged) {
        // Silent until the start has looked at root's file, which then changes.
        while (!existsSync(`${file("root")}.read`)) {
          if (response.destroyed) return;
          await Bun.sleep(5);
        }
        rootChanged = true;
        await fs.writeFile(file("root"), slow.root.after);
      }
      if (request.url !== "/global/auth-check" || existsSync(file("launched"))) {
        response.writeHead(200).end();
        return;
      }
      // Only Claude's start checks the token it is about to return.
      authChecks += 1;
      if (authChecks <= (slow.missedAuthChecks ?? 0)) {
        request.socket.destroy();
        return;
      }
      response
        .writeHead(request.headers["x-orkestrator-claude-token"] === accepted ? 200 : 401)
        .end();
    };
    const bridge = http.createServer((request, response) => void handle(request, response));
    await new Promise<void>((resolve, reject) => {
      bridge.once("error", reject);
      bridge.listen(0, "127.0.0.1", resolve);
    });
    const hostPort = (bridge.address() as AddressInfo).port;
    setEnv("FAKE_BRIDGE_HOST_PORT", String(hostPort));
    let started: ServerStart | undefined;
    let execLog = "";
    const captured = captureLogs();
    try {
      await withFakeDocker(DOCKER_SCRIPT, async (logs) => {
        started = (await createCommandRegistry().get(`start_${provider}_server`)?.(
          { containerId },
          context,
        )) as ServerStart;
        execLog = await fs.readFile(logs.exec, "utf8");
      });
      return {
        hostPort,
        started,
        authChecks,
        execLog,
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

  // Four misses leave the bridge to the recheck before a launch.
  test.each([
    [0, 1],
    [0, 2],
    [4, 1],
  ])(
    "claude keeps its bridge after %s missed health checks and %s missed token checks",
    async (missed, missedAuthChecks) => {
      const result = await start("claude", missed, HELD_TOKEN, { missedAuthChecks });
      expect(result.started).toEqual({
        hostPort: result.hostPort,
        wasRunning: true,
        authToken: HELD_TOKEN,
      });
      expect(result).toMatchObject({
        launched: false,
        stopped: false,
        authChecks: missedAuthChecks + 1,
      });
    },
  );

  test("claude replaces a bridge that refuses the token on file, without asking again", async () => {
    const result = await start("claude", 0, HELD_TOKEN, { acceptedToken: ROTATED_TOKEN });
    expect(result.started).toMatchObject({ hostPort: result.hostPort, wasRunning: false });
    expect(result.started?.authToken).toMatch(/^okb_/);
    expect(result).toMatchObject({ launched: true, stopped: true, authChecks: 1 });
  });

  test("a socket that changed while the bridge was silent never gets the token", async () => {
    const result = await start("pi", 1, null, {
      root: {
        before: rootCredential(HELD_TOKEN, "7:a1", "7:a1"),
        after: rootCredential(HELD_TOKEN, "8:b2", "7:a1"),
      },
    });
    expect(result.started).toMatchObject({ hostPort: result.hostPort, wasRunning: false });
    expect(result.started?.authToken).toMatch(/^okb_/);
    expect(result).toMatchObject({ launched: true, stopped: true });
  });

  test("a token that changed while the bridge was silent is read again", async () => {
    const result = await start("pi", 1, null, {
      root: {
        before: rootCredential(HELD_TOKEN, "7:a1", "7:a1"),
        after: rootCredential(ROTATED_TOKEN, "8:b2", "8:b2"),
      },
    });
    expect(result.started).toEqual({
      hostPort: result.hostPort,
      wasRunning: true,
      authToken: ROTATED_TOKEN,
    });
    expect(result).toMatchObject({ launched: false, stopped: false });
  });

  test("an account switch stops an idle bridge that missed its health check", async () => {
    const accountId = "11111111-2222-4333-8444-555555555555";
    const result = await start("claude", 1, HELD_TOKEN, { switchToAccount: accountId });
    const stopped = result.execLog.indexOf("pkill -f '[c]laude-bridge/dist/index.js'");
    const marked = result.execLog.indexOf(`printf '%s' '${accountId}'`);
    expect(stopped).toBeGreaterThanOrEqual(0);
    expect(marked).toBeGreaterThan(stopped);
    expect(result.started).toMatchObject({ hostPort: result.hostPort, wasRunning: false });
    expect(result.started?.authToken).toMatch(/^okb_/);
    expect(result).toMatchObject({ launched: true, stopped: true });
  });
});

describe("waiting for a container bridge that missed a health check", () => {
  /** Answers health checks from `answers`, then with a miss; the pause never ends unless told to. */
  function probes(answers: boolean[]) {
    let checks = 0;
    return {
      checkHealth: async () => answers[checks++] ?? false,
      checks: () => checks,
    };
  }
  const soon = async () => undefined;

  test("ends at once when the bridge is gone", async () => {
    const { checkHealth, checks } = probes([]);
    const paused = Promise.withResolvers<void>();
    expect(
      await containerBridgeAnswers("container", "pi", 1, {
        checkHealth,
        delay: () => paused.promise,
        isGone: async () => true,
      }),
    ).toBe(false);
    paused.resolve();
    await Bun.sleep(0);
    // The pause it left behind does not lead to another probe.
    expect(checks()).toBe(2);
  });

  test("does not wait for Docker once the bridge answers, and ends that read", async () => {
    let signal: AbortSignal | undefined;
    expect(
      await containerBridgeAnswers("container", "pi", 1, {
        ...probes([false, false, true]),
        delay: soon,
        isGone: (_container, _kind, options) => {
          signal = options?.signal;
          return new Promise(() => undefined);
        },
      }),
    ).toBe(true);
    expect(signal?.aborted).toBe(true);
  });

  test("a Docker read that fails is not a bridge that is gone", async () => {
    const isGone = async () => {
      throw new Error("Command timed out");
    };
    const late = probes([false, false, false, true]);
    expect(
      await containerBridgeAnswers("container", "pi", 1, { ...late, delay: soon, isGone }),
    ).toBe(true);
    const silent = probes([]);
    expect(
      await containerBridgeAnswers("container", "pi", 1, { ...silent, delay: soon, isGone }),
    ).toBe(false);
    expect(silent.checks()).toBe(4);
  });
});

describe("a bridge that answers again after it was replaced", () => {
  /** Every launch finds a bridge already running; `tokens` is what each read of its token gives. */
  async function start(tokens: Array<string | null>) {
    const calls: string[] = [];
    let minted = 0;
    let outcome: ContainerBridgeStart | Error | undefined;
    // No published port, so the start goes straight to its first launch.
    await withFakeDocker("#!/bin/sh\nexit 1\n", async () => {
      outcome = await reuseOrStartContainerBridge("container-again", "pi", 4101, {
        reusableToken: async () => {
          calls.push("read");
          return tokens.shift() ?? null;
        },
        replace: async () => void calls.push("replace"),
        launch: async () => {
          calls.push("launch");
          minted += 1;
          return { hostPort: 1, wasRunning: true, authToken: `minted-${minted}` };
        },
      }).catch((error: Error) => error);
    });
    return { outcome, calls };
  }

  test("its own token is returned, not the second new one", async () => {
    expect(await start([null, HELD_TOKEN])).toEqual({
      outcome: { hostPort: 1, wasRunning: true, authToken: HELD_TOKEN },
      calls: ["launch", "read", "replace", "launch", "read"],
    });
  });

  test("without a usable token the start fails, and does not go on replacing", async () => {
    const { outcome, calls } = await start([]);
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).toMatchObject({ retryable: true });
    expect((outcome as Error).message).toContain("no usable token");
    expect((outcome as Error).message).not.toContain("minted");
    expect(calls).toEqual(["launch", "read", "replace", "launch", "read"]);
  });
});
