import { describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ContainerDestination, ContainerSource } from "./container-files.js";
import { containerFilesSuite, type TestContainer } from "./container-files-test-support.js";
import { asTransferError } from "./errors.js";

/**
 * The container helper with this machine's Node and a temporary folder in
 * place of `/workspace`. `container-files.docker-live.test.ts` runs the same
 * checks in a real container.
 */

const runnable = process.platform === "linux" && Bun.which("node") !== null;

async function local(): Promise<TestContainer> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "container-files-")));
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const running = new Set<ChildProcess>();
  const end = async () => {
    await Promise.all(
      Array.from(running, (child) => {
        const closed = new Promise((resolve) => child.once("close", resolve));
        child.kill("SIGKILL");
        return closed;
      }),
    );
  };
  let replaced = 0;
  return {
    workspace: {
      container: async () => "local",
      start: (_id, [command, ...args]) => {
        const child = spawn(
          command!,
          args.map((arg) => (arg === "/workspace" ? workspace : arg)),
          { stdio: ["pipe", "pipe", "pipe"] },
        );
        running.add(child);
        child.once("close", () => running.delete(child));
        return child;
      },
    },
    sh: async (script) => {
      const child = Bun.spawn(["sh", "-c", script], {
        cwd: workspace,
        env: { ...process.env, TMPDIR: root },
        stderr: "pipe",
      });
      const output = await new Response(child.stdout).text();
      if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
      return output.trim();
    },
    restart: end,
    replace: async () => {
      await end();
      replaced += 1;
      renameSync(workspace, `${workspace}-${replaced}`);
      mkdirSync(workspace);
    },
    dispose: async () => {
      await end();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

containerFilesSuite("the container helper on this machine", local, { skip: !runnable });

describe("a container that cannot be used", () => {
  const says = (stderr: string, code: number) => ({
    container: async () => "gone",
    start: () =>
      spawn("sh", ["-c", `printf '%s' "$0" >&2; exit ${code}`, stderr], {
        stdio: ["pipe", "pipe", "pipe"],
      }),
  });
  const reason = async (stderr: string, code: number) => {
    const files = new ContainerDestination(says(stderr, code));
    const error = asTransferError(await files.space().catch((failure: unknown) => failure));
    await files.close();
    return error;
  };

  test("a stopped one asks for the environment to be started", async () => {
    const error = await reason("Error response from daemon: container abc is not running", 1);
    expect(error).toMatchObject({
      kind: "transient",
      code: "environment-stopped",
      message: "Start the environment to transfer its files.",
    });
  });

  test("an image without Node is refused with the update it needs", async () => {
    const error = await reason(
      'OCI runtime exec failed: exec: "node": executable file not found in $PATH',
      127,
    );
    expect(error).toMatchObject({ kind: "fatal", code: "image-outdated" });
    expect(error.message).toContain("Update the Orkestrator base image");
  });

  test("answers that are no frames end the helper", async () => {
    const files = new ContainerSource({
      container: async () => "odd",
      start: () =>
        spawn("sh", ["-c", "printf 'not a frame at all, not at all'; cat > /dev/null"], {
          stdio: ["pipe", "pipe", "pipe"],
        }),
    });
    const error = await files.open("a").catch((failure: unknown) => failure);
    expect(asTransferError(error)).toMatchObject({ kind: "transient", code: "not-open" });
    await files.close();
  });
});
