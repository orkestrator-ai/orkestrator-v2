import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { HostTask } from "@orkestrator/protocol/host-maintenance";
import { hostMaintenanceSnapshotFixture } from "@orkestrator/protocol/testing/host-maintenance-fixtures";
import { expectDomAbsent } from "../../../../../tests/bounded-test-diagnostics";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";
import type { OpenCodeProviderAuthSnapshot } from "@orkestrator/protocol/opencode-provider-auth";
import * as backend from "@/lib/backend";
import * as coordinatedPoll from "@/lib/coordinated-poll";
import { configStore } from "@/stores/configStore";
import { AccountMachineProvider } from "./account-machine";
import { MachineConfigProvider } from "./settings-config";
import { AUTO_SAVE_DEBOUNCE_MS, GlobalSettings } from "./GlobalSettings";
import type { GlobalSettingsSection } from "@/lib/settings-navigation";
import { appCommandStore } from "@/test/app-command-store";

const initial = appCommandStore(configStore).getState().config;
let selected = structuredClone(initial);
let autoSaveClock: ReturnType<typeof installControlledTimeout>;
/** Fires the armed auto-save debounce instead of sleeping past it. */
async function fireAutoSave() {
  await waitFor(() => expect(autoSaveClock.pendingCount()).toBe(1));
  await act(async () => {
    autoSaveClock.advance();
    await Promise.resolve();
  });
}
/**
 * A switch is saved at once, without the typing debounce (ui-performance
 * 2006, FB-10a): it arms no debounced timer, only an immediate one.
 */
async function letSwitchSave() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(autoSaveClock.pendingCount()).toBe(0);
}
beforeEach(() => {
  autoSaveClock = installControlledTimeout(AUTO_SAVE_DEBOUNCE_MS, {
    label: "GlobalSettings auto-save debounce",
  });
  selected = structuredClone(initial);
  selected.global.useHostGitHubCredentials = false;
  selected.global.allowedDomains = ["selected.test"];
  spyOn(backend, "getConfig").mockImplementation(async (target) =>
    target === undefined ? initial : selected,
  );
  spyOn(backend, "getAgentModelCatalogCache").mockResolvedValue({ schemaVersion: 1 });
  spyOn(backend, "getLogDirectory").mockResolvedValue("/selected/logs");
});
afterEach(() => {
  cleanup();
  autoSaveClock.restore();
  mock.restore();
  appCommandStore(configStore).setState({ config: initial });
});
function settings(section: GlobalSettingsSection, machine: string | null = "other") {
  return (
    <AccountMachineProvider value={{ machine, name: "Selected" }}>
      <MachineConfigProvider machine={machine}>
        <GlobalSettings activeSection={section} />
      </MachineConfigProvider>
    </AccountMachineProvider>
  );
}
function mount(section: GlobalSettingsSection, machine: string | null = "other") {
  return renderInAppCommandScope(settings(section, machine));
}
// The command node itself is this window's own machine (the window's suites).
for (const machine of ["other"]) {
  test(`${machine} autosave, credential writes and GitHub progress reads carry the selected target`, async () => {
    const save = spyOn(backend, "patchGlobalConfig").mockImplementation(
      async (patch) => (selected = { ...selected, global: { ...selected.global, ...patch } }),
    );
    const token = spyOn(backend, "setGitHubToken").mockResolvedValue(selected);
    const status = spyOn(backend, "getGithubDelivery").mockResolvedValue({
      installationId: "owner",
      operation: null,
    });
    spyOn(backend, "getGitHubCliStatus").mockResolvedValue({
      installed: false,
      authenticated: false,
      canSignIn: false,
    } as never);
    mount("general", machine);
    const path = await screen.findByLabelText("Default projects folder");
    fireEvent.change(path, { target: { value: "/selected/projects" } });
    await fireAutoSave();
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        { defaultProjectsDirectory: "/selected/projects" },
        { unset: [], machine },
      ),
    );
    cleanup();
    mount("version-control", machine);
    const requireChecks = await screen.findByRole("switch", {
      name: "Require checks to pass before auto-merge",
    });
    expect(requireChecks.getAttribute("aria-checked")).toBe("true");
    // The text says what decides on and off, and that coordinators follow it.
    const text = document.body.textContent;
    expect(text).toContain("On: every GitHub check has to pass before Auto-merge or a coordinator");
    expect(text).toContain("Off: the build pipeline's or Multi Review's own results decide");
    fireEvent.click(requireChecks);
    await letSwitchSave();
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ autoMergeRequireChecks: false }),
        { unset: [], machine },
      ),
    );
    const field = screen.getByLabelText("GitHub token");
    fireEvent.change(field, { target: { value: "fixture-token" } });
    fireEvent.blur(field);
    await waitFor(() => expect(token).toHaveBeenCalledWith("fixture-token", machine));
    fireEvent.click(screen.getByRole("switch", { name: "Use host GitHub CLI credentials" }));
    await waitFor(() => expect(status).toHaveBeenCalledWith(0, machine));
  });
}

test("home access defaults on, saves only to the selected machine and survives reopening", async () => {
  const save = spyOn(backend, "patchGlobalConfig").mockImplementation(
    async (patch) => (selected = { ...selected, global: { ...selected.global, ...patch } }),
  );
  const name = "Orkestrator home folder access";
  mount("coordinator");
  const toggle = await screen.findByRole("switch", { name });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText(/Access is read-only/)).toBeDefined();
  fireEvent.click(toggle);
  await letSwitchSave();
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      { orkestratorHomeAccess: false },
      { unset: [], machine: "other" },
    ),
  );
  cleanup();
  mount("coordinator");
  expect((await screen.findByRole("switch", { name })).getAttribute("aria-checked")).toBe("false");
  cleanup();
  mount("coordinator", null);
  expect((await screen.findByRole("switch", { name })).getAttribute("aria-checked")).toBe("true");
});

const openCodeProvider = (id: string, label: string, signedIn = false) => ({
  id,
  label,
  connected: signedIn,
  storedLogin: signedIn,
  allowed: false,
  methods: [{ index: 0, type: "api" as const, label: "API key", prompts: [] }],
});
function selectOpenCodeModel(model: string) {
  selected.global.agentSettings = {
    ...selected.global.agentSettings,
    platforms: { ...selected.global.agentSettings?.platforms, opencode: { model } },
  };
}

test("the default model's provider is named, led to and signed in on the selected machine", async () => {
  selected.global.openCodeModelProviders = ["anthropic"];
  selectOpenCodeModel("opencode-go/beam");
  let signedIn = false;
  const list = spyOn(backend, "listOpenCodeProviderAuth").mockImplementation(async () => ({
    providers: [
      openCodeProvider("opencode", "OpenCode"),
      openCodeProvider("opencode-go", "OpenCode Go", signedIn),
    ],
  }));
  const save = spyOn(backend, "setOpenCodeProviderApiKey").mockImplementation(async () => {
    signedIn = true;
  });
  const patch = spyOn(backend, "patchGlobalConfig");
  mount("opencode");

  const row = await screen.findByRole("listitem", { name: "OpenCode Go" });
  expect(row.textContent).toContain("The default model, opencode-go/beam, needs this provider.");
  const signIn = within(row).getByRole("button", { name: "Sign in" });
  fireEvent.click(await screen.findByRole("button", { name: "Sign in to OpenCode Go" }));
  expect(document.activeElement).toBe(signIn);

  fireEvent.click(signIn);
  fireEvent.change(within(row).getByLabelText("OpenCode Go API key"), {
    target: { value: "fixture-key" },
  });
  fireEvent.click(within(row).getByRole("button", { name: "Save key" }));
  await within(row).findByText("Signed in");
  expect(save).toHaveBeenCalledWith("opencode-go", "fixture-key", {}, "other");
  expect(list.mock.calls.every(([machine]) => machine === "other")).toBe(true);
  // The reason is gone, and which providers' models are offered was not touched.
  expectDomAbsent(screen.queryByText(/needs this provider/));
  expectDomAbsent(screen.queryByRole("button", { name: "Sign in to OpenCode Go" }));
  expect(patch).not.toHaveBeenCalled();
});

test("coming back to OpenCode offers no sign-in link until its row is listed again", async () => {
  selectOpenCodeModel("opencode-go/beam");
  const snapshot = { providers: [openCodeProvider("opencode-go", "OpenCode Go")] };
  const reads: Array<ReturnType<typeof Promise.withResolvers<typeof snapshot>>> = [];
  spyOn(backend, "listOpenCodeProviderAuth").mockImplementation(() => {
    const read = Promise.withResolvers<typeof snapshot>();
    reads.push(read);
    return read.promise;
  });
  const link = () => screen.queryByRole("button", { name: "Sign in to OpenCode Go" });
  const view = mount("opencode");
  await waitFor(() => expect(reads).toHaveLength(1));
  await act(async () => reads[0]!.resolve(snapshot));
  expect(link()).toBeTruthy();

  const reopen = async () => {
    const before = reads.length;
    view.rerender(settings("network"));
    await screen.findByRole("button", { name: "Test DNS" });
    view.rerender(settings("opencode"));
    await waitFor(() => expect(reads).toHaveLength(before + 1));
  };
  await reopen();
  // Still loading, then failed: the plain warning stays, without a dead link.
  expectDomAbsent(link());
  await act(async () => reads[1]!.reject(new Error("not ready")));
  await screen.findByText("not ready");
  expect(screen.getByText(/opencode-go\/beam is not in the current catalog/)).toBeTruthy();
  expectDomAbsent(link());

  await reopen();
  await act(async () => reads[2]!.resolve(snapshot));
  fireEvent.click(link()!);
  const row = screen.getByRole("listitem", { name: "OpenCode Go" });
  expect(document.activeElement).toBe(within(row).getByRole("button", { name: "Sign in" }));
});

test("a slow provider list of the machine left behind never replaces the selected one's", async () => {
  selectOpenCodeModel("opencode-go/beam");
  const slow = Promise.withResolvers<OpenCodeProviderAuthSnapshot>();
  const list = spyOn(backend, "listOpenCodeProviderAuth").mockImplementation(async (machine) =>
    machine === "slow"
      ? slow.promise
      : { providers: [openCodeProvider("opencode-go", "OpenCode Go")] },
  );
  // The Settings window remounts the whole page per machine. Here the page stays
  // mounted, so the section itself has to keep the two machines apart.
  const section = (machine: string) => (
    <AccountMachineProvider value={{ machine, name: "Selected" }}>
      <MachineConfigProvider machine={null}>
        <GlobalSettings activeSection="opencode" />
      </MachineConfigProvider>
    </AccountMachineProvider>
  );
  appCommandStore(configStore).setState({ config: selected });
  const view = renderInAppCommandScope(section("slow"));
  await waitFor(() => expect(list).toHaveBeenCalledWith("slow"));
  view.rerender(section("other"));
  await screen.findByRole("button", { name: "Sign in to OpenCode Go" });
  await act(async () =>
    slow.resolve({ providers: [openCodeProvider("opencode-go", "OpenCode Go", true)] }),
  );
  const row = screen.getByRole("listitem", { name: "OpenCode Go" });
  expect(row.textContent).toContain("Not signed in");
  expect(row.textContent).toContain("The default model, opencode-go/beam, needs this provider.");
  expect(screen.getByRole("button", { name: "Sign in to OpenCode Go" })).toBeTruthy();
});

test("remote DNS tests use the selected machine", async () => {
  const testDNS = spyOn(backend, "testDomainResolution").mockResolvedValue([]);
  mount("network");
  fireEvent.click(await screen.findByRole("button", { name: "Test DNS" }));
  await waitFor(() => expect(testDNS).toHaveBeenCalledWith(["selected.test"], "other"));
});

for (const machine of ["other"]) {
  test(`${machine} Debug probes its version, statistics and cleanup without revealing leaf files`, async () => {
    const version = spyOn(backend, "getAppVersion").mockImplementation(async (target) =>
      target === machine ? "2.28.0" : "1.0.0",
    );
    const stats = {
      fileCount: 2,
      totalBytes: 100,
      oldestFile: null,
      newestFile: null,
      retentionDays: 7,
    } as never;
    const read = spyOn(backend, "getLogStorageStats").mockResolvedValue(stats);
    const cleanupLogs = spyOn(backend, "cleanupLogs").mockResolvedValue(stats);
    mount("debug", machine);
    await screen.findByText("2.28.0");
    expect(version).toHaveBeenCalledWith(machine);
    expect(read).toHaveBeenCalledWith(machine);
    expect(
      (screen.getByRole("button", { name: "/selected/logs" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Clean up logs" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete logs" }));
    await waitFor(() => expect(cleanupLogs).toHaveBeenCalledWith(machine));
  });
}

test("Debug says the event log is always kept, with its size apart from what cleaning removes", async () => {
  spyOn(backend, "getAppVersion").mockResolvedValue("2.28.0");
  spyOn(backend, "getLogStorageStats").mockResolvedValue({
    fileCount: 2,
    totalBytes: 100,
    essentialBytes: 2048,
    essentialFileCount: 1,
  } as never);
  mount("debug");
  await screen.findByText(/always kept, even with this off/);
  expect(
    screen.getByText(/holds no prompts, paths or file contents, and has a fixed 4 MiB size limit/),
  ).toBeTruthy();
  await screen.findByText("Event log, not removed by clean up: 2 KB");
});

test("a backend older than the event log shows no line for it", async () => {
  spyOn(backend, "getAppVersion").mockResolvedValue("2.28.0");
  spyOn(backend, "getLogStorageStats").mockResolvedValue({
    fileCount: 2,
    totalBytes: 100,
  } as never);
  mount("debug");
  await screen.findByText(/across 2 files/);
  expectDomAbsent(screen.queryByText(/not removed by clean up/));
});

test("a different selected backend never changes this window's web server", async () => {
  const save = spyOn(backend, "patchGlobalConfig").mockImplementation(
    async (patch) => (selected = { ...selected, global: { ...selected.global, ...patch } }),
  );
  const enable = spyOn(backend, "setWebClientEnabled");
  spyOn(backend, "getWebClientStatus").mockResolvedValue({
    enabled: true,
    running: false,
    url: null,
    error: null,
    resetAvailable: false,
  });
  spyOn(backend, "getGatewayTokenSettings").mockResolvedValue({
    token: "",
    editable: false,
    source: "environment",
  } as never);
  mount("web-client");
  fireEvent.click(await screen.findByRole("switch", { name: "Allow web access" }));
  await letSwitchSave();
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith({ webClientEnabled: false }, { unset: [], machine: "other" }),
  );
  expect(enable).not.toHaveBeenCalled();
});

for (const machine of ["leaf", "other", null]) {
  test(`Auto-steer can be changed with ${machine ?? "command node"} selected`, async () => {
    const save = spyOn(backend, "patchGlobalConfig").mockImplementation(
      async (patch) => (selected = { ...selected, global: { ...selected.global, ...patch } }),
    );
    mount("general", machine);
    fireEvent.click(await screen.findByRole("switch", { name: "Auto-steer" }));
    await letSwitchSave();
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({ autoSteer: true }, { unset: [], machine }),
    );
  });
}

test("resuming at a usage limit's reset is saved from General", async () => {
  const save = spyOn(backend, "patchGlobalConfig").mockImplementation(
    async (patch) => (selected = { ...selected, global: { ...selected.global, ...patch } }),
  );
  mount("general", null);
  const name = "Resume work when a usage limit resets";
  const toggle = await screen.findByRole("switch", { name });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(toggle);
  await letSwitchSave();
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith({ usageLimitAutoResume: true }, { unset: [], machine: null }),
  );
});

for (const inherited of [false, true]) {
  test(`a direct leaf window adopts inherited Auto-steer ${inherited} after one masked save`, async () => {
    appCommandStore(configStore).setState({
      config: { ...initial, global: { ...initial.global, autoSteer: inherited } },
    });
    const save = spyOn(backend, "patchGlobalConfig").mockResolvedValue({
      ...initial,
      global: { ...initial.global, autoSteer: inherited },
    });
    renderInAppCommandScope(<GlobalSettings activeSection="general" />);
    const toggle = await screen.findByRole("switch", { name: "Auto-steer" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe(String(!inherited));
    await letSwitchSave();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe(String(inherited)));
    // The adopted value re-arms no second debounce (and any that had been
    // armed would fire here), and unmounting covers the close-time flush.
    await act(async () => {
      autoSaveClock.advance();
      await Promise.resolve();
    });
    expect(autoSaveClock.pendingCount()).toBe(0);
    cleanup();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(inherited ? {} : { autoSteer: true }, {
      unset: inherited ? ["autoSteer"] : [],
      machine: undefined,
    });
  });
}

test("an Auto-steer edit made during a save survives the earlier response", async () => {
  appCommandStore(configStore).setState({
    config: { ...initial, global: { ...initial.global, autoSteer: false } },
  });
  let finishSave!: (config: typeof initial) => void;
  const pending = new Promise<typeof initial>((resolve) => {
    finishSave = resolve;
  });
  const save = spyOn(backend, "patchGlobalConfig")
    .mockImplementationOnce(() => pending)
    .mockResolvedValue({ ...initial, global: { ...initial.global, autoSteer: false } });
  renderInAppCommandScope(<GlobalSettings activeSection="general" />);
  const toggle = await screen.findByRole("switch", { name: "Auto-steer" });
  fireEvent.click(toggle);
  await letSwitchSave();
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  fireEvent.click(toggle);
  finishSave({ ...initial, global: { ...initial.global, autoSteer: true } });
  await letSwitchSave();
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(save).toHaveBeenLastCalledWith({}, { unset: ["autoSteer"], machine: undefined });
});

test("a switch saves without the debounce while a typed field still waits for it (ui-performance 2006, FB-10a)", async () => {
  const save = spyOn(backend, "patchGlobalConfig").mockImplementation(
    async (patch) => (selected = { ...selected, global: { ...selected.global, ...patch } }),
  );
  mount("general", "other");
  const path = await screen.findByLabelText("Default projects folder");
  fireEvent.change(path, { target: { value: "/typed/projects" } });
  await waitFor(() => expect(autoSaveClock.pendingCount()).toBe(1));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("switch", { name: "Auto-steer" }));
  await waitFor(() =>
    expect(save).toHaveBeenNthCalledWith(1, { autoSteer: true }, { unset: [], machine: "other" }),
  );
  expect(autoSaveClock.pendingCount()).toBe(1);
  expect(save).toHaveBeenCalledTimes(1);
  await fireAutoSave();
  await waitFor(() =>
    expect(save).toHaveBeenNthCalledWith(
      2,
      { defaultProjectsDirectory: "/typed/projects" },
      { unset: [], machine: "other" },
    ),
  );
});

test("a provider's Install button acts on the machine Settings shows, and its sections follow", async () => {
  selected.global.enabledAgentPlatforms = ["opencode"];
  let source: "missing" | "managed" = "missing";
  let task: HostTask | undefined;
  const polls: Array<() => unknown> = [];
  spyOn(coordinatedPoll, "startCoordinatedPoll").mockImplementation(({ read: poll }) => {
    polls.push(poll);
    return () => undefined;
  });
  const read = spyOn(backend, "getHostMaintenance").mockImplementation(async () =>
    hostMaintenanceSnapshotFixture({
      tasks: task ? { "toolchain-repair": task } : {},
      tools: [
        {
          name: "opencode2",
          pinnedVersion: "2.6.6",
          source,
          // A backend reports the version of the managed copy it now runs.
          installedVersion: source === "managed" ? "2.6.6" : null,
        },
      ],
    }),
  );
  const repair = spyOn(backend, "startHostToolchainRepair").mockImplementation(async () => {
    source = "managed";
    task = {
      id: "repair-1",
      kind: "toolchain-repair",
      state: "succeeded",
      stage: null,
      error: null,
      result: { restartRequired: false, versions: {} },
      startedAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      completedAt: "2026-12-01T10:00:00.000Z",
    };
    return task;
  });
  const providers = spyOn(backend, "listOpenCodeProviderAuth").mockImplementation(async () => {
    if (!task) throw new Error("read while the tool is missing");
    return { providers: [] } as never;
  });
  mount("opencode");
  const install = await screen.findByRole("button", { name: "Install: OpenCode" });
  expectDomAbsent(screen.queryByRole("region", { name: "OpenCode sign-in" }));
  providers.mockClear();
  fireEvent.click(install);
  await screen.findByText("Checking the installed tool…");
  await act(async () => {
    await polls.at(-1)?.();
  });
  expect(
    await screen.findByText(/Version 2\.6\.6, installed and checked on Selected/),
  ).toBeDefined();
  expect(repair).toHaveBeenCalledWith("other");
  expect(read.mock.calls.every((call) => call[1] === "other")).toBe(true);
  // Provider sign-in is read for that machine now that it can answer.
  await waitFor(() => expect(providers).toHaveBeenCalledWith("other"));
});
