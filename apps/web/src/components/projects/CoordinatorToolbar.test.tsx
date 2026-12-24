import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import {
  ORKESTRATOR_WORKSPACE_ID,
  type CoordinatorSnapshot,
  type ProjectGitStatus,
} from "@orkestrator/protocol/coordinator";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { TooltipProvider } from "@/components/ui/tooltip";
import { readFailuresFreshnessNotice, type FreshnessNotice } from "@/lib/view-freshness";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import { onGlobalSettingsRequest } from "@/lib/settings-navigation";
import { COORDINATOR_INTRO_LINES } from "./CoordinatorIntro";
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
  selectedAgent?: AgentPlatform,
  git: ProjectGitStatus | null = null,
) {
  return render(
    <TooltipProvider>
      <CoordinatorToolbar
        snapshot={toolbarSnapshot}
        git={git}
        gitBusy={false}
        fetching={false}
        conversationBusy={false}
        freshness={freshness}
        runGit={async () => undefined}
        prepareSwitch={async () => undefined}
        activeTurn={null}
        selectedAgent={selectedAgent}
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

describe("CoordinatorToolbar checkout status", () => {
  const summaryOf = (git: Partial<ProjectGitStatus>) => {
    renderToolbar(null, snapshot, undefined, {
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      remoteState: "fresh",
      trackedChanges: 0,
      untrackedChanges: 0,
      branches: [],
      lastError: null,
      ...git,
    } as unknown as ProjectGitStatus);
    return document.querySelector("[data-coordinator-git-summary]")!;
  };

  test("is green when up to date", () => {
    const summary = summaryOf({});
    expect(summary.textContent).toContain("Up to date");
    expect(summary.className).toContain("text-success");
  });

  test("is not green when a fresh fetch finds the checkout behind", () => {
    const summary = summaryOf({ behind: 59 });
    expect(summary.textContent).toContain("59 commits behind");
    expect(summary.className).not.toContain("text-success");
    expect(screen.queryByText("Update failed") === null).toBe(true);
  });

  test.each([
    ["Detached HEAD", { detached: true, branch: null, upstream: null, ahead: null, behind: null }],
    ["No upstream configured", { upstream: null, ahead: null, behind: null }],
    ["Upstream comparison unavailable", { ahead: null, behind: null }],
  ])("shows no success mark without an upstream comparison: %s", (label, git) => {
    const summary = summaryOf(git);
    expect(summary.textContent).toBe(label);
    expect(summary.className).not.toContain("text-success");
    expect(summary.querySelector("svg") === null).toBe(true);
  });

  test("warns and says why when the update failed", () => {
    const summary = summaryOf({
      behind: 59,
      lastError: {
        operation: "sync",
        message: "A Git lock file is blocking this checkout",
        occurredAt: new Date(0).toISOString(),
        retryable: true,
      },
    });
    expect(summary.className).toContain("text-amber-300");
    expect(screen.getByText("Update failed")).toBeTruthy();
    expect(screen.getByText("A Git lock file is blocking this checkout")).toBeTruthy();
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

describe("CoordinatorToolbar on a phone", () => {
  const realMatchMedia = window.matchMedia;
  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: query === MOBILE_SHELL_MEDIA_QUERY,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });
  afterEach(() => {
    cleanup();
    window.matchMedia = realMatchMedia;
  });

  const withTier = (tier: string) =>
    ({
      ...snapshot,
      workspace: { projectId: "project-1", repositoryContextRevision: 7 },
      providerAvailability: { codex: { tier, available: true, delegation: true } },
    }) as unknown as CoordinatorSnapshot;

  test("starts with ? and Refresh, and the ? menu holds what the badge explained", () => {
    const notice = readFailuresFreshnessNotice(2, "the coordinator")!;
    renderToolbar(notice, withTier("enforced"), "codex");
    expect(document.querySelector("[data-coordinator-isolation-badge]") === null).toBe(true);
    const buttons = screen.getAllByRole("button");
    expect(buttons[0]!.getAttribute("aria-label")).toBe("How the Coordinator works");
    expect(buttons[1]!.getAttribute("aria-label")).toBe("Refresh repository status");
    expect(screen.getAllByRole("button", { name: "Refresh repository status" })).toHaveLength(1);

    const opened: string[] = [];
    const stop = onGlobalSettingsRequest((section) => opened.push(section));
    try {
      fireEvent.keyDown(buttons[0]!, { key: "Enter" });
      const menu = screen.getByRole("menu");
      expect(menu.textContent).toContain("Codex's read-only protection is enforced.");
      expect(menu.textContent).toContain("/checkout");
      expect(menu.textContent).toContain("r7");
      expect(menu.textContent).toContain("Reading repository…");
      expect(menu.textContent).toContain(notice.detail);
      for (const line of COORDINATOR_INTRO_LINES) expect(menu.textContent).toContain(line);
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Coordinator safety level in Settings" }),
      );
      expect(opened).toEqual(["coordinator"]);
    } finally {
      stop();
    }
  });

  test("the ? itself names a tier that is not enforced", () => {
    renderToolbar(null, withTier("advisory"), "codex");
    const help = screen.getByRole("button", {
      name: "How the Coordinator works. Read-only · Advisory",
    });
    expect(help.className).toContain("amber");
  });

  test("Orkestrator's home has no ?, so it keeps the badge", () => {
    renderToolbar(null, {
      ...snapshot,
      workspace: { projectId: ORKESTRATOR_WORKSPACE_ID, repositoryContextRevision: 1 },
    } as unknown as CoordinatorSnapshot);
    expect(document.querySelector("[data-coordinator-isolation-badge]") === null).toBe(false);
    expect(screen.queryByRole("button", { name: /How the Coordinator works/ }) === null).toBe(true);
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
