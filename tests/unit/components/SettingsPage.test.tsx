import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { useState } from "react";
import { invoke } from "@/lib/native/backend";
import { configStore } from "@/stores/configStore";
import { PLATFORM_ICON_CLASS } from "@/components/icons/AgentIcons";
import { AGENT_PLATFORMS } from "@orkestrator/protocol/agent-platforms";
import { defaultConfig } from "../../../apps/backend/src/core/storage/index.js";

import * as realGlobalSettings from "../../../apps/web/src/components/settings/GlobalSettings";
const realGlobalSettingsSnapshot = { ...realGlobalSettings };
import * as realCapabilitiesSettings from "../../../apps/web/src/components/settings/capabilities/CapabilitiesSettings";
const realCapabilitiesSettingsSnapshot = { ...realCapabilitiesSettings };
import * as previousFullscreenSettingsLayout from "../../../apps/web/src/components/settings/FullscreenSettingsLayout";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";
const previousFullscreenSettingsLayoutSnapshot = { ...previousFullscreenSettingsLayout };

mock.module("../../../apps/web/src/components/settings/GlobalSettings", () => ({
  GlobalSettings: ({ activeSection }: { activeSection: string }) => (
    <div>
      <span data-testid="active-settings-section">{activeSection}</span>
    </div>
  ),
}));
mock.module("../../../apps/web/src/components/settings/capabilities/CapabilitiesSettings", () => ({
  CapabilitiesSettings: ({ initialTab }: { initialTab: string }) => (
    <div data-testid="capabilities-settings">{initialTab}</div>
  ),
}));
mock.module("../../../apps/web/src/components/settings/FullscreenSettingsLayout", () => ({
  SettingsHeaderActions: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  FullscreenSettingsLayout: ({
    open,
    menuItems,
    defaultSection,
    children,
  }: {
    open: boolean;
    // The real layout renders `icon` beside `label`, so the stub has to as
    // well or nothing here can see what glyph a menu entry chose.
    menuItems: Array<{ id: string; label: string; icon: React.ReactNode }>;
    defaultSection?: string;
    children: (activeSection: string) => React.ReactNode;
  }) => {
    const [activeSection, setActiveSection] = useState(defaultSection ?? menuItems[0]?.id ?? "");
    if (!open) return null;
    return (
      <div>
        {menuItems.map((item) => (
          <button
            key={item.id}
            data-testid={`menu-item-${item.id}`}
            onClick={() => setActiveSection(item.id)}
          >
            {item.icon}
            {item.label}
          </button>
        ))}
        {children(activeSection)}
      </div>
    );
  },
}));

const { SettingsPage } = await import("../../../apps/web/src/components/settings/SettingsPage");
const invokeMock = invoke as ReturnType<typeof mock>;
// The machine list also reads the portal layout; only config loads count here.
const configReads = () =>
  invokeMock.mock.calls.filter(([command]) => command === "get_config").length;

afterAll(() => {
  mock.module(
    "../../../apps/web/src/components/settings/GlobalSettings",
    () => realGlobalSettingsSnapshot,
  );
  mock.module(
    "../../../apps/web/src/components/settings/capabilities/CapabilitiesSettings",
    () => realCapabilitiesSettingsSnapshot,
  );
  mock.module(
    "../../../apps/web/src/components/settings/FullscreenSettingsLayout",
    () => previousFullscreenSettingsLayoutSnapshot,
  );
});

describe("SettingsPage", () => {
  beforeEach(() => {
    cleanup();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(defaultConfig());
    appCommandStore(configStore).setState({
      config: defaultConfig(),
      isLoading: false,
      error: null,
    });
  });

  afterEach(() => {
    cleanup();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
  });

  test("loads config and routes menu items to their settings sections", async () => {
    renderInAppCommandScope(<SettingsPage open onOpenChange={() => undefined} />);

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("get_config"));
    expect(screen.getByTestId("active-settings-section").textContent).toBe("general");
    expect(
      screen
        .getAllByRole("button")
        .map((button) => button.textContent)
        .filter((label) => ["Claude", "Codex", "OpenCode"].includes(label ?? "")),
    ).toEqual(["Claude", "Codex", "OpenCode"]);

    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(screen.getByTestId("active-settings-section").textContent).toBe("review");

    fireEvent.click(screen.getByRole("button", { name: "Web client" }));
    expect(screen.getByTestId("active-settings-section").textContent).toBe("web-client");
  });

  test("draws every platform menu entry in its shared accent colour", async () => {
    renderInAppCommandScope(<SettingsPage open onOpenChange={() => undefined} />);

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("get_config"));

    // The accent map is what makes each platform distinguishable at a glance,
    // so assert the colour rather than merely that some icon rendered. Reading
    // it from AgentIcons is deliberate: a menu entry that goes back to a bare
    // brand component, or grows a private colour override, fails here.
    for (const platform of AGENT_PLATFORMS) {
      const entry = screen.getByTestId(`menu-item-${platform}`);
      const icon = entry.querySelector("svg");

      expect(icon).not.toBeNull();
      expect(icon!.getAttribute("class")).toContain(PLATFORM_ICON_CLASS[platform]);
    }
  });

  test("gives every platform a menu entry, in the order the protocol lists them", async () => {
    renderInAppCommandScope(<SettingsPage open onOpenChange={() => undefined} />);

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("get_config"));

    // MENU_ITEMS spells the six platforms out by hand, so a seventh platform
    // added to the protocol would otherwise silently have no settings pane.
    const menuOrder = screen
      .getAllByRole("button")
      .map((button) => button.getAttribute("data-testid"))
      .filter((id): id is string => id !== null)
      .map((id) => id.replace("menu-item-", ""))
      .filter((id) => (AGENT_PLATFORMS as readonly string[]).includes(id));

    expect(menuOrder).toEqual([...AGENT_PLATFORMS]);
  });

  test("shows the loading state until the first config request completes", async () => {
    let resolveConfig!: (config: ReturnType<typeof defaultConfig>) => void;
    invokeMock.mockImplementation((command: string) =>
      command === "get_config"
        ? new Promise((resolve) => {
            resolveConfig = resolve;
          })
        : Promise.resolve(undefined),
    );

    const { container } = renderInAppCommandScope(
      <SettingsPage open onOpenChange={() => undefined} />,
    );

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("get_config"));
    expect(container.querySelector(".animate-spin")).toBeTruthy();
    expect(screen.queryByTestId("active-settings-section") === null).toBe(true);

    resolveConfig(defaultConfig());
    expect(await screen.findByTestId("active-settings-section")).toBeTruthy();
    expect(container.querySelector(".animate-spin") === null).toBe(true);
  });

  test("keeps sound controls unavailable while the initial config is loading", async () => {
    invokeMock.mockImplementation((command: string) =>
      command === "get_config" ? new Promise(() => undefined) : Promise.resolve(undefined),
    );

    const { container } = renderInAppCommandScope(
      <SettingsPage open onOpenChange={() => undefined} />,
    );
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("get_config"));
    fireEvent.click(screen.getByRole("button", { name: "Sounds" }));

    expect(container.querySelector(".animate-spin")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Agent stopped sound" }) === null).toBe(true);
  });

  test("opens Capabilities without waiting for config or rendering GlobalSettings", async () => {
    invokeMock.mockImplementation((command: string) =>
      command === "get_config" ? new Promise(() => undefined) : Promise.resolve(undefined),
    );

    const { container } = renderInAppCommandScope(
      <SettingsPage open onOpenChange={() => undefined} />,
    );

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("get_config"));
    expect(container.querySelector(".animate-spin")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));

    // The section's code loads on demand (network-bytes ticket 2021).
    expect(await screen.findByTestId("capabilities-settings")).toBeTruthy();
    expect(screen.queryByTestId("active-settings-section") === null).toBe(true);
    expect(container.querySelector(".animate-spin") === null).toBe(true);
  });

  test("opens the Installed tab from a legacy Skills deep link", async () => {
    renderInAppCommandScope(
      <SettingsPage open defaultSection="skills" onOpenChange={() => undefined} />,
    );
    expect((await screen.findByTestId("capabilities-settings")).textContent).toBe("installed");
  });

  test("returns to GlobalSettings after leaving Capabilities once config resolves", async () => {
    let resolveConfig!: (config: ReturnType<typeof defaultConfig>) => void;
    invokeMock.mockImplementation((command: string) =>
      command === "get_config"
        ? new Promise((resolve) => {
            resolveConfig = resolve;
          })
        : Promise.resolve(undefined),
    );

    renderInAppCommandScope(<SettingsPage open onOpenChange={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Capabilities" }));
    expect(await screen.findByTestId("capabilities-settings")).toBeTruthy();

    resolveConfig(defaultConfig());
    fireEvent.click(screen.getByRole("button", { name: "General" }));

    expect(await screen.findByTestId("active-settings-section")).toBeTruthy();
    expect(screen.queryByTestId("capabilities-settings") === null).toBe(true);
  });

  test("reuses a successful initial load when the page is reopened", async () => {
    const { rerender } = renderInAppCommandScope(
      <SettingsPage open onOpenChange={() => undefined} />,
    );
    await screen.findByTestId("active-settings-section");
    expect(configReads()).toBe(1);

    rerender(<SettingsPage open={false} onOpenChange={() => undefined} />);
    rerender(<SettingsPage open onOpenChange={() => undefined} />);
    await Promise.resolve();
    await Promise.resolve();

    expect(configReads()).toBe(1);
    expect(screen.getByTestId("active-settings-section")).toBeTruthy();
  });

  test("recovers from a config load failure and retries after reopening", async () => {
    const logs = captureLogs();
    try {
      invokeMock.mockRejectedValue(new Error("config unavailable"));
      const { rerender } = renderInAppCommandScope(
        <SettingsPage open onOpenChange={() => undefined} />,
      );

      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.settings",
            event: "config.load-failed",
          }),
        ),
      );
      expect(screen.getByTestId("active-settings-section")).toBeTruthy();

      rerender(<SettingsPage open={false} onOpenChange={() => undefined} />);
      rerender(<SettingsPage open onOpenChange={() => undefined} />);
      await waitFor(() => expect(configReads()).toBe(2));
    } finally {
      logs.restore();
    }
  });
});
