import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CoordinatorStandingInstruction } from "@orkestrator/protocol/coordinator-standing-instruction";
import type { StandingWakeNotice } from "@orkestrator/protocol/coordinator-standing-wake";
import { CoordinatorStandingInstructionStrip } from "./CoordinatorStandingInstruction";

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

const instruction: CoordinatorStandingInstruction = {
  id: "instruction-1",
  text: "Build all the tickets in the backlog tonight, merge nothing yourself.",
  summary: "Work through the backlog overnight",
  savedAt: "2027-01-01T00:10:00.000Z",
  sourceTurnStartedAt: "2027-01-01T00:10:00.000Z",
};

describe("CoordinatorStandingInstructionStrip", () => {
  test("shows the user's words and clears with one action", () => {
    const onClear = mock(() => {});
    render(
      <CoordinatorStandingInstructionStrip
        instruction={instruction}
        busy={false}
        onClear={onClear}
      />,
    );
    const strip = screen.getByRole("region", { name: "Standing instruction" });
    expect(strip.getAttribute("data-coordinator-standing-instruction")).toBe("active");
    expect(strip.textContent).toContain("Work through the backlog overnight");
    expect(strip.textContent).toContain("Build all the tickets in the backlog tonight");
    expect(strip.textContent).toContain("It grants no permission");
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  test("disables Clear while another change is running", () => {
    render(
      <CoordinatorStandingInstructionStrip instruction={instruction} busy onClear={() => {}} />,
    );
    expect((screen.getByRole("button", { name: "Clear" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  test("says so once its end time has passed, and offers Dismiss", () => {
    render(
      <CoordinatorStandingInstructionStrip
        instruction={{ ...instruction, endsAt: "2020-01-01T00:00:00.000Z" }}
        busy={false}
        onClear={() => {}}
      />,
    );
    const strip = screen.getByRole("region", { name: "Standing instruction" });
    expect(strip.getAttribute("data-coordinator-standing-instruction")).toBe("expired");
    expect(strip.textContent).toContain("ended: its time passed");
    expect(strip.textContent).not.toContain("It grants no permission");
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
  });

  test("moves to ended on its own when the end time arrives while it is open", async () => {
    const endsAt = new Date(Date.now() + 120).toISOString();
    render(
      <CoordinatorStandingInstructionStrip
        instruction={{ ...instruction, endsAt }}
        busy={false}
        onClear={() => {}}
      />,
    );
    expect(screen.getByRole("region").getAttribute("data-coordinator-standing-instruction")).toBe(
      "active",
    );
    await waitFor(() =>
      expect(screen.getByRole("region").getAttribute("data-coordinator-standing-instruction")).toBe(
        "expired",
      ),
    );
  });

  test("says why nobody is working on it, only while it is active", () => {
    const at = "2027-01-01T03:00:00.000Z";
    const shown = (
      notice: StandingWakeNotice,
      fields: Partial<CoordinatorStandingInstruction> = {},
    ) => (
      <CoordinatorStandingInstructionStrip
        instruction={{ ...instruction, ...fields }}
        notice={notice}
        busy={false}
        onClear={() => {}}
      />
    );
    const { rerender } = render(shown({ kind: "stopped", at, reason: "no-new-work", wakes: 3 }));
    expect(screen.getByRole("status").textContent).toMatch(
      /^Stopped .*It was woken 3 times and started no new work\. Send it a message to go on\.$/,
    );
    const waiting = { kind: "needs-user", at, text: "Merge the five pull requests." } as const;
    rerender(shown(waiting));
    expect(screen.getByRole("status").textContent).toBe(
      "Waiting for you: Merge the five pull requests.",
    );
    rerender(shown(waiting, { endedAt: at, endedBy: "coordinator" }));
    expect(screen.queryByRole("status") === null).toBe(true);
  });

  const stateShown = () =>
    screen.getByRole("region").getAttribute("data-coordinator-standing-instruction");
  const advance = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));
  const strip = (fields: Partial<CoordinatorStandingInstruction>) => (
    <CoordinatorStandingInstructionStrip
      instruction={{ ...instruction, ...fields }}
      busy={false}
      onClear={() => {}}
    />
  );

  test("shows one that had already ended when it arrived as ended", async () => {
    jest.useFakeTimers();
    const { rerender } = render(strip({}));
    await advance(60_000);
    // Between the time the strip appeared and now.
    rerender(strip({ endsAt: new Date(Date.now() - 30_000).toISOString() }));
    await advance(1);
    expect(stateShown()).toBe("expired");
  });

  test("waits for an end further away than one timer can", async () => {
    jest.useFakeTimers();
    const day = 86_400_000;
    render(strip({ endsAt: new Date(Date.now() + 30 * day).toISOString() }));
    await advance(1);
    await advance(29 * day);
    expect(stateShown()).toBe("active");
    await advance(day + 1_000);
    expect(stateShown()).toBe("expired");
  });

  test("shows nothing for one dismissed after its time passed", () => {
    const { container } = render(
      strip({ endsAt: "2020-01-01T00:00:00.000Z", dismissedAt: "2020-01-01T01:00:00.000Z" }),
    );
    expect(container.innerHTML).toBe("");
  });

  test("shows a finished one as finished, and nothing for one the user cleared", () => {
    const { container, rerender } = render(
      <CoordinatorStandingInstructionStrip
        instruction={{
          ...instruction,
          endedAt: "2027-01-01T01:00:00.000Z",
          endedBy: "coordinator",
        }}
        busy={false}
        onClear={() => {}}
      />,
    );
    expect(screen.getByRole("region").textContent).toContain("finished");
    rerender(
      <CoordinatorStandingInstructionStrip
        instruction={{ ...instruction, endedAt: "2027-01-01T01:00:00.000Z", endedBy: "user" }}
        busy={false}
        onClear={() => {}}
      />,
    );
    expect(container.innerHTML).toBe("");
  });
});
