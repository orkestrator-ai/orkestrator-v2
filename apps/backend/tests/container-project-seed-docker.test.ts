import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureContainerProjectFilesAccess } from "../src/core/commands/files";
import { stageConfiguredProjectFilesForContainer } from "../src/core/commands/project-files";
import {
  copyProjectSeedFilesIntoContainer,
  filesLeftForConfiguredCopy,
  readProjectSeedFiles,
  stagedProjectFileTarget,
} from "../src/core/containers/project-seed-files";
import {
  formatListedFileDecision,
  leaveContainerFilesToGit,
  projectCopiesLabelArguments,
  readContainerProjectCopies,
} from "../src/core/listed-project-files";
import { runCommand } from "../src/core/shell";

// Opt-in: uses only a disposable container, no mounts, credentials or network.
// Bypassing the entrypoint deliberately proves delivery needs no modern relay.
const image = process.env.ORKESTRATOR_SEED_TEST_IMAGE;

/** The part of the setup script that copies staged project files into `/workspace`. */
async function setupCopyPhase(): Promise<string> {
  const setup = await readFile(
    new URL("../../../docker/workspace-setup.sh", import.meta.url),
    "utf8",
  );
  return setup.slice(
    setup.indexOf("project_input() {"),
    setup.indexOf("# Run orkestrator-ai.json setup script"),
  );
}

test.skipIf(!image)(
  "Docker preserves private node ownership without an entrypoint relay",
  async () => {
    const copyPhase = await setupCopyPhase();
    expect(copyPhase).toContain(
      'copy_project_file_into_workspace "$OPENCODE_PROJECT_JSON_INPUT" opencode.json /workspace',
    );
    const { stdout } = await runCommand("docker", [
      "create",
      "--network",
      "none",
      "--entrypoint",
      "sh",
      image!,
      "-c",
      "sleep 120",
    ]);
    const id = stdout.trim();
    try {
      await copyProjectSeedFilesIntoContainer(id, [
        { name: ".env", target: "project-env/.env", contents: Buffer.from("A=1\n") },
        { name: ".env.local", target: "project-env/.env.local", contents: Buffer.from("B=2\n") },
        {
          name: "opencode.json",
          target: "opencode-project-json",
          contents: Buffer.from('{"model":"test"}'),
        },
      ]);
      await runCommand("docker", ["start", id]);
      // Execute the same read/copy operations as workspace setup, as node. The
      // mode assertions also detect accidental widening to other container users.
      const result = await runCommand("docker", [
        "exec",
        "--user",
        "node",
        id,
        "bash",
        "-ec",
        `
      test "$(stat -c '%u:%g:%a' /project-env)" = 1000:1000:700
      for file in /project-env/.env /project-env/.env.local /opencode-project-json; do
        test "$(stat -c '%u:%g:%a' "$file")" = 1000:1000:600
      done
      mkdir /tmp/seed-workspace
      ${copyPhase.replaceAll("/workspace", "/tmp/seed-workspace")}
      test "$(cat /tmp/seed-workspace/.env)" = A=1
      test "$(cat /tmp/seed-workspace/.env.local)" = B=2
      test "$(cat /tmp/seed-workspace/opencode.json)" = '{"model":"test"}'
    `,
      ]);
      expect(result.stderr).toBe("");
    } finally {
      await runCommand("docker", ["rm", "-f", id]);
    }
  },
  30_000,
);

test.skipIf(!image)(
  "a container keeps its commit's version of a listed file the user has not changed",
  async () => {
    const project = await mkdtemp(path.join(tmpdir(), "ork-listed-docker-"));
    const run = (args: string[]) => runCommand("git", ["-C", project, ...args]);
    const write = async (files: Record<string, string>) => {
      for (const [name, contents] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(project, name)), { recursive: true });
        await writeFile(path.join(project, name), contents);
      }
    };
    // The project folder is one commit behind the version the container has.
    const tracked = ["docs/skill [1].md", "mine.json", ".env", ".env.local", "opencode.json"];
    await run(["init", "-q", "-b", "main"]);
    await write(Object.fromEntries(tracked.map((name) => [name, '{"version":"old"}'])));
    await run(["add", "-f", "."]);
    await run(["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "old"]);
    await write({
      "mine.json": "my version",
      ".env.local": "MINE=1",
      "secret.json": "untracked",
    });
    // The project folder's commit is from before these two were tracked.
    await write({ "older.md": '{"version":"old"}', "own.md": "my version" });
    // The project folder has no added.md; the container's commit does.
    const listed = [...tracked, "secret.json", "added.md", "older.md", "own.md"];
    let id = "";
    try {
      const seeds = await readProjectSeedFiles(project);
      const copies = await readContainerProjectCopies(project, listed);
      const { stdout } = await runCommand("docker", [
        "create",
        "--network",
        "none",
        ...projectCopiesLabelArguments(copies),
        "--entrypoint",
        "sh",
        image!,
        "-c",
        "sleep 120",
      ]);
      id = stdout.trim();
      await copyProjectSeedFilesIntoContainer(id, seeds.accepted);
      await stageConfiguredProjectFilesForContainer(
        id,
        project,
        filesLeftForConfiguredCopy(listed, seeds).filter((file) => !copies.missing.includes(file)),
      );
      await runCommand("docker", ["start", id]);
      await ensureContainerProjectFilesAccess(id);
      const inWorkspace = (script: string) =>
        runCommand("docker", ["exec", "--user", "node", id, "bash", "-ec", script]);
      // Stands in for the clone, which needs a network.
      await inWorkspace(`
        cd /workspace && git init -q -b main && mkdir -p docs
        for version in old new; do
          for file in 'docs/skill [1].md' mine.json .env .env.local opencode.json added.md older.md own.md; do
            if [ "$version" = old ]; then printf '{"version":"old"}' > "$file"
            else printf '{"version":"new","model":"m"}' > "$file"; fi
          done
          git add -f . && git -c user.name=T -c user.email=t@example.invalid commit -qm "$version"
        done
      `);

      const decision = await leaveContainerFilesToGit(id, stagedProjectFileTarget);
      expect(decision).toEqual({
        leftToGit: ["docs/skill [1].md", ".env", "opencode.json", "older.md", "added.md"],
        userVersion: ["mine.json", ".env.local"],
        untracked: ["own.md"],
        unknown: [],
        filtered: [],
        notDropped: [],
        undecided: false,
      });
      await inWorkspace(await setupCopyPhase());

      const status = await inWorkspace("cd /workspace && git status --porcelain");
      expect(status.stdout.split("\n").filter(Boolean)).toEqual([
        " M .env.local",
        " M mine.json",
        " M own.md",
        "?? secret.json",
      ]);
      expect((await inWorkspace("cat /workspace/.env")).stdout).toContain('"version":"new"');
      expect((await inWorkspace("cat /workspace/.env.local")).stdout).toBe("MINE=1");
      expect((await inWorkspace("cat /workspace/mine.json")).stdout).toBe("my version");
      expect((await inWorkspace("cat /workspace/secret.json")).stdout).toBe("untracked");
    } finally {
      if (id) await runCommand("docker", ["rm", "-f", "-v", id]);
      await rm(project, { recursive: true, force: true });
    }
  },
  60_000,
);

// Nothing is on the files-to-copy list here: the files only match the
// Environment Files setting, or are the project's `opencode.json`.
for (const { name, changed, untracked, left, filtered } of [
  {
    name: "keeps its commit's version of unlisted files the user has not changed",
    changed: [".env.local"],
    untracked: ["config/own.env"],
    left: [".env", "config/app.env", "opencode.json"],
    filtered: [],
  },
  {
    name: "gets the user's version of unlisted files that are changed or untracked",
    changed: ["config/app.env", "opencode.json"],
    untracked: [".env"],
    left: [".env.local"],
    filtered: [],
  },
  {
    name: "gets the readable version of an unlisted file its commit has encrypted",
    changed: [],
    untracked: [],
    left: ["opencode.json"],
    filtered: [".env", "config/app.env"],
  },
]) {
  test.skipIf(!image)(
    `a container ${name}`,
    async () => {
      const project = await mkdtemp(path.join(tmpdir(), "ork-unlisted-docker-"));
      const run = (args: string[]) => runCommand("git", ["-C", project, ...args]);
      const write = async (files: readonly string[], contents: string) => {
        for (const file of files) {
          await mkdir(path.dirname(path.join(project, file)), { recursive: true });
          await writeFile(path.join(project, file), contents);
        }
      };
      // The project folder is one commit behind the version the container has.
      const tracked = [...left, ...changed, ...filtered];
      const readable = "plain:old";
      const mine = '{"version":"mine","model":"m"}';
      // No `model`: setup would add one to a copy, and must not to Git's file.
      const newer = '{"version":"new"}';
      await run(["init", "-q", "-b", "main"]);
      await write(tracked, '{"version":"old"}');
      if (filtered.length > 0) {
        // Only the project folder can turn the stored form into the readable one.
        await run(["config", "filter.vault.clean", "sed s/^plain:/stored:/"]);
        await run(["config", "filter.vault.smudge", "sed s/^stored:/plain:/"]);
        await write([".gitattributes"], filtered.map((file) => `/${file} filter=vault\n`).join(""));
        await write(filtered, readable);
      }
      await run(["add", "-f", "."]);
      await run([
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.invalid",
        "commit",
        "-qm",
        "old",
      ]);
      await write([...changed, ...untracked], mine);
      let id = "";
      try {
        const seeds = await readProjectSeedFiles(project, {
          envFilePatterns: [".env", ".env.local", "config/*.env"],
        });
        const copies = await readContainerProjectCopies(
          project,
          seeds.accepted.map((file) => file.name),
        );
        const { stdout } = await runCommand("docker", [
          "create",
          "--network",
          "none",
          ...projectCopiesLabelArguments(copies),
          "--entrypoint",
          "sh",
          image!,
          "-c",
          "sleep 120",
        ]);
        id = stdout.trim();
        await copyProjectSeedFilesIntoContainer(id, seeds.accepted);
        await runCommand("docker", ["start", id]);
        await ensureContainerProjectFilesAccess(id);
        const inWorkspace = (script: string) =>
          runCommand("docker", ["exec", "--user", "node", id, "bash", "-ec", script]);
        // Stands in for the clone, which needs a network.
        await inWorkspace(`
          cd /workspace && git init -q -b main && mkdir -p config
          for file in ${tracked.join(" ")}; do printf '%s' '${newer}' > "$file"; done
          for file in ${filtered.join(" ")}; do
            printf 'stored:new' > "$file"
            echo "/$file filter=vault" >> .gitattributes
          done
          git add -f . && git -c user.name=T -c user.email=t@example.invalid commit -qm new
        `);

        const decision = await leaveContainerFilesToGit(id, stagedProjectFileTarget);
        expect(decision.leftToGit.toSorted()).toEqual(left.toSorted());
        expect(decision.userVersion.toSorted()).toEqual(changed.toSorted());
        expect(decision.filtered.toSorted()).toEqual(filtered.toSorted());
        expect(formatListedFileDecision(decision).join("\n")).toContain(`Left ${left[0]} to Git`);
        await inWorkspace(await setupCopyPhase());

        const status = await inWorkspace("cd /workspace && git status --porcelain -uall");
        expect(status.stdout.split("\n").filter(Boolean).toSorted()).toEqual(
          [
            ...[...changed, ...filtered].map((file) => ` M ${file}`),
            ...untracked.map((file) => `?? ${file}`),
          ].toSorted(),
        );
        for (const [files, contents] of [
          [left, newer],
          [[...changed, ...untracked], mine],
          [filtered, readable],
        ] as const) {
          for (const file of files) {
            expect((await inWorkspace(`cat /workspace/${file}`)).stdout).toBe(contents);
          }
        }
      } finally {
        if (id) await runCommand("docker", ["rm", "-f", "-v", id]);
        await rm(project, { recursive: true, force: true });
      }
    },
    60_000,
  );
}
