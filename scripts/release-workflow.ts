/**
 * Starts a GitHub workflow that a release depends on and waits for its result.
 * `release-desktop.ts` uses it for the npm publish and the Arch package check.
 */

/** How often the run is read, in milliseconds. */
const POLL_MS = 15_000;
/** How long GitHub gets to list a run after it was dispatched. */
const START_TIMEOUT_MS = 3 * 60_000;
/**
 * How long to wait for the run, which can include a reviewer's approval.
 * Giving up leaves the run alone, and the next call attaches to it instead of
 * starting another.
 */
const RUN_TIMEOUT_MS = 2 * 60 * 60_000;

type WorkflowRun = { id: number; status: string; conclusion: string | null; url: string };

export type ReleaseWorkflowRuntime = {
  capture(command: string[]): string;
  run(command: string[]): void;
  sleep(ms: number): void;
};

export type ReleaseWorkflow = {
  repository: string;
  /** The file in `.github/workflows/`. */
  file: string;
  /** The `run-name` of the run wanted; a run with this name does the same work. */
  runName: string;
  /** What to call it in messages, for example "npm publish workflow". */
  label: string;
  /**
   * Finishes "The <label> ..." when an earlier run already succeeded, which then
   * counts. Leave it out when an earlier success says nothing about today: only
   * a run still in flight is then joined, and otherwise a new one starts.
   */
  alreadyDone?: string;
  inputs: Record<string, string>;
  /** Refuses a dispatch that could not work. */
  beforeDispatch?: () => void;
  /** Called once if the run waits for a person's approval. */
  onWaiting?: (url: string) => void;
  /** Picks what to repeat in the error out of a failed run's log. */
  failureDetails?: (log: string) => string[];
};

/** Runs of the workflow with this name, newest first, dispatched on `main`. */
function workflowRuns(workflow: ReleaseWorkflow, runtime: ReleaseWorkflowRuntime): WorkflowRun[] {
  const output = runtime.capture([
    "gh",
    "run",
    "list",
    "--repo",
    workflow.repository,
    "--workflow",
    workflow.file,
    "--event",
    "workflow_dispatch",
    "--branch",
    "main",
    "--limit",
    "50",
    "--json",
    "databaseId,displayTitle,status,conclusion,url",
  ]);
  const rows = JSON.parse(output || "[]") as Array<{
    databaseId: number;
    displayTitle: string;
    status: string;
    conclusion: string | null;
    url: string;
  }>;
  return rows
    .filter((row) => row.displayTitle === workflow.runName)
    .map((row) => ({
      id: row.databaseId,
      status: row.status,
      conclusion: row.conclusion || null,
      url: row.url,
    }));
}

/** What the failed run's log says went wrong; empty when it says nothing usable. */
function failureDetails(
  workflow: ReleaseWorkflow,
  run: WorkflowRun,
  runtime: ReleaseWorkflowRuntime,
): string {
  if (!workflow.failureDetails) return "";
  try {
    const log = runtime.capture([
      "gh",
      "run",
      "view",
      String(run.id),
      "--repo",
      workflow.repository,
      "--log-failed",
    ]);
    return workflow
      .failureDetails(log)
      .map((line) => `\n  ${line}`)
      .join("");
  } catch {
    // The run's address is in the message either way.
    return "";
  }
}

/**
 * Runs the workflow and returns once it has succeeded; throws otherwise. A run
 * already in flight is joined rather than duplicated, and one that already
 * succeeded counts if the workflow has `alreadyDone`, so running `publish` again
 * after a dropped session never publishes twice. A failed or cancelled run is
 * dispatched again.
 */
export function runReleaseWorkflow(
  workflow: ReleaseWorkflow,
  runtime: ReleaseWorkflowRuntime,
): void {
  const { label } = workflow;
  const before = workflowRuns(workflow, runtime);
  let current = before.find((run) => run.status !== "completed");
  if (current) {
    console.log(`\nThe ${label} is already running: ${current.url}`);
  } else if (workflow.alreadyDone && before.some((run) => run.conclusion === "success")) {
    console.log(`\nThe ${label} ${workflow.alreadyDone}.`);
    return;
  } else {
    workflow.beforeDispatch?.();
    runtime.run([
      "gh",
      "workflow",
      "run",
      workflow.file,
      "--repo",
      workflow.repository,
      "--ref",
      "main",
      ...Object.entries(workflow.inputs).flatMap(([name, value]) => ["-f", `${name}=${value}`]),
    ]);
    const known = new Set(before.map((run) => run.id));
    for (let waited = 0; !current; waited += 5_000) {
      if (waited >= START_TIMEOUT_MS) {
        throw new Error(
          `GitHub did not list a "${workflow.runName}" run after dispatching it. ` +
            `Check the ${workflow.file} runs on GitHub, then run publish again.`,
        );
      }
      runtime.sleep(5_000);
      current = workflowRuns(workflow, runtime).find((run) => !known.has(run.id));
    }
  }

  const { id } = current;
  let latest = current;
  let lastStatus = "";
  let alerted = false;
  for (let waited = 0; ; waited += POLL_MS) {
    latest = workflowRuns(workflow, runtime).find((run) => run.id === id) ?? latest;
    if (latest.status !== lastStatus) {
      lastStatus = latest.status;
      console.log(`${label}: ${latest.status} (${latest.url})`);
    }
    if (latest.status === "waiting" && !alerted) {
      alerted = true;
      workflow.onWaiting?.(latest.url);
    }
    if (latest.status === "completed") {
      if (latest.conclusion === "success") return;
      throw new Error(
        `the ${label} ended ${latest.conclusion ?? "without a result"}: ${latest.url}. ` +
          "Nothing was made public; fix the cause and run publish again, which starts a new run." +
          failureDetails(workflow, latest, runtime),
      );
    }
    if (waited >= RUN_TIMEOUT_MS) {
      throw new Error(
        `the ${label} is still ${latest.status} after ${RUN_TIMEOUT_MS / 60_000} minutes: ${latest.url}. ` +
          "It was left running; run publish again to wait for it.",
      );
    }
    runtime.sleep(POLL_MS);
  }
}
