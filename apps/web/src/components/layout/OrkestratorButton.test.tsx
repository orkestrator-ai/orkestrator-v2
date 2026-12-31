import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fireEvent, screen } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { uiStore } from "@/stores/uiStore";
import { OrkestratorButton } from "./OrkestratorButton";

const LEAF = "bk_leaf-node" as BackendId;

let windowScope: WindowScope;
let commandScope: NodeScope;
let commandClient: FakeNodeClient;

beforeEach(() => {
  windowScope = new WindowScope();
  commandClient = new FakeNodeClient();
  commandScope = windowScope.open({ role: "command", client: commandClient });
});

afterEach(() => {
  cleanupNodeScopes();
  windowScope.dispose();
});

function renderInCommand(ui: React.ReactElement) {
  return renderInNodeScope(ui, { windowScope, client: commandClient });
}

describe("OrkestratorButton", () => {
  test("the full sidebar row selects Orkestrator with the coordinator tab and clears the environment", () => {
    const ui = commandScope.store(uiStore);
    ui.getState().selectProjectAndEnvironment("project-1", "environment-1");
    renderInCommand(<OrkestratorButton sidebar />);
    const button = screen.getByRole("button", { name: "Orkestrator" });
    expect(button.textContent).toContain("Orkestrator");
    expect(button.getAttribute("title")).toBeNull();
    expect(button.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(button);
    expect(ui.getState()).toMatchObject({
      selectedProjectId: ORKESTRATOR_WORKSPACE_ID,
      selectedEnvironmentId: null,
      projectBoardTab: "coordinator",
    });
    expect(ui.getState().recentProjectIds).not.toContain(ORKESTRATOR_WORKSPACE_ID);
    expect(button.getAttribute("aria-pressed")).toBe("true");
  });

  test("icon-only instances carry a visible label unless a tooltip supplies one", () => {
    renderInCommand(
      <>
        <div data-testid="compact-sidebar">
          <OrkestratorButton sidebar compact />
        </div>
        <div data-testid="phone-header">
          <OrkestratorButton compact nativeTitle />
        </div>
        <div data-testid="toolbar">
          <OrkestratorButton compact />
        </div>
      </>,
    );
    const titleIn = (id: string) =>
      screen.getByTestId(id).querySelector("button")?.getAttribute("title") ?? null;
    expect(titleIn("compact-sidebar")).toBe("Orkestrator");
    expect(titleIn("phone-header")).toBe("Orkestrator");
    // The toolbar wraps the button in its own tooltip.
    expect(titleIn("toolbar")).toBeNull();
  });

  test("only the full sidebar row shows the totals and describes itself with them", () => {
    const totals = {
      text: "2 machines · 3/5 environments",
      spoken: "2 machines, 3 of 5 environments active",
    };
    renderInCommand(
      <>
        <div data-testid="full-row">
          <OrkestratorButton sidebar subtitle={totals} />
        </div>
        <div data-testid="compact-sidebar">
          <OrkestratorButton sidebar compact subtitle={totals} />
        </div>
        <div data-testid="toolbar">
          <OrkestratorButton compact subtitle={totals} />
        </div>
        <div data-testid="bare-row">
          <OrkestratorButton sidebar />
        </div>
      </>,
    );
    const buttonIn = (id: string) => screen.getByTestId(id).querySelector("button")!;
    const full = buttonIn("full-row");
    expect(full.textContent).toBe(`Orkestrator${totals.text}`);
    expect(full.getAttribute("aria-description")).toBe(totals.spoken);
    expect(full.getAttribute("aria-label")).toBe("Orkestrator");
    // The full row's 32px icon slot, matching a repository heading's icon.
    expect(full.querySelector("img")!.parentElement!.className).toContain("size-8");
    for (const id of ["compact-sidebar", "toolbar"]) {
      const button = buttonIn(id);
      expect(button.textContent).toBe("");
      expect(button.getAttribute("aria-description")).toBeNull();
      expect(button.querySelector("img")!.parentElement!.className).toContain("size-5");
    }
    // Without totals the row is just its name, with no empty second line.
    const bare = buttonIn("bare-row");
    expect(bare.textContent).toBe("Orkestrator");
    expect(bare.getAttribute("aria-description")).toBeNull();
  });

  test("clicked inside another node's workspace, it opens Orkestrator on the command node", () => {
    const leafClient = new FakeNodeClient({ nodeId: LEAF });
    windowScope.open({ role: "leaf", client: leafClient });
    commandScope.store(uiStore).getState().selectProjectAndEnvironment("project-1", "env-1");
    renderInNodeScope(<OrkestratorButton compact />, {
      windowScope,
      client: leafClient,
      role: "leaf",
    });
    fireEvent.click(screen.getByRole("button", { name: "Orkestrator" }));
    expect(commandScope.store(uiStore).getState()).toMatchObject({
      selectedProjectId: ORKESTRATOR_WORKSPACE_ID,
      selectedEnvironmentId: null,
      projectBoardTab: "coordinator",
    });
    // Nothing is asked of the leaf: the home conversation lives on the command node.
    expect(leafClient.invocations).toEqual([]);
  });
});
