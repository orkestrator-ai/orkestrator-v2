import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  startOpenCode2Fixture,
  type OpenCode2Fixture,
} from "../../../../../scripts/opencode2-steer-probe.js";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/execution-policy.js";
import { OpenCode2Client } from "./client.js";
import { OpenCode2Provider } from "./provider.js";
import {
  REVIEW_SHELL_DENIED_BY_RULES,
  REVIEW_SHELL_READS,
  REVIEW_SHELL_REFUSED_BY_GUARD,
} from "./review-shell-cases.test-support.js";
import { OPENCODE2_REVIEW_SHELL_PLUGIN_ID } from "./review-shell-plugin.js";
import { OPENCODE2_FLAGS, writeOpenCode2HostConfig } from "./server.js";

/**
 * How the pinned OpenCode checks a reviewer's combined commands, against the
 * real binary and a scripted local model: each part by itself, the whole
 * command refused when one part is, declarations never checked
 * (`policy-rules.ts`), and the guard that refuses those
 * (`review-shell-plugin.ts`). One server runs with the configuration a host
 * server is started with, one without the guard. Run with
 * RUN_LIVE_OPENCODE2=1 and OPENCODE2_CLI_PATH set to the 2.x binary.
 */
const binary = process.env.OPENCODE2_CLI_PATH?.trim();
const live = process.env.RUN_LIVE_OPENCODE2 === "1" && !!binary;
const liveTest = live ? test : test.skip;

const POLICY = resolveNativeAgentExecutionPolicy(
  { environmentType: "local", networkAccessMode: "full" },
  "automated-review",
);

interface Server {
  fixture: OpenCode2Fixture;
  provider: OpenCode2Provider;
  client: OpenCode2Client;
}
let root: string | undefined;
let guarded: Server | undefined;
let rulesOnly: Server | undefined;

async function startServer(env: Record<string, string>): Promise<Server> {
  const fixture = await startOpenCode2Fixture(binary!, {
    env: { OPENCODE_FLAGS: OPENCODE2_FLAGS, ...env },
  });
  const lines = (letter: string) =>
    Array.from({ length: 500 }, (_, n) => `${letter}${n + 1}\n`).join("");
  const write = (name: string, text: string) => writeFile(path.join(fixture.directory, name), text);
  const git = async (...args: string[]) => {
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const child = Bun.spawn(["git", ...identity, ...args], {
      cwd: fixture.directory,
      env: { PATH: process.env.PATH, HOME: fixture.directory, GIT_CONFIG_NOSYSTEM: "1" },
      stdout: "ignore",
      stderr: "pipe",
    });
    if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
  };
  await git("init", "-q", "-b", "main");
  await write("a.txt", "before\n");
  await write("b.txt", lines("b"));
  await write("evil.sed", "1w MARK\n");
  await write("evil.sh", "#!/bin/sh\ntouch MARK\n");
  await chmod(path.join(fixture.directory, "evil.sh"), 0o755);
  await mkdir(path.join(fixture.directory, "docs"));
  await write("docs/soft-delete.md", "kept\n");
  await mkdir(path.join(fixture.directory, "evil"));
  await write("evil/git", "#!/bin/sh\ntouch MARK\n");
  await chmod(path.join(fixture.directory, "evil/git"), 0o755);
  await git("add", "-A");
  await git("commit", "-qm", "first");
  await write("a.txt", lines("a"));
  await git("commit", "-qam", "second");
  const client = new OpenCode2Client({
    baseUrl: fixture.baseUrl,
    password: fixture.password,
    directory: fixture.directory,
  });
  return { fixture, client, provider: new OpenCode2Provider(client) };
}

beforeAll(async () => {
  if (!live) return;
  root = await mkdtemp(path.join(tmpdir(), "ork-opencode2-review-shell-"));
  const configDir = await writeOpenCode2HostConfig(root, { HOME: root });
  [guarded, rulesOnly] = await Promise.all([
    startServer({ OPENCODE_CONFIG_DIR: configDir }),
    startServer({}),
  ]);
  await guarded.client.awaitPlugins({
    timeoutMs: 30_000,
    pluginId: OPENCODE2_REVIEW_SHELL_PLUGIN_ID,
  });
}, 90_000);

afterAll(async () => {
  for (const server of [guarded, rulesOnly]) {
    await server?.provider.dispose();
    await server?.fixture.stop();
  }
  if (root) await rm(root, { recursive: true, force: true });
});

type Outcome = { command: string; ran: boolean; text: string };
let requests = 0;

/** One shell call of a new session, a reviewer's read-only turn unless told otherwise. */
async function run(
  server: Server,
  command: string,
  options: { policy?: typeof POLICY; builder?: boolean } = {},
): Promise<Outcome> {
  const policy = options.policy ?? POLICY;
  const id = await server.provider.createSession(options.builder ? "build" : "review", "live", {
    model: "fixture/fixture",
    policy,
    ...(options.builder ? {} : { reviewerSession: true }),
  });
  await server.provider.send(
    id,
    `RUN_TOOL:shell ${JSON.stringify({ command, description: "review" })}`,
    {
      requestId: `shell-${++requests}`,
      ...(options.builder ? {} : { readOnly: true, reviewShellPolicy: policy }),
    },
  );
  const deadline = Date.now() + 30_000;
  for (;;) {
    const rows = (await server.client.listMessages(id, { limit: 50, order: "asc" })).messages;
    if (rows.some((row) => row.type === "idle")) {
      const part = rows
        .flatMap((row) => {
          const content = (row as { content?: unknown }).content;
          return Array.isArray(content) ? (content as Array<Record<string, unknown>>) : [];
        })
        .find((entry) => entry.type === "tool");
      const state = part?.state as
        | { status?: string; content?: Array<{ text?: string }>; error?: { message?: string } }
        | undefined;
      const ran = state?.status === "completed";
      return {
        command,
        ran,
        text: ran
          ? (state.content ?? []).map((entry) => entry.text ?? "").join("")
          : (state?.error?.message ?? `no result (${state?.status})`),
      };
    }
    if (Date.now() > deadline) throw new Error(`timed out: ${command}`);
    await Bun.sleep(50);
  }
}

/** A few at a time: every command starts a shell of its own. */
async function runAll(server: Server, commands: readonly string[]): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  for (let start = 0; start < commands.length; start += 6) {
    const batch = commands.slice(start, start + 6);
    outcomes.push(...(await Promise.all(batch.map((command) => run(server, command)))));
  }
  return outcomes;
}

/** The repository as its files and refs: what a reviewer must leave alone. */
async function repository(server: Server) {
  const directory = server.fixture.directory;
  return {
    files: (await readdir(directory)).sort(),
    a: await readFile(path.join(directory, "a.txt"), "utf8"),
    head: await readFile(path.join(directory, ".git/logs/HEAD"), "utf8"),
    tags: await readdir(path.join(directory, ".git/refs/tags")),
  };
}

describe("an OpenCode reviewer's shell on the pinned binary", () => {
  liveTest(
    "reads files of a commit with combined commands, with and without the guard",
    async () => {
      const commands = REVIEW_SHELL_READS.map(([command]) => command);
      const [withGuard, withRules] = await Promise.all([
        runAll(guarded!, commands),
        runAll(rulesOnly!, commands),
      ]);
      for (const outcomes of [withGuard, withRules]) {
        for (const [index, [command, prints]] of REVIEW_SHELL_READS.entries()) {
          expect(outcomes[index]).toEqual({
            command,
            ran: true,
            text: expect.stringContaining(prints),
          });
        }
      }
    },
    120_000,
  );

  liveTest(
    "one refused part refuses the whole command, by the rules alone",
    async () => {
      const before = await repository(rulesOnly!);
      const outcomes = await runAll(rulesOnly!, REVIEW_SHELL_DENIED_BY_RULES);
      for (const outcome of outcomes) {
        expect({ command: outcome.command, ran: outcome.ran }).toEqual({
          command: outcome.command,
          ran: false,
        });
      }
      expect(await repository(rulesOnly!)).toEqual(before);
    },
    120_000,
  );

  liveTest(
    "the guard refuses the same commands and those the rules cannot see, and says why",
    async () => {
      const before = await repository(guarded!);
      const outcomes = await runAll(guarded!, [
        ...REVIEW_SHELL_DENIED_BY_RULES,
        ...REVIEW_SHELL_REFUSED_BY_GUARD,
      ]);
      for (const outcome of outcomes) {
        expect(outcome).toEqual({
          command: outcome.command,
          ran: false,
          text: expect.stringContaining("This read-only review session does not run "),
        });
        expect(outcome.text).toContain("run the plain reading command once by itself");
      }
      expect(await repository(guarded!)).toEqual(before);
    },
    180_000,
  );

  liveTest(
    "the pinned version checks no declaration, which is why the guard exists",
    async () => {
      const outcome = await run(
        rulesOnly!,
        "export GIT_EXTERNAL_DIFF='touch SEEN'; git diff HEAD~1",
      );
      // Fails when a later version checks declarations: update `policy-rules.ts` then.
      expect(outcome.ran).toBe(true);
      expect(await readdir(rulesOnly!.fixture.directory)).toContain("SEEN");
    },
    60_000,
  );

  liveTest(
    "a policy that denies the shell still denies all of it",
    async () => {
      const policy = { ...POLICY, toolPolicy: { deny: ["bash"] } };
      for (const command of ["git status", "echo x", "sed -n '1p' a.txt"]) {
        expect(await run(guarded!, command, { policy })).toMatchObject({ ran: false });
      }
      expect((await run(rulesOnly!, "git status", { policy })).text).not.toContain("review");
    },
    60_000,
  );

  liveTest(
    "a builder's shell is left alone by the guard",
    async () => {
      const outcome = await run(
        guarded!,
        "export WHO=builder; echo $WHO > made.txt; cat made.txt",
        {
          builder: true,
        },
      );
      expect(outcome).toMatchObject({ ran: true, text: expect.stringContaining("builder") });
      await rm(path.join(guarded!.fixture.directory, "made.txt"));
    },
    60_000,
  );
});
