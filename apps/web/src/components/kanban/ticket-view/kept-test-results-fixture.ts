import type { ListKeptTestResults } from "@orkestrator/protocol/kept-test-results";

/** The page before {@link keptTestResults}, whose `nextBefore` is `earlier`. */
export function earlierKeptTestResults(): ListKeptTestResults {
  const [work] = keptTestResults().results;
  return {
    retentionDays: 90,
    results: [
      {
        ...work!,
        id: "pipeline-earlier",
        environmentName: "round-lines",
        endedAt: "2026-12-10T12:00:00.000Z",
        headline: "31 tests passed, 0 failed, 0 skipped.",
        runs: work!.runs.slice(1),
      },
    ],
  };
}

/** The kept results of a made-up build whose environment is gone. */
export function keptTestResults(): ListKeptTestResults {
  return {
    retentionDays: 90,
    results: [
      {
        version: 1,
        kind: "build",
        id: "pipeline-gone",
        projectId: "project-1",
        environmentId: "env-gone",
        environmentName: "round-totals",
        ticketId: "task-1",
        endedAt: "2026-12-24T12:00:00.000Z",
        updatedAt: "2026-12-24T12:00:00.000Z",
        headline: "46 tests passed, 0 failed, 1 skipped.",
        facts: ["1 suite and 1 check passed.", "90 seconds."],
        runs: [
          {
            id: "run-1",
            startedAt: "2026-12-24T11:00:00.000Z",
            status: "completed",
            commands: [
              {
                id: "test-01",
                command: "cargo test --workspace",
                status: "failed",
                exitCode: 101,
                durationMs: 61_000,
                tests: "44 tests passed, 2 failed, 1 skipped",
                output: { stdout: "", stderr: "", missing: "limit" },
              },
            ],
          },
          {
            id: "run-2",
            startedAt: "2026-12-24T11:40:00.000Z",
            status: "completed",
            commands: [
              {
                id: "test-01",
                command: "cargo clippy",
                status: "passed",
                exitCode: 0,
                durationMs: 12_000,
                check: true,
                tests: "Number of tests unknown",
                output: { stdout: "", stderr: "" },
              },
              {
                id: "test-02",
                command: "cargo test --workspace",
                status: "passed",
                exitCode: 0,
                durationMs: 78_000,
                tests: "46 tests passed, 0 failed, 1 skipped",
                output: {
                  stdout:
                    "test totals::rounds_each_line ... ok\n\ntest result: ok. 46 passed; 0 failed; 1 ignored\nAPI_KEY=[redacted]",
                  stderr: "",
                  cut: true,
                },
              },
            ],
          },
        ],
      },
    ],
  };
}
