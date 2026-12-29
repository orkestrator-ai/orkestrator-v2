import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import type { Environment } from "@/types";
import { mockToast, resetSonnerMocks } from "../../../../../tests/mocks/sonner";
import { unreadWords } from "@/lib/attention-words";
import { appCommandScope } from "@/lib/node-scope-slots";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { SHOWN_FAILURE_LIMIT, useShownFailureStore } from "@/stores/shownFailureStore";
import { appCommandStore } from "@/test/app-command-store";
import {
  showEnvironmentUnreadToast as showToast,
  showFailedTabClosedToast,
} from "./environmentUnreadToast";

const showEnvironmentUnreadToast = (shown: Environment) => showToast(shown, appCommandScope());

function environment(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "env-1",
    projectId: "project-1",
    name: "Review",
    status: "running",
    hasUnreadWork: true,
    ...overrides,
  } as Environment;
}

type ToastOptions = { id: string; description: string; icon: ReactElement; position: string };

function lastToast(): { title: unknown; options: ToastOptions } {
  const call = mockToast.mock.calls.at(-1);
  if (!call) throw new Error("toast was not shown");
  return { title: call[0], options: call[1] as ToastOptions };
}

afterEach(() => {
  cleanup();
  resetSonnerMocks();
  useShownFailureStore.setState({ shown: {} });
  useShownFailureStore.persist.clearStorage();
  appCommandStore(paneLayoutStore).setState(appCommandStore(paneLayoutStore).getInitialState());
  appCommandStore(nativeAgentProjectionStore).setState({ projections: new Map() });
});

describe("showEnvironmentUnreadToast", () => {
  test("names what lit the bell, in the top right, keyed to the environment", () => {
    showEnvironmentUnreadToast(
      environment({ unreadReason: "agent_question", agentActivityState: "working" }),
    );

    const { title, options } = lastToast();
    expect(title).toBe("Agent asked a question");
    expect(options).toMatchObject({
      id: "environment-unread:env-1",
      description: "Review: The agent asked a question for you to answer.",
      position: "top-right",
    });
  });

  test("composer readiness explains that background work is continuing", () => {
    showEnvironmentUnreadToast(
      environment({ unreadReason: "agent_ready", agentActivityState: "working" }),
    );

    expect(lastToast().title).toBe("Agent ready for input");
    expect(lastToast().options.description).toBe(
      "Review: You can send another message while background work continues.",
    );
  });

  const at = "2026-12-20T10:00:00.000Z";
  const failed = (tabId: string, activityAt = at) =>
    environment({
      unreadReason: "agent_failed",
      lastActivityAt: activityAt,
      unreadSessionEntries: [
        { sessionKey: `env-env-1:${tabId}`, reason: "agent_failed", activityAt },
      ],
    });
  const layout = () =>
    appCommandStore(paneLayoutStore)
      .getState()
      .finishHydration("env-1", {
        root: {
          kind: "leaf",
          id: "pane",
          activeTabId: "other",
          tabs: [
            { type: "plain", id: "other" },
            {
              type: "agent-native",
              id: "worker",
              displayTitle: "Fix the login",
              nativeAgentData: { environmentId: "env-1", platform: "codex" },
            },
          ],
        },
        activePaneId: "pane",
        containerId: null,
      });

  test("a failure names the tab it happened in, as the tab strip does", () => {
    layout();
    showEnvironmentUnreadToast(failed("worker"));
    expect(lastToast().title).toBe("Agent failed");
    expect(lastToast().options.description).toBe(
      "Review: “Codex 2 · Fix the login” stopped on an error. Open that tab to see it.",
    );
  });

  test("a failure in a tab it cannot name, a build's and an unattributed one still say so", () => {
    showEnvironmentUnreadToast(failed("elsewhere"));
    expect(lastToast()).toMatchObject({
      title: "Agent failed",
      options: { description: "Review: The agent stopped on an error. Open its tab to see it." },
    });
    const wide = (id: string, source?: "build-pipeline") =>
      environment({
        id,
        unreadReason: "agent_failed",
        unreadEnvironmentReason: "agent_failed",
        unreadEnvironmentFailureAt: at,
        ...(source ? { unreadEnvironmentFailureSource: source } : {}),
      });
    showEnvironmentUnreadToast(wide("env-2", "build-pipeline"));
    expect(lastToast().title).toBe("Build failed");
    showEnvironmentUnreadToast(wide("env-3"));
    expect(lastToast().title).toBe("Failed");
  });

  test("a failure is told once, and a later one again", () => {
    showEnvironmentUnreadToast(failed("worker"));
    showEnvironmentUnreadToast(failed("worker"));
    expect(mockToast).toHaveBeenCalledTimes(1);
    showEnvironmentUnreadToast(failed("worker", "2026-12-20T11:00:00.000Z"));
    expect(mockToast).toHaveBeenCalledTimes(2);
    // Another environment's failure is its own, and what is remembered is bounded.
    for (let index = 0; index < SHOWN_FAILURE_LIMIT + 5; index++)
      showEnvironmentUnreadToast({ ...failed("worker"), id: `other-${index}` });
    expect(Object.keys(useShownFailureStore.getState().shown)).toHaveLength(SHOWN_FAILURE_LIMIT);
  });

  test("a newer failure in a review's session is not told as an older tab's", () => {
    layout();
    const later = "2026-12-20T11:00:00.000Z";
    const both = failed("worker");
    both.lastActivityAt = later;
    both.unreadSessionEntries!.push({
      sessionKey: "multi-review:review-1:interactive",
      reason: "agent_failed",
      activityAt: later,
    });
    showEnvironmentUnreadToast(both);
    expect(lastToast()).toMatchObject({
      title: "Failed",
      options: { description: "Review: Something here stopped on an error." },
    });
  });

  test("a closed tab is said to be closed, and opening does not say otherwise after it", () => {
    const shown = failed("gone");
    showFailedTabClosedToast(shown, [{ tabId: "gone", at }], at, appCommandScope());
    expect(lastToast()).toMatchObject({
      title: "Agent failed",
      options: {
        id: "environment-unread:env-1",
        description: "Review: The tab that failed was closed.",
      },
    });
    showEnvironmentUnreadToast(shown);
    expect(mockToast).toHaveBeenCalledTimes(1);
  });

  test("shows the same amber bell as the environment list", () => {
    showEnvironmentUnreadToast(environment({ unreadReason: "agent_finished" }));

    const { container } = render(lastToast().options.icon);
    const icon = container.querySelector("svg");
    expect(icon?.classList.contains("text-amber-400")).toBe(true);
    expect(icon?.classList.contains("fill-amber-400/20")).toBe(true);
  });

  test("labels the hidden project home the way the sidebar does", () => {
    showEnvironmentUnreadToast(
      environment({ name: "project-home", projectHome: true, unreadReason: "agent_waiting" }),
    );

    expect(lastToast().options.description).toStartWith("Project home: ");
  });

  test("falls back to generic copy for badges without a recorded reason", () => {
    showEnvironmentUnreadToast(environment());

    expect(lastToast().title).toBe("New activity");
  });
});

describe("unreadWords", () => {
  test("gives every reason its own title", () => {
    const titles = (
      [
        "agent_finished",
        "agent_failed",
        "agent_ready",
        "agent_waiting",
        "agent_question",
        "terminal_finished",
        "marked_unread",
      ] as const
    ).map((reason) => unreadWords(reason).title);
    expect(new Set(titles).size).toBe(titles.length);
    expect(titles).not.toContain(unreadWords(undefined).title);
  });

  test("no row line repeats what the bell says", () => {
    for (const reason of [
      "agent_failed",
      "agent_ready",
      "agent_waiting",
      "agent_question",
      "setup_approval",
      undefined,
    ] as const)
      expect(unreadWords(reason).line).not.toMatch(/unread/i);
  });
});
