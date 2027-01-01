/**
 * The `docker` domain (plan item 7003): every command defined, classified as
 * the routing and grant lists classify it, decoding tolerantly; the client
 * sends the envelope to a node with the domain and today's body to one
 * without, and decodes results with the commands' schemas.
 */
import { describe, expect, it } from "bun:test";
import * as Schema from "effect/Schema";
import { isNodeReadCommand } from "../../../command-nodes.js";
import { initialContainerHostReachability } from "../../../container-host-reachability.js";
import { isImageCapability, RETIRED_IMAGE_CAPABILITIES } from "../../../image-manifest.js";
import type { NegotiatedDomains } from "../../../node-client.js";
import { createDomainClient, type ContractEnvelopeFields } from "../../client.js";
import { DOMAIN_CLIENTS } from "../../client-adapters.js";
import { decodeCommandArgs, decodeCommandResult } from "../../command.js";
import { DOCKER_COMMANDS, dockerApi, dockerClient } from "./index.js";

/** The 29 commands `contract-domain-map.ts` listed under `docker` (2026-11-07), less the seven nothing called (removed 2026-11-10). */
const DOCKER_COMMAND_NAMES = [
  "check_container_host_reachability",
  "check_docker",
  "close_container_logs",
  "docker_cleanup_execute",
  "docker_cleanup_preview",
  "docker_container_status",
  "docker_remove_container",
  "docker_start_container",
  "docker_stop_container",
  "get_container_host_reachability",
  "get_container_logs",
  "get_container_usage",
  "get_docker_capacity",
  "get_docker_image_status",
  "get_docker_system_stats",
  "get_docker_topology",
  "get_github_delivery",
  "get_orkestrator_containers",
  "open_container_logs",
  "propagate_github_token_to_containers",
  "provision_environment",
  "read_container_logs",
  "reattach_container",
  "retry_github_delivery",
];

const WORKSPACE_EXCLUDED = new Set(["docker_cleanup_execute", "docker_cleanup_preview"]);

const operationId = "01890a5d-ac96-774b-bcce-b302099a8057";

function fakeNode(domains: NegotiatedDomains | null, answers: Record<string, unknown>) {
  const sent: Array<{
    command: string;
    args: unknown;
    envelope: ContractEnvelopeFields | undefined;
  }> = [];
  return {
    sent,
    options: {
      domains,
      call: async (def: { name: string }, args: unknown, envelope?: ContractEnvelopeFields) => {
        sent.push({ command: def.name, args, envelope });
        return answers[def.name];
      },
    },
  };
}

describe("docker commands", () => {
  it("defines every docker command once with its introduction version", () => {
    expect(DOCKER_COMMANDS.map((def) => def.name as string).sort()).toEqual(DOCKER_COMMAND_NAMES);
    for (const def of DOCKER_COMMANDS) {
      expect(def.domain.name).toBe("docker");
      expect(def.since).toBe(def.name.endsWith("_github_delivery") ? 2 : 1);
    }
  });

  it("classifies reads as routing does and the cleanup pair as admin", () => {
    for (const def of DOCKER_COMMANDS) {
      expect({ name: def.name, read: def.read }).toEqual({
        name: def.name,
        read: isNodeReadCommand(def.name),
      });
      expect({ name: def.name, access: def.access }).toEqual({
        name: def.name,
        access: WORKSPACE_EXCLUDED.has(def.name) ? "admin" : "workspace",
      });
    }
  });

  it("marks the lifecycle identity and the reviewed selection critical", () => {
    const critical = Object.fromEntries(
      DOCKER_COMMANDS.filter((def) => def.critical.length > 0).map((def) => [
        def.name,
        def.critical,
      ]),
    );
    expect(critical).toEqual({
      provision_environment: ["operationId", "expectedRevision"],
      docker_cleanup_execute: ["selectionToken"],
      retry_github_delivery: ["installationId", "operationId", "revision"],
    });
  });

  it("strips unknown keys and leaves lenient values to the handler", () => {
    const provision = DOCKER_COMMANDS.find((def) => def.name === "provision_environment")!;
    const decoded = decodeCommandArgs(provision, {
      environmentId: "env-1",
      expectedRevision: "not checked here",
      futureFlag: true,
    });
    expect(decoded._tag).toBe("Success");
    if (decoded._tag === "Success") {
      expect(decoded.success).toEqual({
        environmentId: "env-1",
        expectedRevision: "not checked here",
      });
    }
    const missing = decodeCommandArgs(provision, {});
    expect(missing._tag).toBe("Failure");
  });

  it("carries a user's Docker recheck, and stays argument-free without one", async () => {
    const sent: unknown[] = [];
    const api = dockerApi((async (_def: unknown, args: unknown) => {
      sent.push(args);
      return { available: true, reason: null };
    }) as unknown as Parameters<typeof dockerApi>[0]);
    await api.checkDocker();
    await api.checkDocker({ recheckPath: true });
    expect(sent).toEqual([{}, { recheckPath: true }]);
  });

  it("accepts for check_docker what it accepted before it had an argument", () => {
    const check = DOCKER_COMMANDS.find((def) => def.name === "check_docker")!;
    const decode = (raw: unknown) => {
      const decoded = decodeCommandArgs(check, raw);
      return decoded._tag === "Success" ? decoded.success : decoded.failure;
    };
    for (const raw of ["0", 7, false, ["x"], { recheckPath: "yes" }]) {
      expect(decode(raw)).toEqual(raw as never);
    }
    expect(decode(undefined)).toEqual({});
    expect(decode({ other: 1 })).toEqual({});
    expect(decode({ recheckPath: true, other: 1 })).toEqual({ recheckPath: true });
  });

  it("exports every schema as JSON Schema", () => {
    for (const def of DOCKER_COMMANDS) {
      expect(() => Schema.toJsonSchemaDocument(def.args)).not.toThrow();
      expect(() => Schema.toJsonSchemaDocument(def.result as never)).not.toThrow();
    }
  });

  it("decodes the real shapes the backend answers", () => {
    const reachability = DOCKER_COMMANDS.find(
      (def) => def.name === "get_container_host_reachability",
    )!;
    expect(decodeCommandResult(reachability, initialContainerHostReachability())._tag).toBe(
      "Success",
    );
    const check = DOCKER_COMMANDS.find((def) => def.name === "check_docker")!;
    expect(decodeCommandResult(check, { available: true, reason: null })._tag).toBe("Success");
    expect(decodeCommandResult(check, { available: false, reason: "timed-out" })._tag).toBe(
      "Success",
    );
    expect(decodeCommandResult(check, { available: false, reason: null })._tag).toBe("Failure");
    // A void command answers whatever the transport turns `undefined` into.
    const close = DOCKER_COMMANDS.find((def) => def.name === "close_container_logs")!;
    expect(decodeCommandResult(close, null)._tag).toBe("Success");
    expect(decodeCommandResult(close, undefined)._tag).toBe("Success");
  });

  it("decodes an image status naming a retired capability from an older backend", () => {
    const status = DOCKER_COMMANDS.find((def) => def.name === "get_docker_image_status")!;
    const answer = (missingCapabilities: string[]) => ({
      state: "incompatible",
      imageRef: "orkestrator-v2:latest",
      imageId: null,
      registryDigest: null,
      architecture: null,
      manifest: null,
      missingCapabilities,
      remediation: null,
    });
    // A backend from before OpenCode 1.x was retired still requires and
    // reports `opencode-launch`; it is in the Docker domain's support window.
    for (const retired of RETIRED_IMAGE_CAPABILITIES) {
      expect(decodeCommandResult(status, answer([retired, "opencode2-launch"]))._tag).toBe(
        "Success",
      );
    }
    expect(decodeCommandResult(status, answer(["not-a-capability"]))._tag).toBe("Failure");
    // Retired names stay out of what images are checked for.
    for (const retired of RETIRED_IMAGE_CAPABILITIES) {
      expect(isImageCapability(retired)).toBe(false);
    }
  });
});

describe("docker client", () => {
  it("is listed with adapter 2", () => {
    expect(DOMAIN_CLIENTS).toContain(dockerClient);
    expect(dockerClient.versions).toEqual([2]);
  });

  it("sends the envelope to a node with the domain, critical keys included", async () => {
    const node = fakeNode(
      { docker: { min: 1, max: 2 } },
      {
        provision_environment: "container-1",
        get_docker_topology: {
          kind: "local-engine",
          rootless: false,
          osType: "linux",
          architecture: "arm64",
          serverVersion: "27.0.0",
          supportsLocalResources: true,
          remediation: null,
          addedLater: "dropped",
        },
      },
    );
    const client = createDomainClient(dockerClient, node.options);
    expect(client.version()).toBe(2);
    const docker = client.api();
    await expect(
      docker.provisionEnvironment({ environmentId: "env-1", operationId }),
    ).resolves.toBe("container-1");
    const topology = await docker.topology({ refresh: true });
    expect(topology).not.toHaveProperty("addedLater");
    expect(node.sent).toEqual([
      {
        command: "provision_environment",
        args: { environmentId: "env-1", operationId },
        envelope: { domain: "docker", version: 2, critical: ["operationId"] },
      },
      {
        command: "get_docker_topology",
        args: { refresh: true },
        envelope: { domain: "docker", version: 2 },
      },
    ]);
  });
});
