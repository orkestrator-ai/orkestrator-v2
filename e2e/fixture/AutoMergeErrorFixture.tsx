import { useConfigStore } from "../../apps/web/src/stores/configStore";
import { useEffect, useState } from "react";
import { ActionBar } from "../../apps/web/src/components/layout/ActionBar";
import { TerminalProvider, useTerminalContext } from "../../apps/web/src/contexts/TerminalContext";
import { usePrMonitorStore } from "../../apps/web/src/stores/prMonitorStore";
import { useEnvironmentStore, useProjectStore, useUIStore } from "../../apps/web/src/stores";
import type { Environment } from "../../apps/web/src/types";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";
import { PULL_REQUEST_TITLES } from "./pull-request-titles";

const PROJECT_ID = "auto-merge-project";
const ENVIRONMENT_ID = "auto-merge-environment";

const MESSAGES = {
  short: "GitHub refused the merge",
  typical: "The pull request or merge effects changed; confirm the merge again",
  long: `GitHub refused the merge: ${"Required status check is expected and has not reported. ".repeat(30)}`,
};

const PR_URL = "https://github.com/fixture/project/pull/7";

/** What the tests before a merge do, as the backend stores it on the environment. */
const MERGE_CHECKS = {
  running: {
    status: "running",
    reason: "The affected tests are running.",
    tests: { done: 3, total: 12 },
  },
  waiting: {
    status: "running",
    reason: "An agent is working in the environment. The affected tests start once it is done.",
  },
  held: {
    status: "running",
    held: true,
    reason:
      "The workspace has changes that are not committed. Look at each change, and commit and push only those that belong in the pull request. Keep local setup files such as .env out of the commit, and save a copy of anything you still need before you undo it.",
    tests: { done: 3, total: 12 },
  },
} as const;

/** Times of today, so they show without a date; the screenshots fix the clock. */
function mergeCheck(key: string | null) {
  const check = MERGE_CHECKS[key as keyof typeof MERGE_CHECKS];
  if (!check) return undefined;
  return {
    prUrl: PR_URL,
    source: "merge-check",
    since: new Date(Date.now() - 12 * 60_000).toISOString(),
    ...check,
    ...("held" in check ? { retryAt: new Date(Date.now() + 5 * 60_000).toISOString() } : {}),
  } as const;
}

/** The toolbar renders without its background answers, which stay pending. */
function installFixture(
  message: string | undefined,
  hasMergeConflicts: boolean | null,
  autoMerge: boolean,
  prBaseBranch: string | null,
  branch: string | null,
  prTitle: string | undefined,
  check: string | null,
) {
  delete window.orkestrator;
  window.orkestrator = {
    listen: () => () => {},
    invoke: <T,>(command: string, args?: { url?: string }) => {
      if (command === "open_in_browser") document.body.dataset.openedUrl = args?.url;
      return new Promise<T>(() => {});
    },
  } as unknown as Window["orkestrator"];
  appCommandStore(useUIStore.def).setState({
    selectedProjectId: PROJECT_ID,
    selectedEnvironmentId: ENVIRONMENT_ID,
  });
  appCommandStore(useProjectStore.def).setState({
    projects: [
      {
        id: PROJECT_ID,
        name: "auto-merge-project",
        gitUrl: "",
        localPath: "/fixture/auto-merge-project",
        order: 0,
        addedAt: "2026-11-04T00:00:00.000Z",
      },
    ],
  });
  appCommandStore(useConfigStore.def).setState(({ config }) => ({
    config: {
      ...config,
      global: { ...config.global, ...(check ? { autoMergeRequireChecks: false } : {}) },
      repositories: {
        ...config.repositories,
        [PROJECT_ID]: { ...config.repositories[PROJECT_ID], prBaseBranch: "main" },
      },
    },
  }));
  appCommandStore(useEnvironmentStore.def).setState({
    environments: [
      {
        id: ENVIRONMENT_ID,
        projectId: PROJECT_ID,
        name: "auto-merge-environment",
        order: 0,
        environmentType: "local",
        status: "running",
        setupPhase: "ready",
        worktreePath: "/fixture/auto-merge-project/worktree",
        ...(branch ? { branch } : {}),
        prUrl: PR_URL,
        prState: "open",
        prBaseBranch,
        hasMergeConflicts,
        autoMerge,
        autoMergeError: message,
        prPipelineResult: mergeCheck(check),
        networkAccessMode: "restricted",
        createdAt: "2026-11-04T00:00:00.000Z",
      } as Environment,
    ],
  });
  if (prTitle || check) {
    appCommandStore(usePrMonitorStore.def).setState({
      syncStatus: "current",
      states: new Map([
        [
          ENVIRONMENT_ID,
          {
            environmentId: ENVIRONMENT_ID,
            mode: "normal",
            checkInProgress: false,
            consecutiveErrors: 0,
            lastCheckAt: "2026-11-04T00:00:00.000Z",
            prUrl: PR_URL,
            prState: "open",
            hasMergeConflicts,
            checkSummary: check ? { passed: 24, total: 24, pending: 0 } : null,
            ...(prTitle ? { prTitle } : {}),
          },
        ],
      ]),
    });
  }
  return true;
}

/**
 * `?message=short|typical|long|none` picks the failure, `?presentation=grid`
 * the phone toolbar, `?mergeable=yes|conflicts|checking` the PR's
 * mergeability and `?autoMerge=off` turns auto-merge off.
 * `?title=short|long` gives the PR monitor a title and `?branch=` names the
 * environment's branch; an opened link lands in `document.body.dataset.openedUrl`.
 * `?check=running|waiting|held` has the tests before a merge under way, with
 * every GitHub check passed and "Require checks to pass" off (`none`: no tests).
 * `?terminalControls` registers a stub tab factory to enable the toolbar buttons.
 * A `fixture:pr-base-branch` window event changes the PR's branch while open.
 */
export function AutoMergeErrorFixture() {
  const params = new URLSearchParams(window.location.search);
  const messageKey = params.get("message") ?? "typical";
  const message = messageKey === "none" ? undefined : MESSAGES[messageKey as keyof typeof MESSAGES];
  const mergeable = params.get("mergeable") ?? "yes";
  const hasMergeConflicts =
    mergeable === "conflicts" ? true : mergeable === "checking" ? null : false;
  useState(() =>
    installFixture(
      message,
      hasMergeConflicts,
      params.get("autoMerge") !== "off",
      params.has("unknownBase") ? null : (params.get("base") ?? "main"),
      params.get("branch"),
      PULL_REQUEST_TITLES[params.get("title") as keyof typeof PULL_REQUEST_TITLES],
      params.get("check"),
    ),
  );
  useEffect(() => {
    const changeBase = (event: Event) =>
      appCommandStore(useEnvironmentStore.def)
        .getState()
        .updateEnvironment(ENVIRONMENT_ID, { prBaseBranch: (event as CustomEvent<string>).detail });
    window.addEventListener("fixture:pr-base-branch", changeBase);
    return () => window.removeEventListener("fixture:pr-base-branch", changeBase);
  }, []);
  return (
    <TerminalProvider>
      <div className="h-screen bg-background text-foreground">
        {params.has("terminalControls") && <RegisterTabFactory />}
        <ActionBar presentation={params.get("presentation") === "grid" ? "grid" : "bar"} />
      </div>
    </TerminalProvider>
  );
}

function RegisterTabFactory() {
  const { setCreateTab } = useTerminalContext();
  useEffect(() => {
    setCreateTab(() => false);
    return () => setCreateTab(null);
  }, [setCreateTab]);
  return null;
}
