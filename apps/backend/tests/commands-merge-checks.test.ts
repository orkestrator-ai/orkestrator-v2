import { expect, spyOn, test } from "bun:test";
import * as shell from "../src/core/shell";
import * as containerExec from "../src/core/commands/container-exec";
import { ChecksUnsettledError } from "../src/core/git";
import { createCommandFixtures } from "./command-fixtures";

// What GitHub's checks say at the moment an Auto-merge sends its merge. The
// answers are scripted; nothing reaches GitHub.

const { createCommandRegistry, createContext, createEnvironment } = await createCommandFixtures();
const environmentId = "01234567-89ab-4000-8000-000000000000";
const prUrl = "https://github.com/acme/repo/pull/42";
const sha = "a".repeat(40);
const ago = (ms: number) => new Date(Date.now() - ms).toISOString().replace(/\.\d+Z$/, "Z");
/** One job as `gh pr view --json statusCheckRollup` prints it. */
const job = (name: string, conclusion: string, completedAt = "0001-01-01T00:00:00Z") => ({
  __typename: "CheckRun",
  name,
  status: conclusion ? "COMPLETED" : "IN_PROGRESS",
  conclusion,
  startedAt: ago(20 * 60_000),
  completedAt,
});

type Merge = {
  mode?: "local" | "container";
  automatic?: boolean;
  requireChecks?: boolean;
  headRefOid?: string;
};

/** Runs `merge_environment_pr` against those checks; `merged` says whether GitHub was asked to. */
async function merge(checks: unknown, options: Merge = {}) {
  const { mode = "local", automatic = true, requireChecks = true, headRefOid = sha } = options;
  const { context } = createContext(
    createEnvironment({
      id: environmentId,
      prUrl,
      worktreePath: "/unused",
      environmentType: mode === "local" ? "local" : "containerized",
      containerId: mode === "container" ? "container-test" : null,
      autoMerge: true,
      autoMergeEnabledAt: "automatic-generation",
    }),
    { globalConfig: { autoMergeRequireChecks: requireChecks } },
  );
  const calls: string[] = [];
  const respond = (command: string) => {
    calls.push(command);
    if (command.includes("isDraft")) return "false";
    if (command.includes("statusCheckRollup"))
      return JSON.stringify({ headRefOid, statusCheckRollup: checks });
    if (command.includes("/reviews")) return "";
    if (command.includes("/merge")) return '{"merged":true}';
    if (command.includes("state")) return "MERGED";
    return "";
  };
  const spies = [
    spyOn(shell, "runCommand").mockImplementation(async (_command, args = []) => ({
      stdout: respond(args.join(" ")),
      stderr: "",
    })),
    spyOn(containerExec, "dockerExec").mockImplementation(async (_id, command) => respond(command)),
    spyOn(context.runtime.prMonitor, "followMergeIntoProjectCheckout").mockImplementation(
      () => undefined,
    ),
  ];
  try {
    const run = createCommandRegistry().get("merge_environment_pr")!;
    const failure = await (async () => {
      await run(
        {
          environmentId,
          method: "squash",
          deleteBranch: false,
          expectedHeadSha: sha,
          ...(automatic ? { autoMergeEnabledAt: "automatic-generation" } : {}),
        },
        context,
      );
      return null;
    })().catch((error: unknown) => error);
    return {
      failure,
      merged: calls.some((call) => call.includes("/merge") || call.includes("'pr' 'merge'")),
      readChecks: calls.some((call) => call.includes("statusCheckRollup")),
    };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

for (const mode of ["local", "container"] as const)
  test(`an automatic merge waits out the gap after a finished check (${mode})`, async () => {
    const gap = await merge([job("build", "SUCCESS", ago(1_000))], { mode });
    expect(gap.merged).toBe(false);
    // The job that depended on it is listed now.
    const listed = [job("build", "SUCCESS", ago(60_000)), job("test", "")];
    expect((await merge(listed, { mode })).merged).toBe(false);
    const passed = [job("build", "SUCCESS", ago(10 * 60_000)), job("test", "SUCCESS", ago(60_000))];
    expect(await merge(passed, { mode })).toMatchObject({ failure: null, merged: true });
  });

test("a commit status counts from when it was set", async () => {
  const status = (at: string) => ({
    __typename: "StatusContext",
    context: "ci/external",
    state: "SUCCESS",
    startedAt: at,
  });
  expect((await merge([status(ago(1_000))])).failure).toBeInstanceOf(ChecksUnsettledError);
  expect(await merge([status(ago(60_000))])).toMatchObject({ failure: null, merged: true });
});

test("it is not held without checks, where they do not decide, or for a person's own merge", async () => {
  const justPassed = [job("build", "SUCCESS", ago(1_000))];
  expect((await merge([])).merged).toBe(true);
  expect((await merge(null)).merged).toBe(true);
  expect(await merge(justPassed, { requireChecks: false })).toEqual({
    failure: null,
    merged: true,
    readChecks: false,
  });
  expect(await merge(justPassed, { automatic: false })).toEqual({
    failure: null,
    merged: true,
    readChecks: false,
  });
});

test("checks of another commit, or an answer nobody can read, do not let it merge", async () => {
  const passed = [job("build", "SUCCESS", ago(60_000))];
  expect((await merge(passed, { headRefOid: "b".repeat(40) })).merged).toBe(false);
  expect((await merge(passed, { headRefOid: "" })).merged).toBe(false);
});
