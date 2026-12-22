import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  USAGE_LIMIT_STOP_REASONS,
  type UsageLimitResumeAction,
  type UsageLimitStopView,
} from "@orkestrator/protocol/usage-limit-resume";
import { usageLimitCardContent, UsageLimitResumeCard } from "./UsageLimitResumeCard";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const HOUR = 60 * 60_000;

function stop(overrides: Partial<UsageLimitStopView> = {}): UsageLimitStopView {
  return {
    requestId: "request-1",
    state: "available",
    resetsAt: new Date(NOW + 3 * HOUR).toISOString(),
    stoppedAt: new Date(NOW).toISOString(),
    revision: 1,
    ...overrides,
  };
}

afterEach(cleanup);

describe("what the card says", () => {
  test("a known reset is named and can be chosen", () => {
    const content = usageLimitCardContent(stop(), NOW);
    expect(content.title).toStartWith("The usage limit resets at ");
    expect(content.action).toEqual({ kind: "schedule", label: "Resume at reset" });
  });

  test("once the reset has passed it offers to continue now", () => {
    expect(usageLimitCardContent(stop(), NOW + 4 * HOUR).action).toEqual({
      kind: "now",
      label: "Resume now",
    });
  });

  test("a pending resume names its time and can be cancelled", () => {
    for (const automatic of [false, true]) {
      const content = usageLimitCardContent(stop({ state: "scheduled", automatic }), NOW);
      expect(content.title).toStartWith("Resumes at ");
      expect(content.body).toContain("Your own message or Stop cancels it.");
      expect(content.action?.kind).toBe("cancel");
    }
  });

  test("an account still at its limit shows the new reset", () => {
    const content = usageLimitCardContent(
      stop({
        state: "scheduled",
        waitingFor: "still-limited",
        resetsAt: new Date(NOW + 8 * HOUR).toISOString(),
      }),
      NOW,
    );
    expect(content.title).toStartWith("Resumes at ");
    expect(content.body).toContain("waits for the new reset");
  });

  test("a resume a day late asks", () => {
    const content = usageLimitCardContent(stop({ state: "ask", reason: "late" }), NOW + 40 * HOUR);
    expect(content.title).toContain("Do you still want to resume");
    expect(content.action).toEqual({ kind: "now", label: "Resume now" });
  });

  test("an unknown reset says so and offers nothing", () => {
    for (const reason of [
      "usage-unreadable",
      "other-limit",
      "no-reset-time",
      "own-login",
    ] as const) {
      const content = usageLimitCardContent(
        stop({ state: "unavailable", reason, resetsAt: undefined }),
        NOW,
      );
      expect(content.title).toBe("Reset time not known");
      expect(content.action).toBeUndefined();
    }
  });

  test("three resends say why the work stays stopped", () => {
    const content = usageLimitCardContent(
      stop({ state: "unavailable", reason: "resend-limit" }),
      NOW,
    );
    expect(content.title).toBe("This work stays stopped");
    expect(content.body).toContain("3 times");
    expect(content.action).toBeUndefined();
  });

  test("every reason has words", () => {
    for (const reason of USAGE_LIMIT_STOP_REASONS) {
      expect(
        usageLimitCardContent(stop({ state: "unavailable", reason }), NOW).body.length,
      ).toBeGreaterThan(10);
    }
  });
});

describe("the card", () => {
  test("sends the choice and shows the answer at once", async () => {
    const onAction = mock(async (_requestId: string, _action: UsageLimitResumeAction) =>
      stop({ state: "scheduled", revision: 2 }),
    );
    render(<UsageLimitResumeCard stop={stop()} onAction={onAction} now={NOW} />);
    fireEvent.click(screen.getByRole("button", { name: "Resume at reset" }));
    expect(await screen.findByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(onAction).toHaveBeenCalledWith("request-1", "schedule");
  });

  test("the session's own state wins once it arrives", async () => {
    const onAction = async () => stop({ state: "scheduled", revision: 2 });
    const view = render(<UsageLimitResumeCard stop={stop()} onAction={onAction} now={NOW} />);
    fireEvent.click(screen.getByRole("button", { name: "Resume at reset" }));
    await screen.findByRole("button", { name: "Cancel" });
    view.rerender(
      <UsageLimitResumeCard
        stop={stop({ state: "ask", reason: "not-sent", revision: 3 })}
        onAction={onAction}
        now={NOW}
      />,
    );
    expect(screen.getByText("This work was not resumed")).toBeTruthy();
  });

  test.each([
    ["after this window saw it pending", true],
    ["before this window saw it pending", false],
  ])("a resume cancelled elsewhere %s shows as cancelled", async (_name, sawPending) => {
    const onAction = async () => stop({ state: "scheduled", revision: 2 });
    const card = (current: UsageLimitStopView) => (
      <UsageLimitResumeCard stop={current} onAction={onAction} now={NOW} />
    );
    const view = render(card(stop()));
    fireEvent.click(screen.getByRole("button", { name: "Resume at reset" }));
    await screen.findByRole("button", { name: "Cancel" });
    if (sawPending) view.rerender(card(stop({ state: "scheduled", revision: 2 })));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    // Cancelling brings back the content the record had before it was set.
    view.rerender(card(stop({ revision: 3 })));
    expect(screen.getByRole("button", { name: "Resume at reset" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel" }) === null).toBe(true);
  });

  test("an answer that arrives after a newer state does not replace it", async () => {
    const answer = Promise.withResolvers<UsageLimitStopView | null>();
    const onAction = () => answer.promise;
    const view = render(<UsageLimitResumeCard stop={stop()} onAction={onAction} now={NOW} />);
    fireEvent.click(screen.getByRole("button", { name: "Resume at reset" }));
    view.rerender(
      <UsageLimitResumeCard stop={stop({ revision: 3 })} onAction={onAction} now={NOW} />,
    );
    await act(async () => answer.resolve(stop({ state: "scheduled", revision: 2 })));
    expect(screen.getByRole("button", { name: "Resume at reset" })).toHaveProperty(
      "disabled",
      false,
    );
  });

  test("a second press while the first is on its way does nothing", async () => {
    let answer: (stop: UsageLimitStopView) => void = () => {};
    const onAction = mock(
      () => new Promise<UsageLimitStopView | null>((resolve) => (answer = resolve)),
    );
    render(<UsageLimitResumeCard stop={stop()} onAction={onAction} now={NOW} />);
    const button = screen.getByRole("button", { name: "Resume at reset" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onAction).toHaveBeenCalledTimes(1);
    await act(async () => answer(stop({ state: "scheduled", revision: 2 })));
  });

  test("a refusal is shown and the choice stays", async () => {
    render(
      <UsageLimitResumeCard
        stop={stop()}
        onAction={async () => {
          throw new Error("A message to this tab is still being confirmed.");
        }}
        now={NOW}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Resume at reset" }));
    expect((await screen.findByRole("alert")).textContent).toContain("still being confirmed");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Resume at reset" })).toHaveProperty(
        "disabled",
        false,
      ),
    );
  });
});
