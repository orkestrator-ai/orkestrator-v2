import { describe, expect, test } from "bun:test";
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { READ_ONLY_TOOLS, WAITING_TOOLS } from "./services/read-only-policy.js";
import { CLAUDE_RESUME_ORPHAN_SUMMARY } from "./services/session-manager-background-tasks.js";
import { NATIVE_GOAL_TOOL_NAMES } from "./services/session-manager-prompt-query.js";

type PackageManifest = {
  dependencies?: Record<string, string>;
};

type InstalledSdkManifest = {
  version?: string;
  claudeCodeVersion?: string;
};

// Every test runs its own subprocess and temporary directory and shares no
// state, so they run concurrently: each pays a cold SDK import.
describe("Claude Agent SDK runtime compatibility", () => {
  test.concurrent(
    "loads the real pinned SDK and constructs the query interface used by the bridge",
    async () => {
      const packageRoot = join(import.meta.dir, "..");
      const bridgeManifest = JSON.parse(
        await readFile(join(packageRoot, "package.json"), "utf8"),
      ) as PackageManifest;
      const expectedSdkVersion = bridgeManifest.dependencies?.["@anthropic-ai/claude-agent-sdk"];
      expect(expectedSdkVersion).toMatch(/^\d+\.\d+\.\d+$/);

      const installedSdkRoot = join(
        packageRoot,
        "node_modules",
        "@anthropic-ai",
        "claude-agent-sdk",
      );
      const installedManifest = JSON.parse(
        await readFile(join(installedSdkRoot, "package.json"), "utf8"),
      ) as InstalledSdkManifest;
      expect(installedManifest.version).toBe(expectedSdkVersion);
      expect(installedManifest.claudeCodeVersion).toMatch(/^\d+\.\d+\.\d+$/);

      // Run in a separate process because session-manager-*.test.ts intentionally
      // replaces this package with a module-level mock. The probe constructs and
      // closes a real Query without iterating it, so it exercises package/native
      // resolution without making an authenticated API request.
      const probe = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
          import { query } from "@anthropic-ai/claude-agent-sdk";
          const request = query({
            prompt: "local compatibility probe",
            options: { maxTurns: 0 },
          });
          const result = {
            query: typeof query,
            iterator: typeof request[Symbol.asyncIterator],
            supportedModels: typeof request.supportedModels,
            close: typeof request.close,
          };
          await request.close();
          console.log(JSON.stringify(result));
        `,
        ],
        {
          cwd: packageRoot,
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(probe.stdout).text(),
        new Response(probe.stderr).text(),
        probe.exited,
      ]);

      expect(exitCode, stderr).toBe(0);
      expect(JSON.parse(stdout)).toEqual({
        query: "function",
        iterator: "function",
        supportedModels: "function",
        close: "function",
      });
    },
    15_000,
  );

  // -------------------------------------------------------------------------
  // Feature-detected entry points
  // -------------------------------------------------------------------------
  //
  // The bridge guards every one of these with `typeof x === "function"` and
  // degrades silently when it is missing: a vanished `listSessions` means no
  // session is ever adopted, a vanished `rewindFiles` means the rewind endpoint
  // throws "not supported", and a vanished `stopTask` means a background task
  // can never be stopped. All of those look like a working build. This probe is
  // what turns an SDK upgrade that drops one of them into a failing test rather
  // than a feature that quietly stops existing.

  test.concurrent(
    "exposes every module-level and iterator-level entry point the bridge feature-detects",
    async () => {
      const packageRoot = join(import.meta.dir, "..");

      const probe = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
          import * as sdk from "@anthropic-ai/claude-agent-sdk";
          const request = sdk.query({
            prompt: "local compatibility probe",
            options: { maxTurns: 0 },
          });
          const result = {
            module: {
              listSessions: typeof sdk.listSessions,
              getSessionInfo: typeof sdk.getSessionInfo,
              getSessionMessages: typeof sdk.getSessionMessages,
              renameSession: typeof sdk.renameSession,
              forkSession: typeof sdk.forkSession,
            },
            iterator: {
              supportedAgents: typeof request.supportedAgents,
              rewindFiles: typeof request.rewindFiles,
              stopTask: typeof request.stopTask,
              getContextUsage: typeof request.getContextUsage,
              applyFlagSettings: typeof request.applyFlagSettings,
              // Undeclared in sdk.d.ts; Ultracode's runtime check reads it.
              getSettings: typeof request.getSettings,
            },
          };
          await request.close();
          console.log(JSON.stringify(result));
        `,
        ],
        {
          cwd: packageRoot,
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(probe.stdout).text(),
        new Response(probe.stderr).text(),
        probe.exited,
      ]);

      expect(exitCode, stderr).toBe(0);
      expect(JSON.parse(stdout)).toEqual({
        module: {
          listSessions: "function",
          getSessionInfo: "function",
          getSessionMessages: "function",
          renameSession: "function",
          forkSession: "function",
        },
        iterator: {
          supportedAgents: "function",
          rewindFiles: "function",
          stopTask: "function",
          getContextUsage: "function",
          applyFlagSettings: "function",
          getSettings: "function",
        },
      });
    },
    15_000,
  );

  // A tool-name rule the CLI does not recognise matches nothing: a renamed
  // tool silently leaves the read-only allowlist, and a waiting tool loses
  // the refusal that tells the coordinator why.
  test.concurrent(
    "names only tools the SDK lists as built-in or as a legacy alias",
    async () => {
      const packageRoot = join(import.meta.dir, "..");
      const probe = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
          import * as sdk from "@anthropic-ai/claude-agent-sdk";
          console.log(JSON.stringify({
            builtin: sdk.BUILTIN_TOOL_NAMES ?? null,
            aliases: sdk.LEGACY_TOOL_NAME_ALIASES ?? null,
          }));
        `,
        ],
        { cwd: packageRoot, stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(probe.stdout).text(),
        new Response(probe.stderr).text(),
        probe.exited,
      ]);
      expect(exitCode, stderr).toBe(0);
      const { builtin, aliases } = JSON.parse(stdout) as {
        builtin: string[] | null;
        aliases: Record<string, string> | null;
      };
      // Both are @alpha exports; an SDK that drops them skips the guard.
      if (!builtin || !aliases) return;
      const known = new Set([...builtin, ...Object.keys(aliases)]);
      const unknown = [...READ_ONLY_TOOLS, ...WAITING_TOOLS, ...NATIVE_GOAL_TOOL_NAMES].filter(
        (name) => !known.has(name),
      );
      expect(unknown).toEqual([]);
      // The native goal tool is closed by its current name, not only an alias
      // the CLI may one day drop.
      expect(builtin).toContain(NATIVE_GOAL_TOOL_NAMES[0]);
    },
    15_000,
  );

  test.concurrent(
    "still accepts the listSessions option that scopes a bridge to its own worktree",
    async () => {
      const packageRoot = join(import.meta.dir, "..");

      // Every Orkestrator environment is a worktree of the same repository and
      // this option defaults to `true`, so if it were ever dropped each bridge
      // would silently start adopting its siblings' sessions again.
      const probe = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
          import { listSessions } from "@anthropic-ai/claude-agent-sdk";
          const sessions = await listSessions({
            dir: process.cwd(),
            includeProgrammatic: true,
            includeWorktrees: false,
          });
          console.log(JSON.stringify({ ok: Array.isArray(sessions) }));
        `,
        ],
        {
          cwd: packageRoot,
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(probe.stdout).text(),
        new Response(probe.stderr).text(),
        probe.exited,
      ]);

      expect(exitCode, stderr).toBe(0);
      expect(JSON.parse(stdout)).toEqual({ ok: true });
    },
    15_000,
  );

  test.concurrent(
    "routes AskUserQuestion through canUseTool under bypassPermissions",
    async () => {
      const packageRoot = join(import.meta.dir, "..");
      const fixtureDir = await mkdtemp(join(tmpdir(), "claude-sdk-contract-"));
      const executable = join(fixtureDir, "fake-claude");
      const responseFile = join(fixtureDir, "response.json");
      await copyFile(join(import.meta.dir, "testing", "fake-ask-user-question-cli.ts"), executable);
      await chmod(executable, 0o755);

      try {
        const probe = Bun.spawn(
          [
            process.execPath,
            "-e",
            `
            import { query } from "@anthropic-ai/claude-agent-sdk";
            let callbackCount = 0;
            const request = query({
              prompt: "Run the deterministic question contract",
              options: {
                pathToClaudeCodeExecutable: process.env.CLAUDE_SDK_CONTRACT_EXECUTABLE,
                permissionMode: "bypassPermissions",
                allowDangerouslySkipPermissions: true,
                maxTurns: 1,
                canUseTool: async (toolName, input) => {
                  callbackCount += 1;
                  await new Promise((resolve) => setTimeout(resolve, 25));
                  return {
                    behavior: "allow",
                    updatedInput: {
                      ...input,
                      answers: { "Choose a deterministic answer": "Continue" },
                    },
                  };
                },
              },
            });
            let resultSeen = false;
            for await (const message of request) {
              if (message.type === "result") resultSeen = true;
            }
            console.log(JSON.stringify({ callbackCount, resultSeen }));
          `,
          ],
          {
            cwd: packageRoot,
            env: {
              ...process.env,
              CLAUDE_SDK_CONTRACT_EXECUTABLE: executable,
              CLAUDE_SDK_CONTRACT_RESPONSE_FILE: responseFile,
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );

        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(probe.stdout).text(),
          new Response(probe.stderr).text(),
          probe.exited,
        ]);
        expect(exitCode, stderr).toBe(0);
        expect(JSON.parse(stdout)).toEqual({ callbackCount: 1, resultSeen: true });

        const captured = JSON.parse(await readFile(responseFile, "utf8")) as {
          argv: string[];
          response: {
            subtype: string;
            response: { behavior: string; updatedInput: { answers: Record<string, string> } };
          };
        };
        // SDK 0.3.295 joins option values (`--permission-mode=bypassPermissions`);
        // earlier releases pass the value as the next argument.
        const modeIndex = captured.argv.indexOf("--permission-mode");
        const permissionMode = captured.argv.includes("--permission-mode=bypassPermissions")
          ? "bypassPermissions"
          : modeIndex >= 0
            ? captured.argv[modeIndex + 1]
            : undefined;
        expect(permissionMode).toBe("bypassPermissions");
        expect(captured.response).toMatchObject({
          subtype: "success",
          response: {
            behavior: "allow",
            updatedInput: {
              answers: { "Choose a deterministic answer": "Continue" },
            },
          },
        });
      } finally {
        await rm(fixtureDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  // Automatic account switching resumes a conversation on another account,
  // and Claude Code 2.1.341 continues it only with `--allow-account-switch`
  // (`claude-account-switch.ts`); auto mode's unchecked actions reach
  // `canUseTool` only when initialize declares `askWhenAutoModeCannotCheck`.
  test.concurrent(
    "launches a cold PATH resume and parks a real SDK unchecked request",
    async () => {
      const packageRoot = join(import.meta.dir, "..");
      const fixtureDir = await mkdtemp(join(tmpdir(), "claude-sdk-launch-contract-"));
      const executable = join(fixtureDir, "claude");
      const recordFile = join(fixtureDir, "launch.json");
      await copyFile(join(import.meta.dir, "testing", "fake-launch-recorder-cli.ts"), executable);
      await chmod(executable, 0o755);

      try {
        const probe = Bun.spawn(
          [
            process.execPath,
            "-e",
            `
            import { createSession, sendPrompt, respondToInteraction } from "./src/services/session-manager.js";
            import { eventEmitter } from "./src/services/event-emitter.js";
            const session = createSession("SDK contract");
            session.sdkSessionId = "00000000-0000-4000-8000-00000000c0de";
            session.executionPolicy = {
              id: "interactive-host",
              approvals: "auto-approve",
              sandbox: "none",
              projectResources: false,
              networkAccess: "full",
            };
            let pending;
            const stop = eventEmitter.subscribe((event) => {
              if (event.type !== "interaction.requested" || event.sessionId !== session.id) return;
              pending = event.data;
              respondToInteraction(event.data.id, { action: "accept" }, session.id);
            });
            try {
              await sendPrompt(session.id, "Run the launch contract", { permissionMode: "auto" });
            } finally {
              stop();
            }
            console.log(JSON.stringify({ pending, status: session.status }));
          `,
          ],
          {
            cwd: packageRoot,
            env: {
              PATH: [fixtureDir, dirname(process.execPath), process.env.PATH].join(delimiter),
              HOME: fixtureDir,
              XDG_CONFIG_HOME: fixtureDir,
              CLAUDE_CONFIG_DIR: fixtureDir,
              CLAUDE_CLI_PATH: "claude",
              CWD: fixtureDir,
              GITHUB_PERSONAL_ACCESS_TOKEN: "fixture",
              CLAUDE_SDK_CONTRACT_RESPONSE_FILE: recordFile,
            },
            timeout: 10_000,
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(probe.stdout).text(),
          new Response(probe.stderr).text(),
          probe.exited,
        ]);
        expect(exitCode, stderr).toBe(0);
        expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({
          pending: { kind: "command-approval", humanRequired: true },
          status: "idle",
        });

        const launch = JSON.parse(await readFile(recordFile, "utf8")) as {
          argv: string[];
          initialize: Record<string, unknown> | null;
          response: unknown;
        };
        // A null value is a bare flag, never `--allow-account-switch=null`.
        expect(launch.argv).toContain("--allow-account-switch");
        expect(launch.argv.some((arg) => arg.startsWith("--allow-account-switch="))).toBe(false);
        expect(
          launch.argv.includes("--resume=00000000-0000-4000-8000-00000000c0de") ||
            launch.argv[launch.argv.indexOf("--resume") + 1] ===
              "00000000-0000-4000-8000-00000000c0de",
        ).toBe(true);
        expect(launch.initialize).toMatchObject({ askWhenAutoModeCannotCheck: true });
        expect(launch.response).toMatchObject({
          subtype: "success",
          response: { behavior: "allow", updatedInput: { command: "pwd" } },
        });
      } finally {
        await rm(fixtureDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  // The bridge continues a turn whose CLI was killed under it
  // (`killedClaudeProcessSignal`), and reads that from two fields the SDK
  // attaches to its exit error but does not document.
  test.concurrent(
    "classifies a CLI killed mid-turn by its signal",
    async () => {
      const packageRoot = join(import.meta.dir, "..");
      const fixtureDir = await mkdtemp(join(tmpdir(), "claude-sdk-killed-contract-"));
      const executable = join(fixtureDir, "fake-claude");
      await copyFile(join(import.meta.dir, "testing", "fake-killed-cli.ts"), executable);
      await chmod(executable, 0o755);

      try {
        for (const signal of ["SIGKILL", "SIGTERM"]) {
          const probe = Bun.spawn(
            [
              process.execPath,
              "-e",
              `
              import { query } from "@anthropic-ai/claude-agent-sdk";
              const request = query({
                prompt: "Run the killed-process contract",
                options: { pathToClaudeCodeExecutable: process.env.CLAUDE_SDK_CONTRACT_EXECUTABLE },
              });
              let caught;
              try {
                for await (const _message of request) {}
              } catch (error) {
                caught = { errorClass: error.errorClass, signal: error.signal };
              }
              console.log(JSON.stringify(caught ?? null));
            `,
            ],
            {
              cwd: packageRoot,
              env: {
                ...process.env,
                CLAUDE_SDK_CONTRACT_EXECUTABLE: executable,
                CLAUDE_SDK_CONTRACT_SIGNAL: signal,
              },
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(probe.stdout).text(),
            new Response(probe.stderr).text(),
            probe.exited,
          ]);
          expect(exitCode, stderr).toBe(0);
          expect(JSON.parse(stdout)).toEqual({ errorClass: "process_killed_by_signal", signal });
        }
      } finally {
        await rm(fixtureDir, { recursive: true, force: true });
      }
    },
    20_000,
  );

  test.concurrent(
    "keeps streaming input open across a result while a background process runs",
    async () => {
      const packageRoot = join(import.meta.dir, "..");
      const fixtureDir = await mkdtemp(join(tmpdir(), "claude-sdk-background-contract-"));
      const executable = join(fixtureDir, "fake-claude");
      const markerFile = join(fixtureDir, "background-marker.txt");
      await copyFile(join(import.meta.dir, "testing", "fake-background-task-cli.ts"), executable);
      await chmod(executable, 0o755);

      try {
        const probe = Bun.spawn(
          [
            process.execPath,
            "-e",
            `
            import { query } from "@anthropic-ai/claude-agent-sdk";
            let releaseInput;
            async function* input() {
              yield {
                type: "user",
                message: { role: "user", content: [{ type: "text", text: "background contract" }] },
                parent_tool_use_id: null,
              };
              await new Promise((resolve) => { releaseInput = resolve; });
            }
            const request = query({
              prompt: input(),
              options: {
                pathToClaudeCodeExecutable: process.env.CLAUDE_SDK_CONTRACT_EXECUTABLE,
                permissionMode: "bypassPermissions",
                allowDangerouslySkipPermissions: true,
                maxTurns: 1,
              },
            });
            let resultSeen = false;
            let taskCompleted = false;
            for await (const message of request) {
              if (message.type === "result") resultSeen = true;
              if (
                message.type === "system"
                && message.subtype === "task_notification"
                && message.status === "completed"
              ) {
                taskCompleted = true;
                releaseInput?.();
              }
            }
            console.log(JSON.stringify({ resultSeen, taskCompleted }));
          `,
          ],
          {
            cwd: packageRoot,
            env: {
              ...process.env,
              CLAUDE_SDK_CONTRACT_EXECUTABLE: executable,
              CLAUDE_SDK_BACKGROUND_MARKER_FILE: markerFile,
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );

        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(probe.stdout).text(),
          new Response(probe.stderr).text(),
          probe.exited,
        ]);
        expect(exitCode, stderr).toBe(0);
        expect(JSON.parse(stdout)).toEqual({ resultSeen: true, taskCompleted: true });
        expect(await readFile(markerFile, "utf8")).toBe("completed");
      } finally {
        await rm(fixtureDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  test.concurrent(
    "delivers a root continuation and second result after a background notification",
    async () => {
      const packageRoot = join(import.meta.dir, "..");
      const fixtureDir = await mkdtemp(join(tmpdir(), "claude-sdk-background-continuation-"));
      const executable = join(fixtureDir, "fake-claude");
      const markerFile = join(fixtureDir, "background-marker.txt");
      await copyFile(join(import.meta.dir, "testing", "fake-background-task-cli.ts"), executable);
      await chmod(executable, 0o755);

      try {
        const probe = Bun.spawn(
          [
            process.execPath,
            "-e",
            `
            import { query } from "@anthropic-ai/claude-agent-sdk";
            let releaseInput;
            async function* input() {
              yield {
                type: "user",
                message: { role: "user", content: [{ type: "text", text: "background continuation contract" }] },
                parent_tool_use_id: null,
              };
              await new Promise((resolve) => { releaseInput = resolve; });
            }
            const request = query({
              prompt: input(),
              options: {
                pathToClaudeCodeExecutable: process.env.CLAUDE_SDK_CONTRACT_EXECUTABLE,
                permissionMode: "bypassPermissions",
                allowDangerouslySkipPermissions: true,
                maxTurns: 2,
              },
            });
            const sequence = [];
            let resultCount = 0;
            for await (const message of request) {
              if (message.type === "result") {
                resultCount += 1;
                sequence.push(\`result:\${resultCount}\`);
                if (resultCount === 2) releaseInput?.();
              }
              if (message.type === "system" && message.subtype === "task_notification") {
                sequence.push("task_notification");
              }
              if (
                message.type === "assistant"
                && message.message?.id === "contract-background-continuation-assistant"
              ) {
                sequence.push("root_assistant");
              }
            }
            console.log(JSON.stringify({ sequence, resultCount }));
          `,
          ],
          {
            cwd: packageRoot,
            env: {
              ...process.env,
              CLAUDE_SDK_CONTRACT_EXECUTABLE: executable,
              CLAUDE_SDK_BACKGROUND_MARKER_FILE: markerFile,
              CLAUDE_SDK_BACKGROUND_CONTINUATION: "1",
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );

        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(probe.stdout).text(),
          new Response(probe.stderr).text(),
          probe.exited,
        ]);
        expect(exitCode, stderr).toBe(0);
        expect(JSON.parse(stdout)).toEqual({
          sequence: ["result:1", "task_notification", "root_assistant", "result:2"],
          resultCount: 2,
        });
        expect(await readFile(markerFile, "utf8")).toBe("completed");
      } finally {
        await rm(fixtureDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  test.concurrent(
    "background contract fixture rejects invalid setup and reports child failure",
    async () => {
      const fixtureDir = await mkdtemp(join(tmpdir(), "claude-sdk-background-fixture-"));
      const fixture = join(import.meta.dir, "testing", "fake-background-task-cli.ts");
      const markerFile = join(fixtureDir, "background-marker.txt");

      try {
        const withoutMarker = Bun.spawn([process.execPath, fixture], {
          env: Object.fromEntries(
            Object.entries(process.env).filter(
              ([key]) => key !== "CLAUDE_SDK_BACKGROUND_MARKER_FILE",
            ),
          ) as Record<string, string>,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        expect(await withoutMarker.exited).toBe(2);

        const malformed = Bun.spawn([process.execPath, fixture], {
          env: { ...process.env, CLAUDE_SDK_BACKGROUND_MARKER_FILE: markerFile },
          stdin: new TextEncoder().encode("not-json\n"),
          stdout: "ignore",
          stderr: "pipe",
        });
        const malformedStderr = await new Response(malformed.stderr).text();
        expect(await malformed.exited).toBe(3);
        expect(malformedStderr).toBe("Malformed JSON input\n");

        // A child that exits non-zero and one killed by a signal are different
        // terminal shapes: the second reports a null exit code, so a fixture that
        // only reads the code cannot describe what actually happened.
        for (const [childMode, summary] of [
          ["fail", "Contract task failed with exit code 17"],
          ["signal", "Contract task failed with signal SIGKILL"],
        ] as const) {
          const failedChild = Bun.spawn([process.execPath, fixture], {
            env: {
              ...process.env,
              CLAUDE_SDK_BACKGROUND_MARKER_FILE: markerFile,
              CLAUDE_SDK_BACKGROUND_CHILD_MODE: childMode,
            },
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          });
          failedChild.stdin.write(
            `${JSON.stringify({
              type: "user",
              session_id: `contract-background-${childMode}-session`,
            })}\n`,
          );
          await failedChild.stdin.flush();

          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(failedChild.stdout).text(),
            new Response(failedChild.stderr).text(),
            failedChild.exited,
          ]);
          expect(exitCode, stderr).toBe(0);
          const messages = stdout
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
          expect(messages).toContainEqual(
            expect.objectContaining({
              type: "system",
              subtype: "task_notification",
              task_id: "contract-background-task",
              status: "failed",
              summary,
            }),
          );
          expect(messages.at(-1)).toMatchObject({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [],
          });
          expect(await readFile(markerFile, "utf8").catch(() => null)).toBeNull();
        }
      } finally {
        await rm(fixtureDir, { recursive: true, force: true });
      }
    },
    20_000,
  );

  test.concurrent(
    "contract fixture records one response and refuses to run unconfigured",
    async () => {
      const fixtureDir = await mkdtemp(join(tmpdir(), "claude-sdk-fixture-"));
      const fixture = join(import.meta.dir, "testing", "fake-ask-user-question-cli.ts");
      const responseFile = join(fixtureDir, "response.json");

      try {
        // Without a destination it must exit rather than silently discard the
        // capture the assertions depend on.
        const unconfigured = Bun.spawn([process.execPath, fixture], {
          env: Object.fromEntries(
            Object.entries(process.env).filter(
              ([key]) => key !== "CLAUDE_SDK_CONTRACT_RESPONSE_FILE",
            ),
          ) as Record<string, string>,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        expect(await unconfigured.exited).toBe(2);

        // Two identical control responses must leave one parseable document, not
        // two concatenated ones that fail with an opaque syntax error.
        const duplicate = {
          type: "control_response",
          response: {
            request_id: "contract-question-request",
            subtype: "success",
            response: { behavior: "allow" },
          },
        };
        const recorder = Bun.spawn([process.execPath, fixture], {
          env: { ...process.env, CLAUDE_SDK_CONTRACT_RESPONSE_FILE: responseFile },
          stdin: new TextEncoder().encode(
            `${JSON.stringify(duplicate)}\n${JSON.stringify(duplicate)}\n`,
          ),
          stdout: "ignore",
          stderr: "pipe",
        });
        const stderr = await new Response(recorder.stderr).text();
        expect(await recorder.exited, stderr).toBe(0);
        const captured = JSON.parse(await readFile(responseFile, "utf8")) as {
          response: { request_id: string };
        };
        expect(captured.response.request_id).toBe("contract-question-request");
      } finally {
        await rm(fixtureDir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  // The container image ships only the main SDK package: the builder deletes
  // every claude-agent-sdk-* platform package, because the bridge always passes
  // the pinned CLI (`claudeExecutableOptions()` from CLAUDE_CLI_PATH). That is
  // only safe while the SDK runs the executable it is given and looks up its
  // own platform binary solely when none is passed. This rebuilds the image's
  // layout (the SDK package alone, no platform package resolvable) and pins
  // both halves, so an SDK that ignores the passed path, or resolves its binary
  // unconditionally, fails here instead of breaking every container turn.
  // See docs/development/container-qualification.md.
  test.concurrent(
    "runs the passed executable without any platform package, and needs one only when none is passed",
    async () => {
      const sdkRoot = await realpath(
        join(import.meta.dir, "..", "node_modules", "@anthropic-ai", "claude-agent-sdk"),
      );
      const fixtureDir = await realpath(await mkdtemp(join(tmpdir(), "claude-sdk-no-platform-")));
      try {
        const scope = join(fixtureDir, "node_modules", "@anthropic-ai");
        await mkdir(scope, { recursive: true });
        await cp(sdkRoot, join(scope, "claude-agent-sdk"), { recursive: true, dereference: true });
        expect(await readdir(scope)).toEqual(["claude-agent-sdk"]);

        const marker = join(fixtureDir, "spawned.txt");
        const executable = join(fixtureDir, "fake-claude");
        await writeFile(
          executable,
          '#!/bin/sh\nprintf "%s" "$0" > "$FAKE_CLAUDE_MARKER"\nexit 3\n',
        );
        await chmod(executable, 0o755);

        const probeFile = join(fixtureDir, "probe.mjs");
        await writeFile(
          probeFile,
          `
          import { query } from "@anthropic-ai/claude-agent-sdk";
          async function attempt(options) {
            try {
              const request = query({
                prompt: "executable path probe",
                options: { maxTurns: 1, ...options },
              });
              for await (const _ of request) {}
              return { error: null };
            } catch (error) {
              return { error: String(error?.message ?? error) };
            }
          }
          const explicit = await attempt({
            pathToClaudeCodeExecutable: process.env.FAKE_CLAUDE_EXECUTABLE,
          });
          const unset = await attempt({});
          console.log(JSON.stringify({ explicit, unset }));
        `,
        );

        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) {
          if (value !== undefined && key !== "NODE_PATH" && key !== "CLAUDE_CLI_PATH") {
            env[key] = value;
          }
        }
        // --no-install: a missing platform package must stay missing rather
        // than being fetched by Bun's auto-install.
        const probe = Bun.spawn([process.execPath, "--no-install", probeFile], {
          cwd: fixtureDir,
          env: {
            ...env,
            FAKE_CLAUDE_EXECUTABLE: executable,
            FAKE_CLAUDE_MARKER: marker,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(probe.stdout).text(),
          new Response(probe.stderr).text(),
          probe.exited,
        ]);
        expect(exitCode, stderr).toBe(0);
        const result = JSON.parse(stdout) as {
          explicit: { error: string | null };
          unset: { error: string | null };
        };

        // Passed path: the SDK spawned exactly that executable (the fake then
        // exits, so the turn itself fails) and never looked for its own copy.
        expect(await readFile(marker, "utf8")).toBe(executable);
        expect(result.explicit.error ?? "").not.toContain("Native CLI binary");

        // No path: the SDK needs a platform package, which is what the image
        // no longer carries, and says so rather than running anything else.
        expect(result.unset.error).toMatch(/Native CLI binary for \S+ not found/);
      } finally {
        await rm(fixtureDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  // The bridge recognises the CLI's resume scan by its exact summary. If an
  // upgrade rewords it, those tasks fall back to one stopped card each.
  test.concurrent(
    "the pinned CLI still settles resume orphans with the summary the bridge matches",
    async () => {
      const sdkRoot = await realpath(
        join(import.meta.dir, "..", "node_modules", "@anthropic-ai", "claude-agent-sdk"),
      );
      const scope = dirname(sdkRoot);
      const nativePackage = (await readdir(scope)).find((name) =>
        name.startsWith("claude-agent-sdk-"),
      );
      expect(nativePackage, `no native CLI package beside ${sdkRoot}`).toBeDefined();
      const files = await readdir(join(scope, nativePackage!));
      const binary = files.find((name) => name === "claude" || name === "claude.exe");
      expect(binary, `no CLI binary in ${nativePackage}`).toBeDefined();
      const bytes = Buffer.from(await Bun.file(join(scope, nativePackage!, binary!)).arrayBuffer());
      // Both halves: the summary itself, and the scan marker that only that
      // reconciliation uses, so a match elsewhere cannot pass this.
      expect(bytes.includes(CLAUDE_RESUME_ORPHAN_SUMMARY)).toBe(true);
      expect(bytes.includes("__orphan_summary")).toBe(true);
    },
    30_000,
  );
});
