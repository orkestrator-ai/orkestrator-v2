import { afterEach, expect, test } from "bun:test";
import { act, cleanup, screen } from "@testing-library/react";
import { TerminalProvider } from "@/contexts";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { ActionBar } from "./ActionBar";
import { LoadedActionBar, preloadWorkspaceShell } from "./LazyWorkspaceShell";
import { MobileToolsOpenContext } from "./mobile-tools-context";

const initialUI = appCommandStore(uiStore).getState();

afterEach(() => {
  cleanup();
  appCommandStore(uiStore).setState(initialUI, true);
});

const phoneToolbar = (open: boolean) => (
  <TerminalProvider>
    <MobileToolsOpenContext.Provider value={open}>
      <ActionBar presentation="grid" />
    </MobileToolsOpenContext.Provider>
  </TerminalProvider>
);
const toolbar = () => document.querySelector("[data-mobile-toolbar]");

// One test, in order: the code loads once per document.
test("a phone's closed toolbar with nothing selected leaves its code unloaded until it is wanted", async () => {
  const view = renderInAppCommandScope(phoneToolbar(false));
  await act(async () => undefined);
  expect(LoadedActionBar.isLoading()).toBe(false);
  expect(LoadedActionBar.isLoaded()).toBe(false);
  expect(screen.getByRole("status", { name: "Loading tools" })).toBeDefined();

  // Opening the tools asks for it, and closing them again keeps the toolbar.
  view.rerender(phoneToolbar(true));
  expect(LoadedActionBar.isLoading()).toBe(true);
  await act(async () => preloadWorkspaceShell());
  expect(toolbar()?.getAttribute("data-presentation")).toBe("grid");
  view.rerender(phoneToolbar(false));
  expect(toolbar()).not.toBeNull();
});
