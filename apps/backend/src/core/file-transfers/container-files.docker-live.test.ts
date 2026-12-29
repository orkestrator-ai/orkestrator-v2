/**
 * The container helper in real containers of an Orkestrator image: paths,
 * swapped links, ownership, restarts and a replaced container.
 *
 * Opt-in: `ORKESTRATOR_TEST_DOCKER_IMAGE=<an Orkestrator image>`, which has to
 * be on this machine. The containers run with `--network none`, are labelled
 * with a per-run `orkestrator.agent-session` id and are removed afterwards.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

import { runCommand } from "../shell.js";
import { containerFilesSuite, type TestContainer } from "./container-files-test-support.js";

const image = process.env.ORKESTRATOR_TEST_DOCKER_IMAGE;
const dockerAvailable =
  Boolean(image) && spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;
if (!dockerAvailable)
  console.info(
    "Skipped: set ORKESTRATOR_TEST_DOCKER_IMAGE to an Orkestrator image on this machine.",
  );

const session = randomBytes(16).toString("hex");

const docker = async (...args: string[]) =>
  (await runCommand("docker", args, { timeoutMs: 60_000 })).stdout.trim();

const launch = () =>
  docker(
    "run",
    "--detach",
    "--network",
    "none",
    "--label",
    `orkestrator.agent-session=${session}`,
    "--entrypoint",
    "sleep",
    image!,
    "600",
  );

async function real(): Promise<TestContainer> {
  let id = await launch();
  return {
    workspace: { container: async () => id },
    sh: (script) => docker("exec", "--workdir", "/workspace", id, "sh", "-c", script),
    restart: async () => {
      await docker("restart", "--time", "0", id);
    },
    replace: async () => {
      await docker("rm", "--force", "--volumes", id);
      id = await launch();
    },
    dispose: async () => {
      await docker("rm", "--force", "--volumes", id);
    },
  };
}

containerFilesSuite("the helper in a real container", real, { skip: !dockerAvailable });
