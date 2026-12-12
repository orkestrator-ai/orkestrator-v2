/**
 * network-bytes 2014: what a minute of the Files panel's All files poll costs,
 * before and after, on a quiet worktree.
 *
 *   mise exec -- bun apps/backend/scripts/files-panel-poll-bytes.ts \
 *     [--directories 4] [--expanded 40] [--json]
 *
 * A temporary worktree with `--directories` grafted directories (read
 * separately) among `--expanded` expanded paths. The poll runs every 5 s, so a
 * minute is 12 ticks. "Before" is what each tick sent until 2014: a tree read
 * with the expanded list, a git status read and one subtree read per grafted
 * directory, each conditional and answered unchanged. "After" is the real
 * `get_files_panel_snapshot` handler: the first tick sends the lists, the
 * other eleven name the view by its digest and are answered unchanged. Sizes
 * are the JSON request arguments plus the JSON answer; transport framing is
 * outside them. Nothing here touches a real data directory or the network.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  filesPanelKnownDigest,
  filesPanelViewDigest,
} from "@orkestrator/protocol/files-panel-poll";
import type { CommandContext } from "../src/core/commands/context.js";
import {
  answerFilesPanelPoll,
  resetFilesPanelPollCaches,
} from "../src/core/commands/files-panel-poll.js";

function option(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? Number(process.argv[index + 1]) : fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`--${name} must be at least 1`);
  return value;
}

const DIRECTORIES = option("directories", 4);
const EXPANDED = Math.max(option("expanded", 40), DIRECTORIES);
const TICKS = 12;
const json = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const digest = "0".repeat(64);

const root = await mkdtemp(path.join(os.tmpdir(), "files-panel-poll-bytes-"));
try {
  const expandedPaths = Array.from(
    { length: EXPANDED },
    (_, index) => `packages/module-${String(index).padStart(3, "0")}/src/components`,
  ).sort();
  const directories = expandedPaths.slice(0, DIRECTORIES);
  for (const directory of directories) {
    await mkdir(path.join(root, directory), { recursive: true });
    for (let file = 0; file < 8; file += 1) {
      await writeFile(path.join(root, directory, `file-${file}.ts`), "export {};\n");
    }
  }
  const tree = [{ name: "packages", path: "packages", isDirectory: true, children: [] }];
  const context = {
    runtime: {
      diffStats: {
        service: {
          readTree: async () => ({ tree, view: undefined }),
          readFileList: async () => ({ changes: [], digest, view: undefined }),
        },
      },
    },
  } as unknown as CommandContext;

  // Before: 2 + directories conditional reads a tick, all unchanged.
  const unchanged = { unchanged: true, digest };
  const beforeTick =
    json({ worktreePath: root, knownDigest: digest, expandedPaths }) +
    json(unchanged) +
    json({
      worktreePath: root,
      targetBranch: "main",
      includeUncommitted: true,
      knownDigest: digest,
    }) +
    json(unchanged) +
    directories.reduce(
      (total, directory) =>
        total +
        json({ worktreePath: root, directory, knownDigest: digest, directChildren: true }) +
        json(unchanged),
      0,
    );

  // After: the real handler, the first tick with the lists, then digests.
  resetFilesPanelPollCaches();
  const viewDigest = filesPanelViewDigest(expandedPaths, directories);
  let afterBytes = 0;
  let afterInvokes = 0;
  let quietTickBytes = 0;
  let known: string | undefined;
  let held: {
    tree: string | undefined;
    status: string | undefined;
    directories: Array<string | undefined>;
  } = { tree: undefined, status: undefined, directories: [] };
  for (let tick = 0; tick < TICKS; tick += 1) {
    const request = {
      worktreePath: root,
      targetBranch: "main",
      viewDigest,
      ...(known === undefined ? {} : { knownDigest: known }),
      ...(tick === 0 ? { expandedPaths, directories } : {}),
    };
    const answer = await answerFilesPanelPoll(request, context);
    quietTickBytes = json(request) + json(answer);
    afterBytes += quietTickBytes;
    afterInvokes += 1;
    if (answer.status === "changed") {
      held = {
        tree: answer.tree?.digest ?? held.tree,
        status: answer.changes?.digest ?? held.status,
        directories: directories.map(
          (directory, index) =>
            answer.subtrees?.find((entry) => entry.directory === directory)?.digest ??
            held.directories[index],
        ),
      };
      // The client computes the digest it holds from the parts it installed.
      known = filesPanelKnownDigest({ viewDigest, ...held });
      if (known !== answer.digest) throw new Error("client and backend digests disagree");
    } else if (answer.status !== "unchanged") {
      throw new Error(`unexpected answer ${answer.status}`);
    }
  }

  const result = {
    directories: DIRECTORIES,
    expanded: EXPANDED,
    ticks: TICKS,
    before: { invokes: TICKS * (2 + DIRECTORIES), bytes: TICKS * beforeTick },
    after: { invokes: afterInvokes, bytes: afterBytes, quietTickBytes },
  };
  if (process.argv.includes("--json")) console.log(JSON.stringify(result));
  else {
    console.log(
      `${DIRECTORIES} directories, ${EXPANDED} expanded, ${TICKS} ticks: ` +
        `before ${result.before.invokes} invokes ${result.before.bytes} B, ` +
        `after ${result.after.invokes} invokes ${result.after.bytes} B ` +
        `(the first tick, which sends the view and every part, is included; ` +
        `a quiet tick is ${quietTickBytes} B, before ${beforeTick} B)`,
    );
  }
} finally {
  resetFilesPanelPollCaches();
  await rm(root, { recursive: true, force: true });
}
