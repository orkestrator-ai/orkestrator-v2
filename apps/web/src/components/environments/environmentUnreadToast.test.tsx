import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, test } from "bun:test";
import type { ReactElement, ReactNode } from "react";
import type { Environment } from "@/types";
import { mockToast, resetSonnerMocks } from "../../../../../tests/mocks/sonner";
import { unreadWords } from "@/lib/attention-words";
import { appCommandScope } from "@/lib/node-scope-slots";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { sessionStore } from "@/stores/sessionStore";
import { SHOWN_FAILURE_LIMIT, useShownFailureStore } from "@/stores/shownFailureStore";
import { appCommandStore } from "@/test/app-command-store";
import { localEnvironmentRowFacts } from "./environment-row-facts";
import { environmentRowModel } from "./environment-row-model";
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

type ToastOptions = { id: string; description: ReactNode; icon: ReactElement; position: string };

function lastToast(): { title: unknown; options: ToastOptions } {
  const call = mockToast.mock.calls.at(-1);
  if (!call) throw new Error("toast was not shown");
  return { title: call[0], options: call[1] as ToastOptions };
}

/** The message as it reads on screen, kept up to date while it shows. */
const description = () => render(<p>{lastToast().options.description}</p>).container;

afterEach(() => {
  cleanup();
  resetSonnerMocks();
  useShownFailureStore.setState({ shown: {} });
  useShownFailureStore.persist.clearStorage();
  appCommandStore(paneLayoutStore).setState(appCommandStore(paneLayoutStore).getInitialState());
  appCommandStore(nativeAgentProjectionStore).setState({ projections: new Map() });
  appCommandStore(sessionStore).setState({ sessions: new Map() });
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
    expect(description().textContent).toBe(
      "Review: “Codex 2 · Fix the login” stopped on an error. Open that tab to see it.",
    );
  });

  const title = (text: string) =>
    act(() =>
      appCommandStore(nativeAgentProjectionStore).setState({
        projections: new Map([["env-env-1:worker", { title: text } as never]]),
      }),
    );

  test("the name follows the tab strip once the conversation's title has loaded", () => {
    layout();
    showEnvironmentUnreadToast(failed("worker"));
    const shown = description();
    expect(shown.textContent).toContain("“Codex 2 · Fix the login”");
    title("Reply with a greeting");
    expect(shown.textContent).toContain("“Codex 2 · Reply with a greeting”");
  });

  test("a tab the user named goes by that name", () => {
    layout();
    title("Reply with a greeting");
    appCommandStore(sessionStore).setState({
      sessions: new Map([["session", { tabId: "worker", name: "Login work" } as never]]),
    });
    showEnvironmentUnreadToast(failed("worker"));
    expect(description().textContent).toContain("“Codex 2 · Login work”");
  });

  test("a tab or a build that is already open is not said to need opening", () => {
    layout();
    showEnvironmentUnreadToast(failed("worker"));
    const shown = description();
    expect(shown.textContent).toEndWith("Open that tab to see it.");
    act(() => appCommandStore(paneLayoutStore).getState().setActiveTab("pane", "worker", "env-1"));
    expect(shown.textContent).toBe("Review: “Codex 2 · Fix the login” stopped on an error.");

    cleanup();
    appCommandStore(paneLayoutStore)
      .getState()
      .finishHydration("env-build", {
        root: {
          kind: "leaf",
          id: "pane",
          activeTabId: "build",
          tabs: [{ type: "claude-build", id: "build" }],
        },
        activePaneId: "pane",
        containerId: null,
      });
    showEnvironmentUnreadToast(
      environment({
        id: "env-build",
        unreadReason: "agent_failed",
        unreadEnvironmentReason: "agent_failed",
        unreadEnvironmentFailureAt: at,
        unreadEnvironmentFailureSource: "build-pipeline",
        unreadEnvironmentFailureReason: "step-verify",
      }),
    );
    expect(lastToast().title).toBe("Build failed in the Verify step");
    expect(description().textContent).toBe("Review: The build stopped on an error.");
  });

  test("work an update cut off is said to be unfinished, not failed", () => {
    layout();
    const shown = failed("worker");
    shown.unreadSessionEntries![0]!.failureReason = "interrupted-update";
    showEnvironmentUnreadToast(shown);
    expect(lastToast().title).toBe("Interrupted by an app update");
    expect(description().textContent).toBe(
      "Review: “Codex 2 · Fix the login” was cut off before it finished, so its work may be incomplete. Open that tab to continue it.",
    );
    // A review's own session has no tab, and keeps its reason all the same.
    shown.id = "env-2";
    shown.unreadSessionEntries![0]!.sessionKey = "multi-review:review-1:interactive";
    showEnvironmentUnreadToast(shown);
    expect(lastToast().title).toBe("Interrupted by an app update");
  });

  test("a failure in a tab it cannot name, a build's and an unattributed one still say so", () => {
    showEnvironmentUnreadToast(failed("elsewhere"));
    expect(lastToast().title).toBe("Agent failed");
    expect(description().textContent).toBe(
      "Review: The agent stopped on an error. Open its tab to see it.",
    );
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
    expect(lastToast().title).toBe("Failed");
    expect(description().textContent).toBe("Review: Something here stopped on an error.");
  });

  test("the message and the environment's row tell the same newest failure", () => {
    const later = "2026-12-20T11:00:00.000Z";
    const shown = failed("worker");
    Object.assign(shown, {
      status: "running",
      unreadEnvironmentReason: "agent_failed",
      unreadEnvironmentFailureAt: at,
      unreadEnvironmentFailureSource: "build-pipeline",
    });
    shown.unreadSessionEntries!.push({
      sessionKey: "multi-review:review-1:interactive",
      reason: "agent_failed",
      activityAt: later,
      failureReason: "interrupted-update",
    });
    showEnvironmentUnreadToast(shown);
    const row = environmentRowModel(
      localEnvironmentRowFacts(shown, {
        deleting: false,
        deletionRetryable: false,
        activity: "idle",
        running: true,
        buildPipeline: true,
        prMergeState: null,
        machine: null,
        dockerAvailable: true,
        localCheckoutAvailable: true,
      }),
    );
    expect(lastToast().title).toBe("Interrupted by an app update");
    expect(row.attention?.text).toBe("Interrupted by an app update");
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

  test("a closed tab whose work was cut off is not said to have failed", () => {
    const cutOff = (tabId: string) => ({ tabId, at, reason: "interrupted-update" }) as const;
    const said = (...failures: Parameters<typeof showFailedTabClosedToast>[1]) => {
      showFailedTabClosedToast(failed("gone"), failures, at, appCommandScope());
      return [lastToast().title, lastToast().options.description];
    };
    expect(said(cutOff("one"))).toEqual([
      "Interrupted by an app update",
      "Review: The tab whose work was cut off was closed.",
    ]);
    expect(said(cutOff("one"), cutOff("two"))[1]).toBe(
      "Review: The tabs whose work was cut off were closed.",
    );
    expect(said(cutOff("one"), { tabId: "two", at })[1]).toBe(
      "Review: The tabs where work failed or was cut off were closed.",
    );
    expect(said({ tabId: "one", at }, { tabId: "two", at })[1]).toBe(
      "Review: The tabs that failed were closed.",
    );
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
