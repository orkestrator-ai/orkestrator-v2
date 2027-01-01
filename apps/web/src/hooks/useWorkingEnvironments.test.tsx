import { afterEach, expect, test } from "bun:test";
import { act, cleanup, screen } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { EnvironmentItem } from "@/components/environments/EnvironmentItem";
import { DockerAvailabilityProvider } from "@/contexts/DockerAvailabilityContext";
import { environmentStore } from "@/stores";
import { agentActivityStore } from "@/stores/agentActivityStore";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import {
  claimSidebarAction,
  releaseSidebarAction,
  useSidebarActionStore,
} from "@/stores/sidebarActionStore";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { Environment } from "@/types";
import { useWorkingEnvironmentIds } from "./useWorkingEnvironments";

const initialEnvironments = appCommandStore(environmentStore).getState();
const initialActivity = appCommandStore(agentActivityStore).getState();
const initialBuilds = appCommandStore(buildPipelineStore).getState();

afterEach(() => {
  cleanup();
  appCommandStore(environmentStore).setState(initialEnvironments, true);
  appCommandStore(agentActivityStore).setState(initialActivity, true);
  appCommandStore(buildPipelineStore).setState(initialBuilds, true);
  useSidebarActionStore.setState({ pending: new Set() });
});

function environment(id: string, extra: Partial<Environment> = {}): Environment {
  return {
    id,
    projectId: "p",
    name: id,
    branch: id,
    containerId: null,
    environmentType: "local",
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-12-05T00:00:00Z",
    networkAccessMode: "restricted",
    order: 0,
    agentActivityState: "working",
    agentActivityUpdatedAt: "2026-12-05T00:00:00Z",
    ...extra,
  };
}

const container = { environmentType: "containerized" } as const;
const ENVIRONMENTS = [
  environment("working"),
  environment("idle", { agentActivityState: "idle" }),
  environment("waiting", { agentActivityState: "waiting" }),
  environment("finished", { agentActivityState: "idle", hasUnreadWork: true }),
  environment("building", { agentActivityState: "idle" }),
  environment("seen-working", { agentActivityState: "idle" }),
  environment("seen-idle"),
  environment("container", container),
  environment("stopped-container", { ...container, status: "stopped" }),
  environment("stopping-container", { ...container, status: "stopping" }),
  environment("deleting", { deletionRequestedAt: "2026-12-05T00:00:00Z" }),
  environment("deleting-here"),
  // A failed delete gives the row its marker back.
  environment("delete-failed", {
    deletionRequestedAt: "2026-12-05T00:00:00Z",
    deletionError: "cleanup refused",
  }),
];

let workingIds: ReadonlySet<string>;

function Rows() {
  const ids = useWorkingEnvironmentIds(ENVIRONMENTS);
  useLayoutEffect(() => {
    workingIds = ids;
  }, [ids]);
  return ENVIRONMENTS.map((entry) => (
    <div key={entry.id} data-testid="row" data-id={entry.id}>
      <EnvironmentItem
        environment={entry}
        isSelected={false}
        onSelect={() => undefined}
        onDelete={() => undefined}
        onStart={() => undefined}
        onStop={() => undefined}
        onRestart={() => undefined}
      />
    </div>
  ));
}

/** The rows whose ring turns, as drawn. */
function turningRows(): string[] {
  return screen
    .getAllByTestId("row")
    .filter((row) => row.querySelector(".environment-working-spinner"))
    .map((row) => row.dataset.id!)
    .sort();
}

function renderRows(docker: boolean) {
  appCommandStore(environmentStore).setState({ environments: ENVIRONMENTS });
  appCommandStore(environmentStore).getState().setDeleting("deleting-here", true);
  appCommandStore(buildPipelineStore).setState({
    activeBuildEnvironmentIds: new Set(["building"]),
  });
  appCommandStore(agentActivityStore).setState({
    containerStates: { "seen-working": "working", "seen-idle": "idle" },
    containerStateUpdatedAt: {
      "seen-working": "2026-12-05T01:00:00Z",
      "seen-idle": "2026-12-05T01:00:00Z",
    },
  });
  renderInAppCommandScope(
    <DockerAvailabilityProvider available={docker}>
      <Rows />
    </DockerAvailabilityProvider>,
  );
}

for (const docker of [true, false]) {
  test(`the working environments are the rows whose ring turns (Docker available: ${docker})`, () => {
    renderRows(docker);
    expect([...workingIds]).toEqual(turningRows());
    expect([...workingIds]).toEqual([
      "building",
      ...(docker ? ["container"] : []),
      "delete-failed",
      "seen-working",
      "working",
    ]);
  });
}

test("the set follows activity, and keeps its identity while nothing starts or stops", () => {
  renderRows(true);
  const before = workingIds;
  const report = (id: string, state: "working" | "idle", time: string) =>
    act(() => {
      appCommandStore(agentActivityStore).setState((current) => ({
        containerStates: { ...current.containerStates, [id]: state },
        containerStateUpdatedAt: { ...current.containerStateUpdatedAt, [id]: time },
      }));
    });
  report("seen-working", "working", "2026-12-05T02:00:00Z");
  expect(workingIds).toBe(before);
  report("seen-working", "idle", "2026-12-05T03:00:00Z");
  expect(workingIds.has("seen-working")).toBe(false);
  expect([...workingIds]).toEqual(turningRows());
  report("seen-idle", "working", "2026-12-05T04:00:00Z");
  expect(workingIds.has("seen-idle")).toBe(true);
  expect([...workingIds]).toEqual(turningRows());
});

test("an action in flight takes its environment out of the set while its row shows a spinner", () => {
  renderRows(true);
  const ids = [...workingIds];
  expect(ids).toContain("working");

  act(() => void claimSidebarAction("working"));
  expect([...workingIds]).toEqual(ids.filter((id) => id !== "working"));
  expect([...workingIds]).toEqual(turningRows());
  act(() => releaseSidebarAction("working"));
  expect([...workingIds]).toEqual(ids);
  expect([...workingIds]).toEqual(turningRows());

  // One on an environment that was not working changes nothing.
  const released = workingIds;
  act(() => void claimSidebarAction("idle"));
  expect(workingIds).toBe(released);
  expect([...workingIds]).toEqual(turningRows());
});
