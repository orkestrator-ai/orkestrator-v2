import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { type AgentPlatform, isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { defaultToolchainBinDir } from "@orkestrator/toolchain/layout";
import { assertSupportedPlatform, defaultDataDir, isDefaultDataDir } from "./data-dir.js";
import { parseGatewayCompressionMode, type GatewayCompressionMode } from "./gateway.js";

export { assertSupportedPlatform, defaultDataDir };

export const MACOS_TAILSCALE_APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

export type BackendOptions = {
  dataDir: string;
  toolchainBinDir: string;
  appRoot: string;
  resourceRoot: string;
  rendererRoot: string;
  rendererDevServerUrl?: string;
  host?: string;
  fallbackHost?: string;
  port?: number;
  controlHost?: string;
  controlPort?: number;
  /**
   * `--agent-tools-port`: the exact port of the agent tools server, which
   * containers reach for signal rings and the Agent MCP. Busy means the
   * backend fails to start rather than taking another port. Absent keeps the
   * installation's recorded port, or a free one (`AgentToolsServer.start`).
   * `dev:test --agent-tools-port` sets it so one host firewall rule can admit
   * every agent-test profile.
   */
  agentToolsPort?: number;
  /**
   * Additional loopback-only client gateway (127.0.0.1) for SSH forwarding;
   * 0 selects an ephemeral port. Never a control listener.
   */
  loopbackClientPort?: number;
  compression?: GatewayCompressionMode;
  allowNonTailscaleBind: boolean;
  allowedOrigins?: string[];
  tailscaleServe: boolean;
  desktopWebClient: boolean;
  /**
   * The desktop app that started this backend can install Orkestrator updates
   * and applies remote update requests (`host-maintenance.ts`).
   */
  desktopUpdater: boolean;
  /**
   * The desktop app that started this backend cannot update itself, because a
   * package manager does, but it can restart itself when asked.
   */
  desktopRestarter: boolean;
  /**
   * Set by the standalone service launcher (`<dataDir>/backend`): this
   * backend updates itself and is restarted by the launcher.
   */
  standaloneUpdaterDir?: string;
  tailscaleServePort: number;
  tailscaleExecutable: string;
  runtimeFlavor: "production" | "development" | "agent-test";
  /** Isolated development profile name; only used for developer-facing hints. */
  runtimeProfileId?: string;
  worktreeDir?: string;
  dockerImage: string;
  strictDockerOwner: boolean;
  strictGatewayPort: boolean;
  credentialSources: AgentPlatform[];
  /**
   * `--command-node`: command-node registration is always enabled. The
   * desktop passes it for its local backend, which is always a command node.
   */
  commandNode: boolean;
};

function valueAfter(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${name}`);
  return value;
}

export { defaultToolchainBinDir };

export function defaultTailscaleExecutable(
  platform: NodeJS.Platform = process.platform,
  fileExists: (candidate: string) => boolean = existsSync,
): string {
  if (platform === "darwin" && fileExists(MACOS_TAILSCALE_APP_CLI)) {
    return MACOS_TAILSCALE_APP_CLI;
  }
  return "tailscale";
}

function parsePortOption(value: string | undefined, optionName: string): number | undefined {
  if (value === undefined) return undefined;
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || String(port) !== value.trim() || port < 0 || port > 65535) {
    throw new Error(`Invalid ${optionName} value: ${value}`);
  }
  return port;
}

function parseRuntimeFlavor(value: string | undefined): BackendOptions["runtimeFlavor"] {
  if (value === undefined) return "production";
  if (value === "production" || value === "development" || value === "agent-test") return value;
  throw new Error(`Invalid --runtime-flavor value: ${value}`);
}

/**
 * The gateway port of a backend `--port` and ORKESTRATOR_GATEWAY_PORT say nothing
 * about: undefined leaves it the fixed default, 0 takes a free one.
 *
 * The same rule as `controlMcpPortOverride`. Only the default data directory's
 * backend owns the fixed port; the test runner, agent-test backends and every
 * other data directory (a second service, a hand-started `serve`) take a free
 * one, so starting first cannot move the main install's address.
 */
function implicitGatewayPort(
  runtimeFlavor: BackendOptions["runtimeFlavor"],
  dataDir: string,
  env: NodeJS.ProcessEnv,
): 0 | undefined {
  if (env.NODE_ENV === "test" || runtimeFlavor === "agent-test") return 0;
  return isDefaultDataDir(dataDir, process.platform, env) ? undefined : 0;
}

function parseCredentialSources(value: string | undefined): BackendOptions["credentialSources"] {
  if (!value?.trim()) return [];
  const values = [
    ...new Set(
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ];
  for (const entry of values) {
    if (!isAgentPlatform(entry)) {
      throw new Error(`Invalid --credential-source value: ${entry}`);
    }
  }
  return values as BackendOptions["credentialSources"];
}

export function parseOptions(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  sourceUrl: string = import.meta.url,
): BackendOptions {
  const sourceRoot = path.resolve(path.dirname(fileURLToPath(sourceUrl)), "../../..");
  const appRoot = path.resolve(
    valueAfter(args, "--app-root") ?? env.ORKESTRATOR_APP_ROOT ?? sourceRoot,
  );
  const dataDir = path.resolve(
    valueAfter(args, "--data-dir") ??
      env.ORKESTRATOR_DATA_DIR ??
      defaultDataDir(process.platform, env),
  );
  const portValue = valueAfter(args, "--port") ?? env.ORKESTRATOR_GATEWAY_PORT;
  const explicitPort = parsePortOption(portValue, "--port");
  const controlPort = parsePortOption(valueAfter(args, "--control-port"), "--control-port");
  const agentToolsPort = parsePortOption(
    valueAfter(args, "--agent-tools-port"),
    "--agent-tools-port",
  );
  if (agentToolsPort === 0) throw new Error("Invalid --agent-tools-port value: 0");
  const loopbackClientPort = parsePortOption(
    valueAfter(args, "--loopback-client-port") ?? env.ORKESTRATOR_LOOPBACK_CLIENT_PORT,
    "--loopback-client-port",
  );
  const cliCompression = valueAfter(args, "--compression");
  const compression = parseGatewayCompressionMode(
    cliCompression ?? env.ORKESTRATOR_GATEWAY_COMPRESSION,
    cliCompression !== undefined ? "--compression" : "ORKESTRATOR_GATEWAY_COMPRESSION",
  );
  const tailscaleServePort =
    parsePortOption(
      valueAfter(args, "--tailscale-serve-port") ?? env.ORKESTRATOR_TAILSCALE_SERVE_PORT,
      "--tailscale-serve-port",
    ) ?? 443;
  if (tailscaleServePort === 0) {
    throw new Error("Invalid --tailscale-serve-port value: 0");
  }
  const runtimeFlavor = parseRuntimeFlavor(
    valueAfter(args, "--runtime-flavor") ?? env.ORKESTRATOR_RUNTIME_FLAVOR,
  );
  const credentialSources = parseCredentialSources(
    valueAfter(args, "--credential-source") ?? env.ORKESTRATOR_CREDENTIAL_SOURCE,
  );
  const requestedToolchainBinDir = path.resolve(
    valueAfter(args, "--toolchain-bin-dir") ??
      env.ORKESTRATOR_TOOLCHAIN_BIN ??
      defaultToolchainBinDir(dataDir),
  );
  return {
    dataDir,
    toolchainBinDir: existsSync(requestedToolchainBinDir)
      ? realpathSync(requestedToolchainBinDir)
      : requestedToolchainBinDir,
    appRoot,
    resourceRoot: path.resolve(
      valueAfter(args, "--resource-root") ?? env.ORKESTRATOR_RESOURCE_ROOT ?? appRoot,
    ),
    rendererRoot: path.resolve(
      valueAfter(args, "--renderer-root") ??
        env.ORKESTRATOR_RENDERER_ROOT ??
        path.join(appRoot, "apps", "web", "dist"),
    ),
    rendererDevServerUrl:
      valueAfter(args, "--renderer-dev-server-url") ?? env.ORKESTRATOR_RENDERER_DEV_SERVER_URL,
    host: valueAfter(args, "--host"),
    fallbackHost: valueAfter(args, "--fallback-host"),
    port: explicitPort ?? implicitGatewayPort(runtimeFlavor, dataDir, env),
    controlHost: valueAfter(args, "--control-host"),
    controlPort,
    agentToolsPort,
    loopbackClientPort,
    compression,
    allowNonTailscaleBind: args.includes("--allow-non-tailscale-bind"),
    allowedOrigins: (
      valueAfter(args, "--allowed-origins") ?? env.ORKESTRATOR_GATEWAY_ALLOWED_ORIGINS
    )
      ?.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
    tailscaleServe: args.includes("--tailscale-serve") || env.ORKESTRATOR_TAILSCALE_SERVE === "1",
    desktopWebClient: args.includes("--desktop-web-client"),
    desktopUpdater: args.includes("--desktop-updater"),
    desktopRestarter: args.includes("--desktop-restarter"),
    commandNode: args.includes("--command-node") || env.ORKESTRATOR_COMMAND_NODE === "1",
    standaloneUpdaterDir: valueAfter(args, "--standalone-updater"),
    tailscaleServePort,
    tailscaleExecutable:
      valueAfter(args, "--tailscale-bin") ??
      env.ORKESTRATOR_TAILSCALE_BIN ??
      defaultTailscaleExecutable(),
    runtimeFlavor,
    runtimeProfileId:
      (valueAfter(args, "--runtime-profile-id") ?? env.ORKESTRATOR_RUNTIME_PROFILE_ID)?.trim() ||
      undefined,
    worktreeDir:
      (valueAfter(args, "--worktree-dir") ?? env.ORKESTRATOR_WORKTREE_DIR)
        ? path.resolve(valueAfter(args, "--worktree-dir") ?? env.ORKESTRATOR_WORKTREE_DIR!)
        : undefined,
    dockerImage:
      valueAfter(args, "--docker-image") ?? env.ORKESTRATOR_DOCKER_IMAGE ?? "orkestrator-v2:latest",
    strictDockerOwner: args.includes("--strict-docker-owner") || runtimeFlavor === "agent-test",
    strictGatewayPort: args.includes("--strict-gateway-port") || runtimeFlavor === "agent-test",
    credentialSources,
  };
}
