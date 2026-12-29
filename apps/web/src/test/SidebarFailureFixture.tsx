import { useRef } from "react";
import { Toaster } from "@/components/ui/sonner";
import { useRequestedErrorView } from "@/hooks/useRequestedErrorView";
import { useUnreadEnvironmentSync } from "@/hooks/useUnreadEnvironmentSync";
import { useRenderedUnreadResult } from "@/lib/unread-result-view";
import { createSessionKey } from "@/lib/utils";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { paneLayoutStore, usePaneLayoutStore } from "@/stores/paneLayoutStore";
import { uiStore, useUIStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import type { Environment } from "@/types";
import type { PaneLeaf } from "@/types/paneLayout";

/**
 * `?unread-failure=<kind>` of the sidebar fixture: `p-env-1` failed while
 * another environment was open. `tab`: one of its tabs failed and is still
 * there. `open`: it is the open tab. `interrupted`: an app update cut it off.
 * `closed`: that tab was closed since. `build`: its build failed.
 */
const ENVIRONMENT = "p-env-1";
const FAILED_TAB = "failed-tab";
const FAILED_AT = "2026-10-28T15:00:00.000Z";
const FAILED_KEY = createSessionKey(ENVIRONMENT, FAILED_TAB);
const FAILED_READ = { activityAt: FAILED_AT, sessionId: "failed-session" };
const PIPELINE = "pipeline-1";

export function failureFields(kind: string): Partial<Environment> {
  return {
    status: "running",
    // With a checkout, so selecting it starts nothing.
    worktreePath: "/worktrees/checkout-page",
    name: kind === "build" ? "nightly-build" : "checkout-page",
    lastActivityAt: FAILED_AT,
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    ...(kind === "build"
      ? {
          unreadEnvironmentReason: "agent_failed" as const,
          unreadEnvironmentFailureAt: FAILED_AT,
          unreadEnvironmentFailureSource: "build-pipeline" as const,
        }
      : {
          unreadSessionKeys: [FAILED_KEY],
          unreadSessionEntries: [
            {
              sessionKey: FAILED_KEY,
              reason: "agent_failed" as const,
              activityAt: FAILED_AT,
              ...(kind === "interrupted" ? { failureReason: "interrupted-update" } : {}),
            },
          ],
        }),
  };
}

function layout(kind: string): PaneLeaf {
  return {
    kind: "leaf",
    id: "failure-pane",
    activeTabId: kind === "open" ? FAILED_TAB : "sibling-tab",
    tabs: [
      ...(kind === "open" ? [] : [{ id: "sibling-tab", type: "plain" as const }]),
      ...(kind !== "closed" && kind !== "build"
        ? [
            {
              id: FAILED_TAB,
              type: "agent-native" as const,
              displayTitle: "Rework the checkout form",
              nativeAgentData: { environmentId: ENVIRONMENT, platform: "claude" as const },
            },
          ]
        : []),
    ],
  };
}

export function installFailure(kind: string): void {
  appCommandStore(paneLayoutStore)
    .getState()
    .finishHydration(ENVIRONMENT, {
      activePaneId: "failure-pane",
      containerId: null,
      root: layout(kind),
    });
  if (kind === "build") {
    const pipeline = buildPipelineFixture({
      id: PIPELINE,
      projectId: "p",
      environmentId: ENVIRONMENT,
      phase: "failed",
      createdAt: FAILED_AT,
    });
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map([[PIPELINE, pipeline]]) });
  }
  appCommandStore(uiStore).getState().selectProjectAndEnvironment("p", "p-env-2");
}

/** The owning machine's answers to what the click and "Mark as read" ask of it. */
export function answerFailureCommand(
  kind: string,
  target: Environment,
  command: string,
  args: Record<string, unknown> = {},
): { result: unknown } | null {
  if (command === "get_environment") return { result: { ...target } };
  if (command === "get_pane_layout")
    return {
      result: {
        version: 1,
        environmentId: ENVIRONMENT,
        activePaneId: "failure-pane",
        root: layout(kind),
      },
    };
  if (command !== "set_environment_unread") return null;
  if (args.expectedLastActivityAt === target.lastActivityAt) {
    const keys = args.sessionKeys as string[] | undefined;
    if (!target.unreadSessionKeys || keys?.includes(FAILED_KEY))
      Object.assign(target, {
        hasUnreadWork: false,
        unreadReason: undefined,
        unreadEnvironmentReason: undefined,
        unreadEnvironmentFailureAt: undefined,
        unreadEnvironmentFailureSource: undefined,
        unreadSessionKeys: undefined,
        unreadSessionEntries: undefined,
        unreadRevision: 1,
      });
  }
  return { result: { ...target } };
}

/** The failed tab's transcript, left scrolled to its start, with the error at its end. */
function FailedTranscript() {
  const scroller = useRef<HTMLDivElement>(null);
  useRequestedErrorView({
    environmentId: ENVIRONMENT,
    tabId: FAILED_TAB,
    ready: true,
    showLatest: () => scroller.current?.scrollTo({ top: scroller.current.scrollHeight }),
  });
  useRenderedUnreadResult(FAILED_KEY, FAILED_READ);
  return (
    <div ref={scroller} className="max-h-32 overflow-auto rounded border border-border p-2">
      <p>Rework the checkout form</p>
      <div aria-hidden="true" className="h-72" />
      <p role="alert" className="text-destructive">
        The model refused this turn.
      </p>
    </div>
  );
}

export function UnreadFailureWorkspace() {
  const selected = useUIStore((state) => state.selectedEnvironmentId);
  const activeTabId = usePaneLayoutStore((state) => state.getActivePane(ENVIRONMENT)?.activeTabId);
  useUnreadEnvironmentSync();
  return (
    <>
      <section aria-label="Selected tab" className="m-2 rounded border border-border p-2">
        {selected !== ENVIRONMENT ? (
          <p>Another environment</p>
        ) : activeTabId === FAILED_TAB ? (
          <FailedTranscript />
        ) : activeTabId === `build-${PIPELINE}` ? (
          <p>Failed build</p>
        ) : (
          <p>Sibling tab</p>
        )}
      </section>
      <Toaster />
    </>
  );
}
