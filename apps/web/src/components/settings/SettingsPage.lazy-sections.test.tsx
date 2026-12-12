import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import * as federation from "@/components/federation/FederationProvider";
import * as commandNode from "@/components/federation/useCommandNode";
import { invoke } from "@/lib/native/backend";
import { portalStore } from "@/lib/portal/portal-store";
import { configStore } from "@/stores";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { AppConfig, GlobalConfig } from "@/types";
import { useAccountMachineStore } from "./account-machine";
import { SettingFieldNavigator, type PendingField } from "./search/SettingFieldNavigator";
import { SettingsPage } from "./SettingsPage";
import {
  LAZY_SETTINGS_SECTIONS,
  LazySettingsSectionView,
  SettingsSectionSkeleton,
  type LazySettingsSection,
} from "./lazy-settings-sections";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const initialPortal = portalStore.getState();
const initialConfig = appCommandStore(configStore).getState();

afterEach(() => {
  cleanup();
  mock.restore();
  portalStore.store.setState(initialPortal);
  appCommandStore(configStore).setState(initialConfig);
  useAccountMachineStore.getState().choose(undefined);
  invokeMock.mockReset();
});

interface Backend {
  config: AppConfig;
  storedKeys: string[];
  resets: Array<Record<string, unknown>>;
  inheritedKeys: string[] | null;
  beforeReset?: () => unknown | Promise<unknown>;
  dropPatchResponse?: boolean;
}

function install(global: Partial<GlobalConfig>, storedKeys: string[]): Backend {
  spyOn(federation, "useFederationScope").mockReturnValue({
    enabled: false,
    bound: null,
  } as never);
  spyOn(commandNode, "useCommandNode").mockReturnValue({
    nodeId: "bk_desk" as BackendId,
    name: "Desk",
    colorToken: "teal",
  });
  const backend: Backend = {
    config: {
      ...initialConfig.config,
      global: { ...initialConfig.config.global, ...global } as GlobalConfig,
    },
    storedKeys,
    resets: [],
    inheritedKeys: null,
  };
  invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case "get_config":
        return backend.config;
      case "get_global_setting_sources":
        return { storedKeys: backend.storedKeys, inheritedKeys: backend.inheritedKeys };
      case "patch_global_config":
        backend.config = {
          ...backend.config,
          global: { ...backend.config.global, ...(args?.patch as object) } as GlobalConfig,
        };
        if (backend.dropPatchResponse) throw new Error("Response lost");
        return backend.config;
      case "reset_global_settings": {
        backend.resets.push(args ?? {});
        await backend.beforeReset?.();
        const keys = (args?.keys ?? []) as string[];
        const expected = (args?.expect ?? []) as Array<{ key: keyof GlobalConfig; value: unknown }>;
        const answer = expected.every((entry) => backend.config.global[entry.key] === entry.value)
          ? "reset"
          : "conflict";
        if (answer === "reset") {
          const global = { ...backend.config.global } as Record<string, unknown>;
          for (const key of keys) delete global[key];
          backend.config = { ...backend.config, global: global as GlobalConfig };
          backend.storedKeys = backend.storedKeys.filter((key) => !keys.includes(key));
        }
        return {
          status: answer,
          conflicts: answer === "conflict" ? keys : [],
          config: backend.config,
        };
      }
      case "list_permission_rules":
        return { rules: [], applications: [] };
      case "list_external_permission_rules":
        return { files: [] };
      // Valid answers, so no node poller retries past the end of a test.
      case "get_node_status":
        return { nodeId: "bk_desk" };
      case "get_node_summaries":
        return { selfId: "bk_desk", nodes: [] };
      default:
        return undefined;
    }
  });
  appCommandStore(configStore).setState({ config: backend.config, isLoading: false });
  return backend;
}

function searchField(): HTMLInputElement {
  // The sidebar copy; the narrow-screen copy is the same control in another place.
  return document.getElementById("settings-search-sidebar") as HTMLInputElement;
}

/**
 * Network-bytes ticket 2021: the sections with code of their own load on
 * demand, so the Settings shell (search, catalogue and the general form) no
 * longer carries them. Module state is per file, so the order below matters:
 * the deep link runs first, before anything else has loaded a section.
 */

const loadedSections = () =>
  (Object.keys(LAZY_SETTINGS_SECTIONS) as LazySettingsSection[]).filter((section) =>
    LAZY_SETTINGS_SECTIONS[section].isLoaded(),
  );

test("opening Settings on its default section loads no section code", async () => {
  install({}, []);
  renderInAppCommandScope(
    <SettingsPage open defaultSection="general" onOpenChange={() => undefined} />,
  );
  await screen.findByText("General", { selector: "h2" });
  expect(loadedSections()).toEqual([]);
});

test("a deep link to a section loads that section only", async () => {
  install({}, []);
  renderInAppCommandScope(
    <SettingsPage open defaultSection="sounds" onOpenChange={() => undefined} />,
  );
  await screen.findByLabelText("Agent stopped sound");
  expect(loadedSections()).toEqual(["sounds"]);
});

test("a section whose code has not arrived shows a skeleton shaped like a section", async () => {
  install({}, []);
  expect(LAZY_SETTINGS_SECTIONS.credentials.isLoaded()).toBe(false);
  renderInAppCommandScope(<LazySettingsSectionView section="credentials" label="Credentials" />);
  const skeleton = screen.getByRole("status", { name: "Loading Credentials" });
  expect(skeleton.hasAttribute("data-settings-section-loading")).toBe(true);
  // Never an empty state while the code loads, and the section replaces it.
  expect(screen.queryByText(/no credentials/i) === null).toBe(true);
  await waitFor(() => expect(LAZY_SETTINGS_SECTIONS.credentials.isLoaded()).toBe(true));
  await waitFor(() =>
    expect(screen.queryByRole("status", { name: "Loading Credentials" }) === null).toBe(true),
  );
});

test("search finds a field in a section whose code has not loaded and opens it", async () => {
  install({}, []);
  expect(LAZY_SETTINGS_SECTIONS.permissions.isLoaded()).toBe(false);
  renderInAppCommandScope(
    <SettingsPage open defaultSection="general" onOpenChange={() => undefined} />,
  );
  await screen.findByText("General", { selector: "h2" });

  fireEvent.change(searchField(), { target: { value: "always allow" } });
  const results = await screen.findByRole("region", { name: "Settings search results" });
  const result = await within(results).findByRole("button", { name: /Permission rules/ });
  expect(LAZY_SETTINGS_SECTIONS.permissions.isLoaded()).toBe(false);

  fireEvent.click(result);
  await waitFor(() =>
    expect(screen.getByTestId("settings-navigation-status").textContent).toContain(
      "Showing Permission rules",
    ),
  );
  expect(LAZY_SETTINGS_SECTIONS.permissions.isLoaded()).toBe(true);
  expect(screen.queryByRole("status", { name: "Loading Permissions" }) === null).toBe(true);
});

test("section navigation waits for the lazy heading and settles once", async () => {
  install({}, []);
  const onSettled = mock(() => undefined);
  const request: PendingField = {
    descriptor: {
      id: "section:usage",
      label: "Usage",
      section: "usage",
      description: "",
      appliesWhen: "immediately",
    },
    seq: 1,
    rank: -1,
  };
  const view = (loading: boolean) => (
    <>
      <div data-slot="settings-content-scrollport">
        {loading ? <SettingsSectionSkeleton label="Usage" /> : <h2>Usage</h2>}
      </div>
      <SettingFieldNavigator activeSection="usage" pending={request} onSettled={onSettled} />
    </>
  );
  const { rerender } = renderInAppCommandScope(view(true));
  expect(screen.getByRole("status", { name: "Loading Usage" })).toBeTruthy();
  // Let the first scheduled lookup run while the heading is still absent.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(onSettled).not.toHaveBeenCalled();
  expect(screen.getByTestId("settings-navigation-status").textContent).toBe("");

  rerender(view(false));
  const heading = screen.getByRole("heading", { name: "Usage" });
  await waitFor(() => expect(document.activeElement).toBe(heading));
  expect(screen.getByTestId("settings-navigation-status").textContent).toBe("Opened Usage.");
  expect(onSettled).toHaveBeenCalledTimes(1);
});
