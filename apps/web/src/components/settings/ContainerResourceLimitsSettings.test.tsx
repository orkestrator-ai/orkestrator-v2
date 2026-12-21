import { afterEach, expect, mock, test } from "bun:test";
import { mockToastSuccess, mockToastWarning } from "../../../../../tests/mocks/sonner";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  builtInResourceDefault,
  type DockerCapacity,
} from "@orkestrator/protocol/container-resources";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { configStore, useConfigStore } from "@/stores/configStore";
import { ContainerResourceLimitsSettings } from "./ContainerResourceLimitsSettings";
import { appCommandStore } from "@/test/app-command-store";

const invoke = nativeInvoke as unknown as ReturnType<typeof mock>;
const initialConfig = appCommandStore(configStore).getState().config;
const capacity: DockerCapacity = {
  scope: "docker-daemon",
  cpus: 8,
  memoryBytes: 16 * 1024 ** 3,
  operatingSystem: "Linux",
  rootless: false,
  cgroupVersion: "2",
  support: { cpuQuota: true, memoryLimit: true, pidsLimit: true },
  logDrivers: [],
  disk: {
    imagesBytes: null,
    containersBytes: null,
    volumesBytes: null,
    buildCacheBytes: null,
    measuredAt: null,
  },
};
capacity.builtInDefault = builtInResourceDefault(capacity);

function install(next = capacity, unenforceable: Array<"cpus" | "memoryMiB" | "pids"> = []) {
  mockToastWarning.mockClear();
  mockToastSuccess.mockClear();
  let stored = { ...initialConfig, global: { ...initialConfig.global } };
  delete stored.global.containerResourceLimits;
  appCommandStore(configStore).getState().setConfig(stored);
  invoke.mockClear();
  invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "get_docker_capacity") return next;
    if (command === "get_config") return stored;
    if (command === "set_container_resource_limits") {
      stored = { ...stored, global: { ...stored.global } };
      if (args.limits)
        stored.global.containerResourceLimits = args.limits as NonNullable<
          typeof stored.global.containerResourceLimits
        >;
      else delete stored.global.containerResourceLimits;
      return { limits: args.limits, unenforceable };
    }
    throw new Error(`Unexpected command ${command}`);
  });
}

function Settings() {
  const limits = useConfigStore((state) => state.config.global.containerResourceLimits);
  return <ContainerResourceLimitsSettings initial={limits} />;
}

afterEach(() => {
  cleanup();
  appCommandStore(configStore).getState().setConfig(initialConfig);
  invoke.mockImplementation(() => Promise.resolve());
});

test("No limits on a portable worker still shows shared capacity and where to change it", async () => {
  const workerLimits = { cpus: 2, memoryBytes: 4 * 1024 ** 3, pids: 4096 };
  install({ ...capacity, cpus: 2, memoryBytes: workerLimits.memoryBytes, workerLimits });
  renderInAppCommandScope(<Settings />);
  await screen.findByText("Worker has 4 GB");
  fireEvent.click(screen.getByRole("button", { name: "No limits" }));
  expect(screen.getByText(/no individual resource limits/)).toBeTruthy();
  expect(screen.getByText("Worker has 2")).toBeTruthy();
  expect(screen.getByText("Worker allows 4096")).toBeTruthy();
  expect(screen.getByText("ork-worker limits")).toBeTruthy();
});

test("a partially capped worker shows the finite axis alongside daemon capacity", async () => {
  install({ ...capacity, cpus: 1.5, workerLimits: { cpus: 1.5, memoryBytes: null, pids: null } });
  renderInAppCommandScope(<Settings />);
  await screen.findByText("Worker has 1.5");
  expect(screen.getByText("Worker has 16 GB")).toBeTruthy();
  expect(screen.queryByText(/Worker allows/) === null).toBe(true);
  expect(screen.getByText("ork-worker limits")).toBeTruthy();
});

test("an unlimited worker still shares the daemon capacity", async () => {
  install({ ...capacity, workerLimits: { cpus: null, memoryBytes: null, pids: null } });
  renderInAppCommandScope(<Settings />);
  await screen.findByText("Worker has 8");
  expect(screen.getByText("Worker has 16 GB")).toBeTruthy();
  expect(screen.getByText(/All environments share/)).toBeTruthy();
  expect(screen.queryByText("ork-worker limits") === null).toBe(true);
  expect(screen.queryByText(/Worker allows/) === null).toBe(true);
});

test("unreadable worker controllers show unknown totals without inventing limits", async () => {
  install({ ...capacity, cpus: null, memoryBytes: null, workerLimits: {} });
  renderInAppCommandScope(<Settings />);
  await screen.findByText("Worker's CPU count is unknown");
  expect(screen.getByText("Worker's memory is unknown")).toBeTruthy();
  expect(screen.queryByText(/Worker allows|Worker has/) === null).toBe(true);
  expect(screen.queryByText("ork-worker limits") === null).toBe(true);
});

test("saved Custom, No limits and Built-in default survive remounts from the same store", async () => {
  install();
  let view = renderInAppCommandScope(<Settings />);
  await screen.findByText(/On this Docker/);
  for (const mode of ["Custom", "No limits", "Built-in default"]) {
    fireEvent.click(screen.getByRole("button", { name: mode }));
    if (mode === "Custom")
      fireEvent.change(screen.getByLabelText("Memory (GB)"), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    await waitFor(() => {
      const limits = appCommandStore(configStore).getState().config.global.containerResourceLimits;
      if (mode === "Custom") expect(limits).toEqual({ cpus: null, memoryMiB: 4096, pids: null });
      else if (mode === "No limits")
        expect(limits).toEqual({ cpus: null, memoryMiB: null, pids: null });
      else expect(limits).toBeUndefined();
      expect(screen.getByRole("button", { name: "Save limits" }).hasAttribute("disabled")).toBe(
        false,
      );
    });
    view.unmount();
    view = renderInAppCommandScope(<Settings />);
    expect(screen.getByRole("button", { name: mode }).getAttribute("aria-pressed")).toBe("true");
    if (mode === "Custom")
      expect((screen.getByLabelText("Memory (GB)") as HTMLInputElement).value).toBe("4");
    await screen.findByText(/On this Docker|No limits:|Blank fields/);
  }
});

for (const memoryLimit of [false, true]) {
  test(`warns about unenforced defaults and describes containment accurately (memory=${memoryLimit})`, async () => {
    const next = {
      ...capacity,
      rootless: true,
      support: { cpuQuota: false, memoryLimit, pidsLimit: false },
    };
    install({ ...next, builtInDefault: builtInResourceDefault(next) });
    renderInAppCommandScope(<Settings />);
    await screen.findByText(/This Docker engine cannot enforce the default/);
    expect(screen.getByText(/This Docker engine cannot enforce the default/).textContent).toContain(
      memoryLimit ? "processes" : "memory and processes",
    );
    const description = screen.getByText(/On this Docker/).textContent!;
    expect(description.includes("Contains a runaway")).toBe(memoryLimit);
    if (!memoryLimit) expect(description).toContain("No built-in limit applies on this Docker.");
  });
}

test("a custom budget this Docker cannot enforce is flagged before and when it is saved", async () => {
  const next = {
    ...capacity,
    rootless: true,
    support: { cpuQuota: false, memoryLimit: true, pidsLimit: true },
  };
  install({ ...next, builtInDefault: builtInResourceDefault(next) });
  renderInAppCommandScope(<Settings />);
  await screen.findByText(/On this Docker/);
  fireEvent.click(screen.getByRole("button", { name: "Custom" }));
  fireEvent.change(screen.getByLabelText("Memory (GB)"), { target: { value: "4" } });
  // Memory is enforced here: nothing to say yet.
  expect(screen.queryAllByRole("alert")).toHaveLength(0);
  fireEvent.change(screen.getByLabelText("CPU cores"), { target: { value: "2" } });
  expect((await screen.findByRole("alert")).textContent).toContain(
    "cannot enforce the CPU limit, so new containers are refused while it is set",
  );
  // Saving is still allowed: the backend stores it and reports the same.
  fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
  await waitFor(() =>
    expect(appCommandStore(configStore).getState().config.global.containerResourceLimits).toEqual({
      cpus: 2,
      memoryMiB: 4096,
      pids: null,
    }),
  );
  fireEvent.change(screen.getByLabelText("CPU cores"), { target: { value: "" } });
  expect(screen.queryAllByRole("alert")).toHaveLength(0);
});

for (const [axes, wording] of [
  [["cpus"], "CPU limit, so new containers are refused while it is set. Clear it"],
  [
    ["memoryMiB", "pids"],
    "memory and processes limits, so new containers are refused while it is set. Clear them",
  ],
] as const) {
  test(`save uses authoritative backend warning for ${axes.join(", ")}`, async () => {
    // Capacity advertised full support, but support changed before saving.
    install(capacity, [...axes]);
    renderInAppCommandScope(<Settings />);
    await screen.findByText(/On this Docker/);
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    fireEvent.change(screen.getByLabelText("Memory (GB)"), { target: { value: "4" } });
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Save limits" }));
    await waitFor(() =>
      expect(mockToastWarning).toHaveBeenCalledWith(
        "Resource limits saved, but Docker cannot enforce them",
        { description: expect.stringContaining(wording) },
      ),
    );
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(
      appCommandStore(configStore).getState().config.global.containerResourceLimits?.memoryMiB,
    ).toBe(4096);
  });
}
