/**
 * Live check for the shared agent prompt's cleanup commands. Requires Docker
 * Compose and the Linux prerequisites for `mise run docker:disposable`.
 * Run through test:logged. All fixtures live inside a fresh rootless daemon.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_DOCKER_SESSION_LABEL as label,
  AGENT_SHARED_DOCKER_INSTRUCTION as instruction,
} from "../packages/protocol/src/agent-system-instructions";
import {
  defaultInstanceRoot,
  destinationEnvironment,
  startInstance,
  stopInstance,
} from "./disposable-docker-daemon";

const sessionId = randomBytes(16).toString("hex");
const instanceName = `cleanup-${sessionId.slice(0, 16)}`;
const project = `${sessionId}-db`;
const options = { root: defaultInstanceRoot(), runtimeBase: tmpdir() };
const directory = mkdtempSync(join(tmpdir(), "ork-agent-docker-cleanup-"));
const composeFile = join(directory, "compose.yaml");
const image = "postgres:17-alpine";

function run(command: [string, ...string[]], env: NodeJS.ProcessEnv): string {
  const [program, ...args] = command;
  const result = spawnSync(program, args, {
    cwd: directory,
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

try {
  const daemon = await startInstance(instanceName, { mode: "rootless" }, options);
  const env = {
    ...destinationEnvironment(daemon),
    COMPOSE_FILE: composeFile,
    project,
    session_id: sessionId,
  };
  const docker = (...args: string[]) => run(["docker", ...args], env);

  // Execute the documented shell commands with the fixture's concrete values.
  function example(command: string, vars: NodeJS.ProcessEnv = {}): string {
    assert(instruction.includes(`\`${command}\``), `Prompt example changed: ${command}`);
    return run(["sh", "-c", command], { ...env, ...vars });
  }

  const filter = `--filter "label=${label}=$session_id"`;
  const containers = () => example(`docker ps -aq ${filter}`);
  const volumes = () => example(`docker volume ls -q ${filter}`);
  const networks = () => example(`docker network ls -q ${filter}`);
  const entries = (value: string) => (value ? value.split("\n") : []);
  function removeContainers() {
    for (const containerId of entries(containers())) {
      example('docker rm -f -v "$container_id"', { container_id: containerId });
    }
  }

  assert.deepEqual([containers(), volumes(), networks()], ["", "", ""]);
  removeContainers();
  docker("pull", image);
  const owned = `${label}=${sessionId}`;
  const foreign = `${label}=${randomBytes(16).toString("hex")}`;
  const direct = docker("run", "-d", "--label", owned, "--entrypoint", "sleep", image, "600");
  const decoy = docker("create", "--label", foreign, image);
  const sharedVolume = docker("volume", "create", "--label", foreign, `${sessionId}-foreign`);
  const namedVolume = docker("volume", "create", "--label", owned, `${sessionId}-owned`);
  const network = docker("network", "create", "--label", owned, `${sessionId}-direct`);

  // Deliberately model a reused Compose file with a global volume name.
  // The second mount leaves PostgreSQL's image-declared volume anonymous.
  writeFileSync(
    composeFile,
    `services:
  db:
    image: ${image}
    labels:
      ${label}: "${sessionId}"
    volumes:
      - existing:/fixture:ro
volumes:
  existing:
    name: ${sharedVolume}
networks:
  default:
    labels:
      ${label}: "${sessionId}"
`,
  );
  docker("compose", "-p", project, "create");
  const compose = docker("compose", "-p", project, "ps", "-aq");
  const selected = entries(containers());
  assert.equal(selected.length, 2);
  assert(selected.some((id) => direct.startsWith(id)));
  assert(selected.some((id) => compose.startsWith(id)));
  const anonymousVolumes = selected.map((id) =>
    docker(
      "inspect",
      "--format",
      '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}',
      id,
    ),
  );
  assert(anonymousVolumes.every(Boolean), "Both PostgreSQL containers must have anonymous volumes");

  removeContainers();
  example('docker compose -p "$project" down');
  assert.equal(volumes(), namedVolume);
  for (const volume of entries(volumes())) {
    example('docker volume rm "$volume_name"', { volume_name: volume });
  }
  const matchingNetworks = entries(networks());
  assert.equal(matchingNetworks.length, 1);
  assert(network.startsWith(matchingNetworks[0]!));
  for (const id of matchingNetworks) {
    example('docker network rm "$network_id"', { network_id: id });
  }
  assert.deepEqual([containers(), volumes(), networks()], ["", "", ""]);
  removeContainers();

  const remainingVolumes = entries(docker("volume", "ls", "-q"));
  assert(remainingVolumes.includes(sharedVolume), "Compose deleted the unrelated named volume");
  for (const volume of anonymousVolumes) {
    assert(!remainingVolumes.includes(volume), "Container cleanup left an anonymous volume");
  }
  assert.equal(docker("inspect", "--format", "{{.Id}}", decoy), decoy);
  console.log("Shared Docker cleanup passed for empty and mixed-owner lists and Compose volumes.");
} finally {
  rmSync(directory, { recursive: true, force: true });
  await stopInstance(instanceName, options);
}
