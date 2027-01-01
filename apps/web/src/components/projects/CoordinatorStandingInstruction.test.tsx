import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CoordinatorStandingInstruction } from "@orkestrator/protocol/coordinator-standing-instruction";
import { CoordinatorStandingInstructionStrip } from "./CoordinatorStandingInstruction";

afterEach(cleanup);

const instruction: CoordinatorStandingInstruction = {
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
