import { useConfigStore } from "../../apps/web/src/stores/configStore";
import { useEffect, useState } from "react";
import { ActionBar } from "../../apps/web/src/components/layout/ActionBar";
import { TerminalProvider, useTerminalContext } from "../../apps/web/src/contexts/TerminalContext";
import { useEnvironmentStore, useProjectStore, useUIStore } from "../../apps/web/src/stores";
import type { Environment } from "../../apps/web/src/types";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";

const PROJECT_ID = "auto-merge-project";
const ENVIRONMENT_ID = "auto-merge-environment";

const MESSAGES = {
  short: "GitHub refused the merge",
  typical: "The pull request or merge effects changed; confirm the merge again",
  long: `GitHub refused the merge: ${"Required status check is expected and has not reported. ".repeat(30)}`,
};

/** The toolbar renders without its background answers, which stay pending. */
function installFixture(
  message: string | undefined,
  hasMergeConflicts: boolean | null,
  autoMerge: boolean,
  prBaseBranch: string | null,
) {
  delete window.orkestrator;
  window.orkestrator = {
    listen: () => () => {},
    invoke: <T,>() => new Promise<T>(() => {}),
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
        prUrl: "https://github.com/fixture/project/pull/7",
        prState: "open",
        prBaseBranch,
        hasMergeConflicts,
        autoMerge,
        autoMergeError: message,
        networkAccessMode: "restricted",
        createdAt: "2026-11-04T00:00:00.000Z",
      } as Environment,
    ],
  });
  return true;
}

/**
 * `?message=short|typical|long|none` picks the failure, `?presentation=grid`
 * the phone toolbar, `?mergeable=yes|conflicts|checking` the PR's
 * mergeability and `?autoMerge=off` turns auto-merge off.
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
