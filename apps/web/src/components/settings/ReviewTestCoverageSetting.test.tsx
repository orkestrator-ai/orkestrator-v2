import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import * as backend from "@/lib/backend";
import { configStore } from "@/stores/configStore";
import type { AppConfig, Project } from "@/types";
import { AccountMachineProvider } from "./account-machine";
import { GlobalSettings } from "./GlobalSettings";
import { RepositorySettings } from "./RepositorySettings";
import { MachineConfigProvider } from "./settings-config";

const initial = appCommandStore(configStore).getState().config;
let stored: AppConfig;

const project: Project = {
  id: "coverage-project",
  name: "Coverage project",
  gitUrl: "",
  localPath: "/fixture/project",
  order: 0,
  addedAt: "2026-12-22T00:00:00.000Z",
};

beforeEach(() => {
  stored = structuredClone(initial);
  spyOn(backend, "getConfig").mockImplementation(async () => stored);
  spyOn(backend, "getAgentModelCatalogCache").mockResolvedValue({ schemaVersion: 1 });
});
afterEach(() => {
  cleanup();
  mock.restore();
  appCommandStore(configStore).setState({ config: initial });
});

const choices = () => within(screen.getByRole("radiogroup", { name: "Test coverage" }));
const choice = (name: string) => choices().getByRole("radio", { name }) as HTMLInputElement;

test("app settings start on Strict, explain both modes and save Lenient", async () => {
  const save = spyOn(backend, "patchGlobalConfig").mockImplementation(
    async (patch) => (stored = { ...stored, global: { ...stored.global, ...patch } }),
  );
  renderInAppCommandScope(
    <AccountMachineProvider value={{ machine: null, name: "Local" }}>
      <MachineConfigProvider machine={null}>
        <GlobalSettings activeSection="review" />
      </MachineConfigProvider>
    </AccountMachineProvider>,
  );
  await screen.findByRole("radiogroup", { name: "Test coverage" });
  expect(choice("Strict").checked).toBe(true);
  expect(choices().getByText(/ask for tests of all changed behavior/)).toBeTruthy();
  expect(choices().getByText(/only when it would catch a realistic mistake/)).toBeTruthy();

  fireEvent.click(choice("Lenient"));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      { reviewTestCoverage: "lenient" },
      { unset: [], machine: null },
    ),
  );
  expect(choice("Lenient").checked).toBe(true);
});

function openProject(app: ReviewTestCoverageMode | undefined, own?: ReviewTestCoverageMode) {
  const config: AppConfig = {
    ...stored,
    global: { ...stored.global, reviewTestCoverage: app },
    repositories: {
      [project.id]: {
        defaultBranch: "main",
        prBaseBranch: "main",
        ...(own ? { reviewTestCoverage: own } : {}),
      },
    },
  };
  appCommandStore(configStore).setState({ config });
  const receipt = {
    installationId: "node",
    namespace: "ns",
    operation: {
      operationId: "op",
      revision: 2,
      state: "succeeded" as const,
      stage: "saved",
      actions: [],
    },
  };
  spyOn(backend, "getSettingsSave").mockResolvedValue(receipt);
  spyOn(backend, "getRepositoryConfig").mockResolvedValue(config.repositories[project.id]!);
  const save = spyOn(backend, "saveWorkspaceSettings").mockResolvedValue(receipt);
  renderInAppCommandScope(<RepositorySettings project={project} open onOpenChange={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "Review & tests" }));
  return save;
}

test.each([
  { app: undefined, label: "Strict" },
  { app: "lenient", label: "Lenient" },
] as const)("a project on the app default shows it is $label", ({ app, label }) => {
  openProject(app);
  expect(choice("Use app default").checked).toBe(true);
  expect(choices().getByText(new RegExp(`Currently ${label}\\.`))).toBeTruthy();
});

test.each([
  { own: undefined, pick: "Lenient", before: null, after: "lenient" },
  { own: "lenient", pick: "Use app default", before: "lenient", after: null },
] as const)("a project saves only its own choice: $pick", async ({ own, pick, before, after }) => {
  const save = openProject("strict", own);
  fireEvent.click(choice(pick));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(save.mock.calls[0]![0]).toMatchObject({
    targetId: project.id,
    changes: [{ field: "reviewTestCoverage", before, after }],
  });
});
