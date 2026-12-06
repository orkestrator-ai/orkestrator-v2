import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { AgentInfoButton } from "./AgentInfoButton";

/*
 * The popover's code loads on the trigger's first use (plan item 2011). This
 * file never preloads it, so its first test sees the load in progress; once
 * the code has arrived, later opens render at once.
 */

afterEach(cleanup);

const trigger = () => screen.getByRole("button", { name: /agent information/ });
const isMounted = () => document.getElementById("agent-information-popover") !== null;

describe("AgentInfoButton before its popover loads", () => {
  test("a click shows a busy trigger, a second click cancels, and a later open lands focus on the popover's trigger", async () => {
    renderInAppCommandScope(<AgentInfoButton activeTab={null} />);
    expect(isMounted()).toBe(false);

    trigger().focus();
    fireEvent.click(trigger());
    // The code is still on its way: the trigger shows pressed and busy.
    expect(trigger().getAttribute("aria-busy")).toBe("true");
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(isMounted()).toBe(false);

    // A second click while it loads cancels the open.
    fireEvent.click(trigger());
    expect(trigger().hasAttribute("aria-busy")).toBe(false);
    expect(trigger().getAttribute("aria-expanded")).toBe("false");

    // Let the code arrive while nothing asks for it: nothing opens.
    await act(async () => {
      await import("./AgentInfoPopover");
    });
    expect(isMounted()).toBe(false);

    trigger().focus();
    fireEvent.click(trigger());
    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Agent information" })).toBeTruthy(),
    );
    // The keyboard user's focus moved to the trigger that replaced the one they used.
    expect(document.activeElement).toBe(
      screen.getAllByRole("button", { name: "Close agent information" })[0]!,
    );
  });

  test("once loaded, a first open in another place renders at once", () => {
    renderInAppCommandScope(<AgentInfoButton activeTab={null} mobile />);
    fireEvent.click(trigger());
    expect(screen.getByRole("dialog", { name: "Agent information" })).toBeTruthy();
    expect(screen.getByText("Select a native agent tab.")).toBeTruthy();
  });
});
