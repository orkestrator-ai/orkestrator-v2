import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { useRef } from "react";
import { useEscapeToStop } from "@/hooks/useEscapeToStop";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { AgentInfoButton, preloadAgentInfoPopover } from "./AgentInfoButton";

afterEach(cleanup);

const trigger = () => screen.getByRole("button", { name: /^(Open|Close) agent information$/ });
const panel = () => screen.queryByRole("dialog", { name: "Agent information" });
const onStop = mock(() => undefined);

function coldPanel() {
  const load = Promise.withResolvers<Awaited<ReturnType<typeof preloadAgentInfoPopover>>>();
  function Workspace() {
    const scopeRef = useRef<HTMLDivElement>(null);
    useEscapeToStop({ isActive: true, isLoading: true, scopeRef, onStop });
    return (
      <>
        <AgentInfoButton activeTab={null} loadPopover={() => load.promise} />
        <div ref={scopeRef}>
          <button type="button">Workspace control</button>
        </div>
      </>
    );
  }

  onStop.mockClear();
  renderInAppCommandScope(<Workspace />);
  return {
    workspaceControl: screen.getByRole("button", { name: "Workspace control" }),
    arrive: async () => {
      const popover = await preloadAgentInfoPopover();
      await act(async () => load.resolve(popover));
    },
    reject: () => act(async () => load.reject(new Error("chunk failed"))),
  };
}

describe("Agent Info before its popover loads", () => {
  test("Escape in a running agent pane cancels the pending open without stopping the turn", async () => {
    const { workspaceControl, arrive } = coldPanel();
    fireEvent.click(trigger());
    expect(trigger().getAttribute("aria-busy")).toBe("true");
    workspaceControl.focus();
    fireEvent.keyDown(workspaceControl, { key: "Escape" });
    expect(onStop).not.toHaveBeenCalled();
    expect(trigger().hasAttribute("aria-busy")).toBe(false);
    await arrive();
    expect(panel() === null).toBe(true);
    expect(document.activeElement).toBe(workspaceControl);
    // Escape is released when the pending open is cancelled.
    fireEvent.keyDown(workspaceControl, { key: "Escape" });
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  test("clicking the busy trigger cancels and keeps keyboard focus on the same button", async () => {
    const { arrive } = coldPanel();
    const button = trigger();
    button.focus();
    fireEvent.click(button);
    expect(trigger().getAttribute("aria-busy")).toBe("true");
    fireEvent.click(trigger());
    expect(trigger()).toBe(button);
    expect(document.activeElement).toBe(button);
    await arrive();
    expect(panel() === null).toBe(true);
  });

  test("a successful load does not take focus from another control", async () => {
    const { workspaceControl, arrive } = coldPanel();
    trigger().focus();
    fireEvent.click(trigger());
    workspaceControl.focus();
    await arrive();
    expect(panel()).toBeTruthy();
    expect(document.activeElement).toBe(workspaceControl);
  });

  test("a failed load can be dismissed without disabling the workspace", async () => {
    const { workspaceControl, reject } = coldPanel();
    fireEvent.click(trigger());
    await reject();
    expect(screen.getByRole("alert").textContent).toContain("Could not load agent information.");
    expect(screen.getByRole("button", { name: "Reload application" })).toBeTruthy();
    workspaceControl.focus();
    expect(document.activeElement).toBe(workspaceControl);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert") === null).toBe(true);
    expect(document.activeElement).toBe(trigger());
  });

  test("once preloaded, a first open renders at once", async () => {
    await preloadAgentInfoPopover();
    renderInAppCommandScope(<AgentInfoButton activeTab={null} mobile />);
    trigger().focus();
    const button = trigger();
    fireEvent.click(button);
    expect(panel()).toBeTruthy();
    expect(screen.getByText("Select a native agent tab.")).toBeTruthy();
    expect(document.activeElement).toBe(button);
  });
});
