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
      // A replaced one is another container, with an ID of its own.
      container: async () => `local-${replaced}`,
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
      // At once, so that no helper starts for the old one with the new folder.
      replaced += 1;
      renameSync(workspace, `${workspace}-${replaced}`);
      mkdirSync(workspace);
      await end();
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
    const error = asTransferError(await files.space(["a"]).catch((failure: unknown) => failure));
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

  /** A frame with this header, as `printf` writes it. */
  const framed = (json: string) => `\\000\\000\\000\\00${json.length}\\000\\000\\000\\000${json}`;

  test.each([
    ["no frames", "not a frame at all, not at all"],
    ["a header that is null", framed("null")],
    ["a header that is a list", framed("[]")],
    ["a header that is no JSON", framed("{oh")],
  ])("answers with %s end the helper", async (_name, answer) => {
    const files = new ContainerSource({
      container: async () => "odd",
      start: () =>
        spawn("sh", ["-c", `printf '${answer}'; cat > /dev/null`], {
          stdio: ["pipe", "pipe", "pipe"],
        }),
    });
    const error = await files.open("a").catch((failure: unknown) => failure);
    expect(asTransferError(error)).toMatchObject({ kind: "transient", code: "not-open" });
    await files.close();
  });
});

describe.skipIf(!runnable)("a list from a container", () => {
  /** A helper that answers every list with these pages, whatever was asked. */
  const listing = (...pages: object[]) => `
    let held = Buffer.alloc(0);
    const say = (header) => {
      const json = Buffer.from(JSON.stringify(header));
      const head = Buffer.alloc(8);
      head.writeUInt32BE(json.length, 0);
      process.stdout.write(Buffer.concat([head, json]));
    };
    process.stdin.on("data", (chunk) => {
      held = Buffer.concat([held, chunk]);
      while (held.length >= 8) {
        const from = 8 + held.readUInt32BE(0);
        const end = from + held.readUInt32BE(4);
        if (held.length < end) return;
        const { id, op } = JSON.parse(held.toString("utf8", 8, from));
        held = held.subarray(end);
        if (op === "list") for (const page of ${JSON.stringify(pages)}) say({ ...page, id });
        say({ id, done: true, ok: true });
      }
    }).on("end", () => process.exit(0));`;

  async function list(asked: string[], ...pages: object[]) {
    const source = new ContainerSource({
      container: async () => "odd",
      start: () => spawn("node", ["-e", listing(...pages)], { stdio: ["pipe", "pipe", "pipe"] }),
    });
    const files: string[] = [];
    const left: Array<[string, string]> = [];
    try {
      await source.list(
        asked,
        (page) => files.push(...page.map(({ path: name }) => name)),
        (name, reason) => left.push([name, reason]),
        new AbortController().signal,
      );
    } finally {
      await source.close();
    }
    return { files, left };
  }

  test("is taken for what was asked, without names no transfer can have", async () => {
    expect(
      await list(
        ["docs", "one"],
        { files: [["docs/a", 1, false, true]], left: [["docs/.git", "git"]] },
        {
          files: [
            ["one", 2, true, false],
            ["docs/../../x", 1, false, true],
            ["docs/.git/config", 1, false, true],
          ],
        },
      ),
    ).toEqual({
      files: ["docs/a", "one"],
      left: [
        ["docs/.git", "git"],
        ["docs/../../x", "unreadable"],
        ["docs/.git/config", "unreadable"],
      ],
    });
  });

  test.each([
    ["a file beside it", { files: [["docs2/a", 1, false, true]] }],
    ["a file above it", { files: [["../docs/a", 1, false, true]] }],
    ["another machine's file", { files: [["/etc/passwd", 1, false, true]] }],
    ["a number for a name", { files: [[5, 1, false, true]] }],
    ["a size that is none", { files: [["docs/a", -1, false, true]] }],
    ["no list", { files: "docs/a" }],
    ["a reason nobody knows", { left: [["docs/a", "because"]] }],
    ["a file left out elsewhere", { left: [["other", "link"]] }],
  ])("is refused with %s", async (_name, page) => {
    const failed = await list(["docs"], page).catch((error: unknown) => error);
    expect(asTransferError(failed)).toMatchObject({ kind: "fatal", code: "unexpected-list" });
  });
});
