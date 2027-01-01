import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  ReviewValidationOutput,
  ReviewValidationRun,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import { installFakeReadCoordinator } from "@/lib/testing/read-coordinator";
import {
  changedTestsSummary,
  ReviewValidationStatus,
  VALIDATION_OUTPUT_POLL_INTERVAL_MS,
  VALIDATION_OUTPUT_RESYNC_FAILED,
} from "./ReviewValidationStatus";
import { clockText } from "./queue-wait-text";

afterEach(() => {
  cleanup();
  resetReadCoordinatorForTests();
});

function runningValidation(): ReviewValidationRun {
  return {
    id: "validation-1",
    status: "running",
    startedAt: "2026-09-08T20:00:00.000Z",
    discoveryDurationMs: 128_000,
    plan: {
      headRef: "a".repeat(40),
      commands: [
        {
          id: "check",
          command: "bun run check",
          cwd: ".",
          dependsOn: [],
          resources: ["next"],
          weight: 2,
          timeoutMs: 1_200_000,
        },
        {
          id: "build",
          command: "bun run build",
          cwd: ".",
          dependsOn: [],
          resources: ["next"],
          weight: 2,
          timeoutMs: 1_200_000,
        },
      ],
      limitations: ["No CI workflows are present."],
    },
    results: [
      {
        id: "check",
        command: "bun run check",
        status: "running",
        exitCode: null,
        stdoutPath: ".orkestrator/check.stdout",
        stderrPath: ".orkestrator/check.stderr",
        stdoutBytes: 0,
        stderrBytes: 0,
        startedAt: "2026-09-08T20:00:05.000Z",
        durationMs: 0,
        limitation: null,
      },
      {
        id: "build",
        command: "bun run build",
        status: "skipped",
        exitCode: null,
        stdoutPath: null,
        stderrPath: null,
        stdoutBytes: 0,
        stderrBytes: 0,
        durationMs: 0,
        limitation: "Build runner was unavailable.",
      },
    ],
  };
}

describe("ReviewValidationStatus", () => {
  test("renders the stop control and disables it while stopping", () => {
    const run = runningValidation();
    const onStop = mock(() => undefined);
    const view = render(<ReviewValidationStatus environmentId="env-1" run={run} onStop={onStop} />);

    fireEvent.click(screen.getByRole("button", { name: "Stop tests and continue" }));
    expect(onStop).toHaveBeenCalledTimes(1);

    view.rerender(
      <ReviewValidationStatus environmentId="env-1" run={run} onStop={onStop} stopping />,
    );
    expect(screen.getByText("Stopping")).toBeTruthy();
    const stopping = screen.getByRole("button", { name: "Stopping tests…" });
    expect((stopping as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(stopping);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  // An unrelated failing suite used to bury whether the change's own tests passed.
  test("shows the changed tests' result on its own and tags their rows", () => {
    const run = runningValidation();
    run.plan.commands[0]!.scope = "changed";
    run.plan.commands[1]!.scope = "general";
    run.results[0]!.status = "passed";
    run.results[0]!.exitCode = 0;
    run.results[1]!.status = "failed";
    run.results[1]!.exitCode = 1;
    const view = render(
      <ReviewValidationStatus environmentId="env-1" run={run} stopCommand={null} />,
    );
    expect(
      view.container.querySelector('[data-slot="validation-changed-summary"]')!.textContent,
    ).toBe("Changed tests: passed");
    const tags = view.container.querySelectorAll('[data-slot="validation-changed-tests"]');
    expect(tags).toHaveLength(1);
    expect(tags[0]!.closest("tr")!.textContent).toContain("bun run check");
  });

  test("summarizes several changed-test commands by status, and none without a scope", () => {
    const run = runningValidation();
    expect(changedTestsSummary(run)).toBeNull();
    run.plan.commands.forEach((command) => (command.scope = "changed"));
    run.results[1]!.status = "queued";
    expect(changedTestsSummary(run)).toBe("Changed tests: 1 running, 1 waiting for capacity");
  });

  test("says how many tests the changed commands ran once they report a count", () => {
    const run = runningValidation();
    run.plan.commands.forEach((command) => (command.scope = "changed"));
    run.results.forEach((result) => (result.status = "passed"));
    run.results[0]!.testsRun = 16;
    run.results[1]!.testsRun = 1;
    expect(changedTestsSummary(run)).toBe("Changed tests: 2 passed (17 tests ran)");
    run.results[0]!.testsRun = 0;
    run.results[1]!.testsRun = undefined;
    run.results[0]!.status = "failed";
    expect(changedTestsSummary(run)).toBe(
      "Changed tests: 1 failed, 1 passed (0 tests ran, count reported by 1 of 2 commands)",
    );
  });

  test("does not render the stop control for a settled run", () => {
    const run = runningValidation();
    run.status = "cancelled";
    run.completedAt = "2026-09-08T20:00:10.000Z";
    render(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        onStop={mock(() => undefined)}
        stopping
      />,
    );

    expect(screen.queryByRole("button", { name: "Stopping tests…" }) === null).toBe(true);
  });

  test("stops one running command without opening its output or stopping the run", async () => {
    const run = runningValidation();
    const loadOutput = mock(async () => {
      throw new Error("output must not load");
    });
    let finish!: () => void;
    const stopCommand = mock(
      () =>
        new Promise<ReviewValidationRun>((resolve) => {
          finish = () => resolve(run);
        }),
    );
    const onStop = mock(() => undefined);
    const view = render(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        loadOutput={loadOutput}
        stopCommand={stopCommand}
        onStop={onStop}
      />,
    );

    // Only unsettled commands can be stopped individually.
    expect(screen.queryByRole("button", { name: "Stop bun run build" }) === null).toBe(true);
    const stop = screen.getByRole("button", { name: "Stop bun run check" });
    fireEvent.keyDown(stop, { key: "Enter" });
    fireEvent.click(stop);

    expect(stopCommand).toHaveBeenCalledTimes(1);
    expect(stopCommand).toHaveBeenCalledWith("env-1", run, "check");
    expect(onStop).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog") === null).toBe(true);
    expect(loadOutput).not.toHaveBeenCalled();
    const status = () =>
      view.container.querySelector('[data-slot="validation-status"]')?.textContent;
    expect(status()).toBe("stopping");
    expect(
      (screen.getByRole("button", { name: "Stop bun run check" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await act(async () => finish());
    // The request is accepted, but the snapshot still shows it running.
    expect(status()).toBe("stopping");

    const settled = runningValidation();
    Object.assign(settled.results[0]!, {
      status: "incomplete",
      exitCode: 143,
      limitation: "Stopped by the user before it completed; validation is incomplete",
    });
    view.rerender(
      <ReviewValidationStatus
        environmentId="env-1"
        run={settled}
        loadOutput={loadOutput}
        stopCommand={stopCommand}
      />,
    );
    expect(status()).toBe("incomplete");
    expect(screen.getByText(/Stopped by the user before it completed/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop bun run check" }) === null).toBe(true);
  });

  test("restores a command's stop control when the stop request fails", async () => {
    const run = runningValidation();
    const stopCommand = mock(async () => {
      throw new Error("worker unavailable");
    });
    const view = render(
      <ReviewValidationStatus environmentId="env-1" run={run} stopCommand={stopCommand} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Stop bun run check" }));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Stop bun run check" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    expect(view.container.querySelector('[data-slot="validation-status"]')?.textContent).toBe(
      "running",
    );
  });

  test("hides per-command stop controls for settled runs, whole-run stops, or when disabled", () => {
    const run = runningValidation();
    const view = render(
      <ReviewValidationStatus environmentId="env-1" run={run} stopCommand={null} />,
    );
    expect(screen.queryByRole("button", { name: "Stop bun run check" }) === null).toBe(true);

    view.rerender(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        onStop={mock(() => undefined)}
        stopping
      />,
    );
    expect(screen.queryByRole("button", { name: "Stop bun run check" }) === null).toBe(true);

    const cancelled = runningValidation();
    cancelled.status = "cancelled";
    view.rerender(<ReviewValidationStatus environmentId="env-1" run={cancelled} />);
    expect(screen.queryByRole("button", { name: "Stop bun run check" }) === null).toBe(true);
  });

  test("shows starting until Run is acknowledged, even if the next group is queued", async () => {
    const run = runningValidation();
    Object.assign(run.results[0]!, {
      status: "queued",
      queueReason: "Waiting for worker slots",
    });
    const loadOutput = mock(async () => {
      throw new Error("output must not load");
    });
    let finish!: () => void;
    const runNowCommand = mock(
      () =>
        new Promise<ReviewValidationRun>((resolve) => {
          finish = () => resolve(run);
        }),
    );
    const view = render(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        loadOutput={loadOutput}
        stopCommand={null}
        runNowCommand={runNowCommand}
      />,
    );

    // Only a command waiting for capacity offers it.
    expect(screen.queryByRole("button", { name: "Run bun run build now" }) === null).toBe(true);
    const runNow = screen.getByRole("button", { name: "Run bun run check now" });
    fireEvent.keyDown(runNow, { key: "Enter" });
    fireEvent.click(runNow);

    expect(runNowCommand).toHaveBeenCalledTimes(1);
    expect(runNowCommand).toHaveBeenCalledWith("env-1", run, "check");
    expect(screen.queryByRole("dialog") === null).toBe(true);
    expect(loadOutput).not.toHaveBeenCalled();
    const status = () =>
      view.container.querySelector('[data-slot="validation-status"]')?.textContent;
    expect(status()).toBe("starting");
    expect(
      (screen.getByRole("button", { name: "Run bun run check now" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await act(async () => finish());
    expect(status()).toBe("waiting for capacity");
    expect(
      (screen.getByRole("button", { name: "Run bun run check now" }) as HTMLButtonElement).disabled,
    ).toBe(false);

    const started = runningValidation();
    view.rerender(
      <ReviewValidationStatus
        environmentId="env-1"
        run={started}
        loadOutput={loadOutput}
        stopCommand={null}
        runNowCommand={runNowCommand}
      />,
    );
    expect(status()).toBe("running");
    expect(screen.queryByRole("button", { name: "Run bun run check now" }) === null).toBe(true);
  });

  test("restores the run control when the request fails, and hides it when disabled", async () => {
    const run = runningValidation();
    run.results[0]!.status = "queued";
    const runNowCommand = mock(async () => {
      throw new Error("worker unavailable");
    });
    const view = render(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        stopCommand={null}
        runNowCommand={runNowCommand}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Run bun run check now" }));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Run bun run check now" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(view.container.querySelector('[data-slot="validation-status"]')?.textContent).toBe(
      "waiting for capacity",
    );

    view.rerender(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        stopCommand={null}
        runNowCommand={null}
      />,
    );
    expect(screen.queryByRole("button", { name: "Run bun run check now" }) === null).toBe(true);

    view.rerender(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        stopCommand={null}
        runNowCommand={runNowCommand}
        onStop={mock(() => undefined)}
        stopping
      />,
    );
    expect(screen.queryByRole("button", { name: "Run bun run check now" }) === null).toBe(true);
  });

  test("says in plain words what a command waits for, who holds it and when it starts", () => {
    const run = runningValidation();
    const since = Date.now() - 60 * 60_000;
    Object.assign(run.results[0]!, {
      status: "queued",
      queueReason: "Waiting for worker slots; 16/16 slots reserved.",
      queueWait: {
        kind: "slots",
        usedWorkers: 16,
        totalWorkers: 16,
        neededWorkers: 1,
        usedMemoryMiB: 4_096,
        totalMemoryMiB: 32_768,
        neededMemoryMiB: 512,
        holders: [{ name: "long-suites", workers: 16, commands: 2, since }],
        startsWhenRoom: true,
      },
    });
    const view = render(<ReviewValidationStatus environmentId="env-1" run={run} />);
    const reason = () =>
      view.container.querySelector("[data-slot='validation-queue-reason']")?.textContent;
    expect(reason()).toContain("16 of 16 test slots are taken and it needs one.");
    expect(reason()).toContain(
      `Held by long-suites (16 slots, since ${clockText(since, Date.now())}).`,
    );
    expect(reason()).toContain("starts by itself as soon as");
    expect(reason()).not.toContain("16/16");
    // Once it runs the wait is over.
    const started = structuredClone(run);
    Object.assign(started.results[0]!, { status: "running", queueReason: undefined });
    view.rerender(<ReviewValidationStatus environmentId="env-1" run={started} />);
    expect(reason()).toBeUndefined();
  });

  test("rehydrates a queued result and later incomplete evidence after an inactive view", () => {
    const run = runningValidation();
    Object.assign(run.results[0]!, {
      status: "queued",
      durationMs: 300,
      queuedMs: 12000,
      queueReason: "Waiting for worker slots; 6/8 slots reserved; needs 4 slots.",
      executionUpdatedAt: run.startedAt,
    });
    const view = render(<ReviewValidationStatus environmentId="env-1" run={run} />);
    expect(screen.getAllByText("Queued")).toHaveLength(2);
    const queuedRow = screen
      .getByRole("button", {
        name: "View terminal output for bun run check",
      })
      .closest("tr")!;
    expect(queuedRow.textContent).toContain("waiting for capacity");
    expect(queuedRow.textContent).toContain("6/8 slots reserved");
    expect(queuedRow.querySelector("[data-slot='validation-elapsed']")?.textContent).toBe("0.3s");
    expect(queuedRow.querySelector("[data-slot='validation-queued']")?.textContent).toBe("12.0s");
    expect(queuedRow.textContent).not.toContain("queued");
    view.unmount();
    // The authoritative worker advances while no view is subscribed.
    run.status = "completed";
    run.completedAt = "2026-09-08T20:00:20.000Z";
    Object.assign(run.results[0]!, {
      status: "incomplete",
      limitation: "Host capacity wait expired; validation is incomplete",
    });
    render(<ReviewValidationStatus environmentId="env-1" run={run} />);
    const incompleteRow = screen
      .getByRole("button", {
        name: "View terminal output for bun run check",
      })
      .closest("tr")!;
    expect(incompleteRow.textContent).toContain("incomplete");
    expect(incompleteRow.textContent).not.toContain("6/8 slots reserved");
    expect(incompleteRow.querySelector("[data-slot='validation-elapsed']")?.textContent).toBe(
      "0.3s",
    );
    expect(incompleteRow.querySelector("[data-slot='validation-queued']")?.textContent).toBe(
      "12.0s",
    );
    expect(screen.getByText("Host capacity wait expired; validation is incomplete")).toBeTruthy();
    expect(screen.queryByText("failed") === null).toBe(true);
  });

  test("uses the live clock for the validation run and every running command", () => {
    const run = runningValidation();
    const view = render(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        now={Date.parse("2026-09-08T20:00:10.000Z")}
      />,
    );

    expect(screen.getByText(/Validation: 10\.0s\./)).toBeTruthy();
    const runningRow = () =>
      screen.getByRole("button", { name: "View terminal output for bun run check" }).closest("tr")!;
    expect(runningRow().textContent).toContain("running");
    expect(runningRow().querySelector("[data-slot='validation-elapsed']")?.textContent).toBe(
      "5.0s",
    );

    view.rerender(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        now={Date.parse("2026-09-08T20:00:13.000Z")}
      />,
    );
    expect(screen.getByText(/Validation: 13\.0s\./)).toBeTruthy();
    expect(runningRow().textContent).toContain("running");
    expect(runningRow().querySelector("[data-slot='validation-elapsed']")?.textContent).toBe(
      "8.0s",
    );
  });

  test("keeps run and queue times in shared columns when some rows omit them", () => {
    const run = runningValidation();
    Object.assign(run.results[0]!, {
      status: "passed",
      exitCode: 0,
      durationMs: 46_200,
      queuedMs: 1_200,
    });
    Object.assign(run.results[1]!, {
      status: "passed",
      exitCode: 0,
      durationMs: 2_300,
      limitation: null,
    });
    render(<ReviewValidationStatus environmentId="env-1" run={run} />);

    expect(screen.getByRole("table", { name: "Validation commands" })).toBeTruthy();
    expect(screen.getAllByRole("columnheader").map((header) => header.textContent)).toEqual([
      "Command",
      "Status",
      "Duration",
      "Queued",
      "Output",
    ]);
    const check = screen
      .getByRole("button", { name: "View terminal output for bun run check" })
      .closest("tr")!;
    const build = screen
      .getByRole("button", { name: "View terminal output for bun run build" })
      .closest("tr")!;
    expect(check.querySelector("[data-slot='validation-elapsed']")?.textContent).toBe("46.2s");
    expect(check.querySelector("[data-slot='validation-queued']")?.textContent).toBe("1.2s");
    expect(build.querySelector("[data-slot='validation-elapsed']")?.textContent).toBe("2.3s");
    expect(build.querySelector("[data-slot='validation-queued']")?.textContent).toBe("");
    expect(build.textContent?.includes("queued")).toBe(false);
  });

  test("shows long times in minutes and seconds or in hours and minutes", () => {
    const run = runningValidation();
    Object.assign(run, {
      status: "completed",
      startedAt: "2026-09-08T20:00:00.000Z",
      completedAt: "2026-09-08T21:06:11.100Z",
      discoveryDurationMs: 61_000,
      sealingDurationMs: 59_970,
    });
    Object.assign(run.results[0]!, {
      status: "passed",
      exitCode: 0,
      durationMs: 3_969_300,
      queuedMs: 781_500,
    });
    Object.assign(run.results[1]!, {
      status: "passed",
      exitCode: 0,
      durationMs: 781_500,
      limitation: null,
    });
    const { container } = render(<ReviewValidationStatus environmentId="env-1" run={run} />);

    expect(container.textContent).toContain(
      "Discovery and snapshot: 1m 1s. Validation: 1h 6m. Packaging: 1m 0s.",
    );
    const times = (slot: string) =>
      [...container.querySelectorAll(`[data-slot='${slot}']`)].map((cell) => cell.textContent);
    expect(times("validation-elapsed")).toEqual(["1h 6m", "13m 2s"]);
    expect(times("validation-queued")).toEqual(["13m 2s", ""]);
  });

  test("keeps per-command limitations attributed and plan limitations in Notes", () => {
    const run = runningValidation();
    run.results[0]!.limitation = "A prerequisite did not pass.";
    run.results[1]!.limitation = "A prerequisite did not pass.";
    render(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        now={Date.parse("2026-09-08T20:00:10.000Z")}
      />,
    );

    const checkRow = screen.getByText("bun run check").closest("tr")!;
    const buildRow = screen.getByText("bun run build").closest("tr")!;
    expect(checkRow.textContent).toContain("A prerequisite did not pass.");
    expect(buildRow.textContent).toContain("A prerequisite did not pass.");
    for (const [row, command] of [
      [checkRow, "bun run check"],
      [buildRow, "bun run build"],
    ] as const) {
      const limitation = row.querySelector("[data-slot='validation-limitation']");
      expect(limitation?.className.split(/\s+/)).toEqual(
        expect.arrayContaining(["mt-1", "break-words"]),
      );
      // In the command cell, beside the command (the chevron has its own column).
      expect(limitation !== null && row.cells[0]!.contains(limitation)).toBe(true);
      expect(limitation?.parentElement?.querySelector("code")?.textContent).toBe(command);
    }
    expect(screen.getAllByText("A prerequisite did not pass.")).toHaveLength(2);
    const notes = screen.getByText("Notes").closest("details")!;
    expect(notes.hasAttribute("open")).toBe(false);
    expect(notes.querySelector(".text-amber-500") === null).toBe(true);
    fireEvent.click(screen.getByText("Notes"));
    expect(screen.getByText("No CI workflows are present.")).toBeTruthy();
  });

  test("a row click shows the command's tests instead of its output", async () => {
    const run = runningValidation();
    run.status = "completed";
    run.results[0] = {
      ...run.results[0]!,
      status: "failed",
      exitCode: 1,
      durationMs: 4_000,
      testSummary: { passed: 1, failed: 1, skipped: 0, source: "output" },
    };
    const report: ReviewValidationTestReport = {
      resultId: "check",
      status: "failed",
      summary: { passed: 1, failed: 1, skipped: 0, source: "output" },
      tests: [
        {
          file: "src/a.test.ts",
          groups: ["Saved"],
          name: "renames",
          status: "failed",
          runner: "bun",
          message: "Expected: Active",
        },
        { file: "src/b.test.ts", groups: [], name: "works", status: "passed", runner: "bun" },
      ],
      omitted: 0,
    };
    const loadTests = mock(async () => report);
    render(<ReviewValidationStatus environmentId="env-1" run={run} loadTests={loadTests} />);

    const row = screen.getByText("bun run check").closest("tr")!;
    expect(row.querySelector("[data-slot='validation-test-counts']")?.textContent).toBe(
      "1 failed · 1 passed · 0 skipped",
    );
    const toggle = screen.getByRole("button", { name: "Show tests for bun run check" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(screen.getByText("bun run check"));

    expect(screen.queryByRole("dialog", { name: "Terminal output" }) === null).toBe(true);
    expect(
      screen
        .getByRole("button", { name: "Hide tests for bun run check" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    await waitFor(() => expect(screen.getByText("renames")).toBeTruthy());
    expect(loadTests).toHaveBeenCalledWith("env-1", "validation-1", "check");
    // A failing command opens on its failures, with the failing groups open.
    expect(screen.getByRole("button", { name: "Failed 1" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.queryByText("src/b.test.ts") === null).toBe(true);
    expect(screen.getByText("Expected: Active")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "All 2" }));
    expect(screen.getByText("src/b.test.ts")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "View in output" }));
    expect(screen.getByRole("dialog", { name: "Terminal output" })).toBeTruthy();
  });

  test("a sealed package refreshes an expanded row and a snippetless failure opens output", async () => {
    const run = runningValidation();
    run.status = "completed";
    run.results[0] = { ...run.results[0]!, status: "failed", exitCode: 1 };
    const report: ReviewValidationTestReport = {
      resultId: "check",
      status: "failed",
      omitted: 0,
      tests: [
        { file: "a.test.ts", groups: ["Suite"], name: "breaks", status: "failed", runner: "bun" },
      ],
    };
    const loadTests = mock(async () => report)
      .mockResolvedValueOnce(report)
      .mockResolvedValueOnce({
        ...report,
        verdicts: [
          {
            file: "a.test.ts",
            name: "Suite > breaks",
            outcome: "failed",
            verdict: "related",
            reasons: [],
          },
        ],
      });
    const view = render(
      <ReviewValidationStatus environmentId="env-1" run={run} loadTests={loadTests} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Show tests for bun run check" }));
    expect(await screen.findByText("breaks")).toBeTruthy();
    view.rerender(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        loadTests={loadTests}
        reviewPackage={{ id: run.id, sha256: "a".repeat(64) }}
      />,
    );
    expect(await screen.findByText("related")).toBeTruthy();
    const toggle = screen.getByRole("button", { name: "Hide tests for bun run check" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(loadTests).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "View in output" }));
    expect(screen.getByRole("dialog", { name: "Terminal output" })).toBeTruthy();
  });

  test.each(["pending", "queued", "running"] as const)(
    "an expanded %s row says when its tests appear",
    (status) => {
      const run = runningValidation();
      run.results[0]!.status = status;
      const loadTests = mock(async () => {
        throw new Error("not read while running");
      });
      render(<ReviewValidationStatus environmentId="env-1" run={run} loadTests={loadTests} />);

      fireEvent.click(screen.getByRole("button", { name: "Show tests for bun run check" }));

      expect(screen.getByText("Tests are listed when this command finishes.")).toBeTruthy();
      expect(loadTests).not.toHaveBeenCalled();
    },
  );

  test("uses a dedicated output button outside the stop control", () => {
    const run = runningValidation();
    render(<ReviewValidationStatus environmentId="env-1" run={run} />);

    const checkOutput = screen.getByRole("button", {
      name: "View terminal output for bun run check",
    });
    const buildOutput = screen.getByRole("button", {
      name: "View terminal output for bun run build",
    });
    expect(checkOutput.tagName).toBe("BUTTON");
    expect(checkOutput.closest("tr")?.hasAttribute("role")).toBe(false);

    fireEvent.click(checkOutput);
    expect(screen.getByRole("dialog", { name: "Terminal output" })).toBeTruthy();
    expect(
      screen.getByText("bun run check", { selector: "[data-slot='dialog-description']" }),
    ).toBeTruthy();

    fireEvent.click(buildOutput);
    expect(screen.getByText("This step was skipped, so it has no terminal output.")).toBeTruthy();
  });

  test("does not offer command stops before a planned run starts", () => {
    const run = runningValidation();
    run.status = "planned";
    render(<ReviewValidationStatus environmentId="env-1" run={run} />);
    expect(screen.queryByRole("button", { name: "Stop bun run check" }) === null).toBe(true);
  });

  test("does not carry an in-flight stop into a replacement run with the same command IDs", async () => {
    const oldRun = runningValidation();
    let rejectOld!: (reason: Error) => void;
    const stopCommand = mock((_: string, run: ReviewValidationRun) =>
      run.id === oldRun.id
        ? new Promise<ReviewValidationRun>((_, reject) => {
            rejectOld = reject;
          })
        : Promise.resolve(run),
    );
    const view = render(
      <ReviewValidationStatus environmentId="env-1" run={oldRun} stopCommand={stopCommand} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop bun run check" }));
    expect(screen.getByText("stopping")).toBeTruthy();

    const newRun = { ...runningValidation(), id: "validation-2" };
    view.rerender(
      <ReviewValidationStatus environmentId="env-1" run={newRun} stopCommand={stopCommand} />,
    );
    const stop = screen.getByRole("button", { name: "Stop bun run check" });
    expect((stop as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(stop);
    expect(stopCommand).toHaveBeenCalledWith("env-1", newRun, "check");
    await act(async () => rejectOld(new Error("old run stopped")));
    expect(screen.getByText("stopping")).toBeTruthy();
    expect((stop as HTMLButtonElement).disabled).toBe(true);
  });

  test("opens a modal and loads the selected command's captured output", async () => {
    const run = runningValidation();
    const loadOutput = mock(async () => ({
      resultId: "check",
      status: "passed" as const,
      stdout: {
        contentBase64: btoa("1 pass\n"),
        totalBytes: 7,
        startOffset: 0,
      },
      stderr: {
        contentBase64: btoa("warning\n"),
        totalBytes: 8,
        startOffset: 0,
      },
    }));
    run.results[0]!.status = "passed";
    run.results[0]!.exitCode = 0;

    render(<ReviewValidationStatus environmentId="env-1" run={run} loadOutput={loadOutput} />);
    fireEvent.click(screen.getByRole("button", { name: "View terminal output for bun run check" }));

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("Terminal output")).toBeTruthy();
    const header = screen.getByRole("dialog").querySelector("[data-slot='dialog-header']");
    expect(header?.className.split(/\s+/)).toEqual(
      expect.arrayContaining([
        "m-0",
        "sm:m-0",
        "px-14",
        "sm:px-14",
        "text-center",
        "sm:text-center",
      ]),
    );
    expect(screen.getByText("Terminal output").className).toContain("justify-center");
    await waitFor(() => expect(screen.getByText(/1 pass/)).toBeTruthy());
    expect(screen.getByText(/warning/)).toBeTruthy();
    expect(loadOutput).toHaveBeenCalledWith("env-1", "validation-1", "check");
  });

  test("waits for a slow running read to settle before scheduling the next poll", async () => {
    const run = runningValidation();
    let resolveFirst!: (output: ReviewValidationOutput) => void;
    const first = new Promise<ReviewValidationOutput>((resolve) => {
      resolveFirst = resolve;
    });
    const loadOutput = mock(() => first);
    const output: ReviewValidationOutput = {
      resultId: "check",
      status: "running",
      stdout: {
        contentBase64: btoa("still running\n"),
        totalBytes: 14,
        startOffset: 0,
      },
      stderr: null,
    };

    const { clock } = installFakeReadCoordinator();
    render(<ReviewValidationStatus environmentId="env-1" run={run} loadOutput={loadOutput} />);
    fireEvent.click(screen.getByRole("button", { name: "View terminal output for bun run check" }));
    await act(async () => Promise.resolve());

    expect(loadOutput).toHaveBeenCalledTimes(1);
    await act(async () => {
      await clock.advance(10_000);
    });
    expect(loadOutput).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst(output);
      await first;
      await Promise.resolve();
    });
    expect(screen.getByText(/still running/)).toBeTruthy();

    await act(async () => {
      await clock.advance(VALIDATION_OUTPUT_POLL_INTERVAL_MS);
    });
    expect(loadOutput).toHaveBeenCalledTimes(2);
  });

  test("ten stdout appends at the cap leave the stderr display decoded once", async () => {
    const cap = 512 * 1024;
    const run = runningValidation();
    run.results[0]!.status = "passed";
    const initial = (letter: string) => ({
      contentBase64: btoa(letter.repeat(cap)),
      anchor: "a".repeat(32),
      totalBytes: cap,
      startOffset: 0,
    });
    const delta = btoa("x".repeat(1024));
    let reads = 0;
    const loadOutput = async (): Promise<ReviewValidationOutput> => {
      const totalBytes = cap + reads++ * 1024;
      return {
        resultId: "check",
        status: "passed",
        stdout:
          reads === 1
            ? initial("a")
            : {
                mode: "append",
                contentBase64: delta,
                startOffset: totalBytes - 1024,
                totalBytes,
                anchor: "b".repeat(32),
              },
        stderr:
          reads === 1
            ? initial("e")
            : {
                mode: "append",
                contentBase64: "",
                startOffset: cap,
                totalBytes: cap,
                anchor: "a".repeat(32),
              },
      };
    };
    render(<ReviewValidationStatus environmentId="env-1" run={run} loadOutput={loadOutput} />);
    const decode = spyOn(TextDecoder.prototype, "decode");
    try {
      const click = async (button: HTMLElement) =>
        act(async () => {
          fireEvent.click(button);
        });
      await click(screen.getByRole("button", { name: "View terminal output for bun run check" }));
      const refresh = screen.getByRole("button", { name: "Refresh terminal output" });
      for (let i = 0; i < 10; i++) await click(refresh);
      const streams = decode.mock.calls
        .map(([bytes]) => bytes)
        .filter(
          (bytes): bytes is Uint8Array => bytes instanceof Uint8Array && bytes.length === cap,
        );
      expect(streams.filter((bytes) => bytes[0] === "e".charCodeAt(0))).toHaveLength(1);
      expect(streams.filter((bytes) => bytes[0] === "a".charCodeAt(0))).toHaveLength(11);
    } finally {
      decode.mockRestore();
    }
  });

  test("copy and display agree after split UTF-8 and ANSI appends, a gap and reopen", async () => {
    const run = runningValidation();
    const stream = (binary: string, startOffset = 0) => ({
      contentBase64: btoa(binary),
      startOffset,
      totalBytes: startOffset + binary.length,
      anchor: "a".repeat(32),
      mode: startOffset ? ("append" as const) : ("tail" as const),
    });
    const response = (
      stdout: ReturnType<typeof stream>,
      stderr: ReturnType<typeof stream> | null = null,
    ): ReviewValidationOutput => ({ resultId: "check", status: "running", stdout, stderr });
    const answers = [
      response(stream("\xf0\x9f"), stream("\x1b[3")),
      response(stream("\x98\x80", 2), stream("1mwarn\x1b[0m", 3)),
      response(stream("gap", 20)),
      response(stream("recovered")),
      response(stream("reopened")),
    ];
    const loadOutput = mock(async (_env: string, _run: string, _result: string, _known?: unknown) =>
      answers.shift()!,
    );
    render(<ReviewValidationStatus environmentId="env-1" run={run} loadOutput={loadOutput} />);
    const open = screen.getByRole("button", { name: "View terminal output for bun run check" });
    const click = async (button: HTMLElement) =>
      act(async () => {
        fireEvent.click(button);
      });
    await click(open);
    const refresh = screen.getByRole("button", { name: "Refresh terminal output" });
    await click(refresh);
    const expected = "stdout\n😀\n\nstderr\nwarn";
    expect(screen.getByRole("dialog").querySelector("pre")?.textContent).toBe(expected);
    const write = spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    try {
      await click(screen.getByRole("button", { name: "Copy terminal output" }));
      expect(write).toHaveBeenCalledWith(expected);
    } finally {
      write.mockRestore();
    }
    await click(refresh);
    expect(screen.getByText(/recovered/)).toBeTruthy();
    expect(loadOutput.mock.calls[3]).toEqual(["env-1", "validation-1", "check"]);
    await click(screen.getByRole("button", { name: "Close" }));
    await click(open);
    expect(screen.getByText(/reopened/)).toBeTruthy();
    expect(loadOutput.mock.calls[4]).toEqual(["env-1", "validation-1", "check"]);
  });

  test("a late answer cannot replace a new run with the same result id", async () => {
    const run = runningValidation();
    const answer = (text: string): ReviewValidationOutput => ({
      resultId: "check",
      status: "running",
      stdout: { contentBase64: btoa(text), totalBytes: text.length, startOffset: 0 },
      stderr: null,
    });
    const old = Promise.withResolvers<ReviewValidationOutput>();
    const loadOutput = mock(async (_env: string, id: string) =>
      id === run.id ? old.promise : answer("current output"),
    );
    const view = render(
      <ReviewValidationStatus environmentId="env-1" run={run} loadOutput={loadOutput} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "View terminal output for bun run check" }));
    view.rerender(
      <ReviewValidationStatus
        environmentId="env-1"
        run={{ ...run, id: "next" }}
        loadOutput={loadOutput}
      />,
    );
    await screen.findByText(/current output/);
    await act(async () => {
      old.resolve(answer("obsolete output"));
    });
    expect(screen.getByText(/current output/)).toBeTruthy();
  });

  test("an exhausted resync clears the held output, reports it and recovers on refresh", async () => {
    const run = runningValidation();
    run.results[0]!.status = "passed";
    run.results[0]!.exitCode = 0;
    const tail = (text: string, totalBytes = text.length): ReviewValidationOutput => ({
      resultId: "check",
      status: "passed",
      stdout: {
        contentBase64: btoa(text),
        totalBytes,
        startOffset: 0,
        anchor: "a".repeat(32),
      },
      stderr: null,
    });
    // A short read: fewer decoded bytes than the tail claims to end at.
    const answers = [tail("first output"), tail("short", 9), tail("short", 9), tail("fixed")];
    const loadOutput = mock(async (_env: string, _run: string, _result: string, _known?: unknown) =>
      answers.shift()!,
    );
    render(<ReviewValidationStatus environmentId="env-1" run={run} loadOutput={loadOutput} />);
    const click = async (button: HTMLElement) =>
      act(async () => {
        fireEvent.click(button);
      });
    await click(screen.getByRole("button", { name: "View terminal output for bun run check" }));
    expect(screen.getByText(/first output/)).toBeTruthy();

    const refresh = screen.getByRole("button", { name: "Refresh terminal output" });
    await click(refresh);
    // One conditional read plus exactly one authoritative retry.
    expect(loadOutput).toHaveBeenCalledTimes(3);
    expect(loadOutput.mock.calls[1]?.[3]).toBeDefined();
    expect(loadOutput.mock.calls[2]).toEqual(["env-1", "validation-1", "check"]);
    expect(screen.getByRole("alert").textContent).toBe(VALIDATION_OUTPUT_RESYNC_FAILED);
    expect(screen.queryByText(/first output/) === null).toBe(true);
    expect(screen.queryByText(/short/) === null).toBe(true);
    const copy = screen.getByRole("button", { name: "Copy terminal output" }) as HTMLButtonElement;
    expect(copy.disabled).toBe(true);
    expect(refresh.hasAttribute("disabled")).toBe(false);

    await click(refresh);
    expect(loadOutput).toHaveBeenCalledTimes(4);
    expect(loadOutput.mock.calls[3]).toEqual(["env-1", "validation-1", "check"]);
    expect(screen.queryByRole("alert") === null).toBe(true);
    expect(screen.getByText(/fixed/)).toBeTruthy();
    expect(copy.disabled).toBe(false);
  });

  test("streams appended output by offset, recovers a rotated log, and settles on completion", async () => {
    const { clock, document: fakeDocument } = installFakeReadCoordinator();
    const run = runningValidation();
    const anchor = (value: string) => value.padEnd(32, "0");
    const answers: ReviewValidationOutput[] = [
      {
        resultId: "check",
        status: "running",
        stdout: {
          contentBase64: btoa("one\n"),
          totalBytes: 4,
          startOffset: 0,
          anchor: anchor("a"),
          mode: "tail",
        },
        stderr: null,
      },
      {
        resultId: "check",
        status: "running",
        stdout: {
          contentBase64: btoa("two\n"),
          totalBytes: 8,
          startOffset: 4,
          anchor: anchor("b"),
          mode: "append",
        },
        stderr: null,
      },
      {
        resultId: "check",
        status: "running",
        stdout: {
          contentBase64: "",
          totalBytes: 8,
          startOffset: 8,
          anchor: anchor("b"),
          mode: "append",
        },
        stderr: null,
      },
      // Rotated: the backend no longer recognises the held tail.
      {
        resultId: "check",
        status: "running",
        stdout: {
          contentBase64: btoa("fresh\n"),
          totalBytes: 6,
          startOffset: 0,
          anchor: anchor("c"),
          mode: "tail",
        },
        stderr: null,
      },
    ];
    const known: unknown[] = [];
    const loadOutput = mock(
      async (_env: string, _run: string, _result: string, knownPosition?: unknown) => {
        known.push(knownPosition);
        return answers.shift() ?? answers.at(-1)!;
      },
    );
    render(<ReviewValidationStatus environmentId="env-1" run={run} loadOutput={loadOutput} />);
    fireEvent.click(screen.getByRole("button", { name: "View terminal output for bun run check" }));
    await waitFor(() => expect(screen.getByText(/one/)).toBeTruthy());
    expect(known[0]).toBeUndefined();

    await act(async () => {
      await clock.advance(VALIDATION_OUTPUT_POLL_INTERVAL_MS);
    });
    await waitFor(() => expect(screen.getByText(/one\s+two/)).toBeTruthy());
    expect(known[1]).toEqual({ stdout: { totalBytes: 4, anchor: anchor("a") } });
    const shown = screen.getByText(/one\s+two/);

    // Nothing new: no re-render of the text node.
    await act(async () => {
      await clock.advance(VALIDATION_OUTPUT_POLL_INTERVAL_MS);
    });
    expect(known[2]).toEqual({ stdout: { totalBytes: 8, anchor: anchor("b") } });
    expect(screen.getByText(/one\s+two/)).toBe(shown);

    // Hidden: no reads. Visible again: one reconcile read, which rotates.
    act(() => fakeDocument.setVisibility("hidden"));
    await act(async () => {
      await clock.advance(VALIDATION_OUTPUT_POLL_INTERVAL_MS * 5);
    });
    expect(loadOutput).toHaveBeenCalledTimes(3);
    act(() => fakeDocument.setVisibility("visible"));
    await act(async () => {
      await clock.advance(1_000);
    });
    expect(loadOutput).toHaveBeenCalledTimes(4);
    await waitFor(() => expect(screen.getByText(/fresh/)).toBeTruthy());
    expect(screen.queryByText(/two/) === null).toBe(true);
  });

  test("shows a clickable environment state changed note with the drifted files", () => {
    const run = runningValidation();
    run.environmentChanges = ["playwright-report/index.html", "test-results/.last-run.json"];
    render(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        now={Date.parse("2026-09-08T20:00:10.000Z")}
      />,
    );

    const note = screen.getByText("environment state changed").closest("details")!;
    expect(note.hasAttribute("open")).toBe(false);
    expect(screen.queryByText("Repository changed") === null).toBe(true);
    fireEvent.click(screen.getByText("environment state changed"));
    expect(note.hasAttribute("open")).toBe(true);
    expect(screen.getByText("playwright-report/index.html")).toBeTruthy();
    expect(screen.getByText("test-results/.last-run.json")).toBeTruthy();
    expect(screen.getByLabelText("Files changed since the snapshot")).toBeTruthy();
  });

  test("hides the environment state note when no files drifted", () => {
    const run = runningValidation();
    render(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        now={Date.parse("2026-09-08T20:00:10.000Z")}
      />,
    );
    expect(screen.queryByText("environment state changed") === null).toBe(true);
  });

  test("hides the environment state note when environmentChanges is an empty array", () => {
    const run = runningValidation();
    run.environmentChanges = [];
    render(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        now={Date.parse("2026-09-08T20:00:10.000Z")}
      />,
    );
    expect(screen.queryByText("environment state changed") === null).toBe(true);
  });

  test("shows how many drifted files were omitted from the note", () => {
    const run = runningValidation();
    run.environmentChanges = ["alpha.txt"];
    run.environmentChangesOmitted = 3;
    render(
      <ReviewValidationStatus
        environmentId="env-1"
        run={run}
        now={Date.parse("2026-09-08T20:00:10.000Z")}
      />,
    );
    fireEvent.click(screen.getByText("environment state changed"));
    expect(screen.getByText("alpha.txt")).toBeTruthy();
    expect(screen.getByText("and 3 more")).toBeTruthy();
  });

  test("opens skipped steps without trying to read a missing artifact", () => {
    const run = runningValidation();
    const loadOutput = mock(async () => {
      throw new Error("should not load");
    });
    render(<ReviewValidationStatus environmentId="env-1" run={run} loadOutput={loadOutput} />);

    fireEvent.click(screen.getByRole("button", { name: "View terminal output for bun run build" }));

    expect(screen.getByText("This step was skipped, so it has no terminal output.")).toBeTruthy();
    expect(loadOutput).not.toHaveBeenCalled();
  });
});
