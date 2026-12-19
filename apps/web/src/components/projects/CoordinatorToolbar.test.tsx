import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import {
  ORKESTRATOR_WORKSPACE_ID,
  type CoordinatorSnapshot,
} from "@orkestrator/protocol/coordinator";
import { TooltipProvider } from "@/components/ui/tooltip";
import { readFailuresFreshnessNotice, type FreshnessNotice } from "@/lib/view-freshness";
import { CoordinatorToolbar } from "./CoordinatorToolbar";

const snapshot = {
  projectPath: "/checkout",
  workspace: { repositoryContextRevision: 1 },
  providerAvailability: {},
  controlMcp: { enabled: true, running: true, error: null },
} as unknown as CoordinatorSnapshot;

function renderToolbar(
  freshness: FreshnessNotice | null,
  toolbarSnapshot: CoordinatorSnapshot = snapshot,
) {
  return render(
    <TooltipProvider>
      <CoordinatorToolbar
        snapshot={toolbarSnapshot}
        git={null}
        gitBusy={false}
        fetching={false}
        conversationBusy={false}
        freshness={freshness}
        runGit={async () => undefined}
        prepareSwitch={async () => undefined}
        activeTurn={null}
        selectedAgent={undefined}
        paused={false}
        onPause={() => undefined}
      />
    </TooltipProvider>,
  );
}

afterEach(cleanup);

describe("CoordinatorToolbar freshness", () => {
  test("shows nothing while reads are healthy", () => {
    renderToolbar(null);
    expect(screen.queryByText(/out of date/i) === null).toBe(true);
    expect(screen.queryByRole("status") === null).toBe(true);
  });

  test("shows view-freshness wording, with the detail on hover, while reads fail", () => {
    const notice = readFailuresFreshnessNotice(2, "the coordinator")!;
    renderToolbar(notice);
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("May be out of date");
    expect(status.getAttribute("title")).toBe(notice.detail);
    expect(status.getAttribute("title")).toContain("the last state received");
  });
});

describe("CoordinatorToolbar project and home controls", () => {
  // Control MCP down and messaging off: a project coordinator warns about
  // both. The home conversation has no delegation, but its home folder tools
  // need Control MCP, so it says those are unavailable.
  const degraded = {
    controlMcp: { enabled: true, running: false, error: null },
    agentMessaging: { enabled: false },
  };

  test("a project coordinator shows the intro, branch, fetch and delegation notices", () => {
    renderToolbar(null, {
      ...snapshot,
      ...degraded,
      workspace: { projectId: "project-1", repositoryContextRevision: 1 },
    } as unknown as CoordinatorSnapshot);
    expect(screen.getByRole("button", { name: "How the Coordinator works" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh repository status" })).toBeTruthy();
    expect(screen.getByRole("combobox")).toBeTruthy();
    expect(screen.getByText(/Orchestration controls are unavailable/)).toBeTruthy();
    expect(screen.getByText(/Delegation unavailable/)).toBeTruthy();
    expect(screen.getByText("Changes run in isolated environments")).toBeTruthy();
  });

  test("the Orkestrator home conversation hides every project Git and delegation control", () => {
    renderToolbar(null, {
      ...snapshot,
      ...degraded,
      projectPath: "/home/user",
      workspace: { projectId: ORKESTRATOR_WORKSPACE_ID, repositoryContextRevision: 1 },
    } as unknown as CoordinatorSnapshot);
    expect(screen.queryByRole("button", { name: "How the Coordinator works" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Refresh repository status" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: /Sync/ }) === null).toBe(true);
    expect(screen.queryByRole("combobox") === null).toBe(true);
    expect(screen.queryByText(/Orchestration controls are unavailable/) === null).toBe(true);
    expect(screen.getByText(/Home folder tools are unavailable/).textContent).toContain(
      "Control MCP is not running",
    );
    expect(screen.queryByText(/Delegation unavailable/) === null).toBe(true);
    expect(screen.getByText("Orkestrator · Read-only")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Pause/ }).getAttribute("title")).toBe(
      "Pause Orkestrator",
    );
  });
});

describe("readFailuresFreshnessNotice", () => {
  test("leaves one failure to the retry, then steps from stale to degraded", () => {
    expect(readFailuresFreshnessNotice(0, "x")).toBeNull();
    expect(readFailuresFreshnessNotice(1, "x")).toBeNull();
    expect(readFailuresFreshnessNotice(2, "x")?.kind).toBe("stale");
    expect(readFailuresFreshnessNotice(4, "x")?.kind).toBe("degraded");
  });
});
