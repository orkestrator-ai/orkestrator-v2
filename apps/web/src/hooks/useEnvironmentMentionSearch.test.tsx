import { afterEach, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { NodeScopeProvider, WindowScopeProvider } from "@/lib/node-scope/providers";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import type { Environment, FileCandidate, Project } from "@/types";
import { useEnvironmentMentionSearch } from "./useEnvironmentMentionSearch";
import { useHomeMentionDirectory } from "./useHomeMentionDirectory";

// The home directory path with a bound federation scope is exercised end to
// end in CoordinatorPanel.outcome.test.tsx; these cover the gates around it.

const windows: WindowScope[] = [];
afterEach(() => {
  cleanup();
  for (const windowScope of windows.splice(0)) windowScope.dispose();
});

const file: FileCandidate = { filename: "build.ts", relativePath: "src/build.ts" };
const searchFiles = () => [file];

function scopeFor(role: "command" | "leaf") {
  const windowScope = new WindowScope();
  windows.push(windowScope);
  const scope = windowScope.open({ role, client: new FakeNodeClient() });
  act(() => {
    scope.store(projectStore).setState({
      projects: [{ id: "p", name: "Game" } as Project, { id: "q", name: "Tools" } as Project],
    });
    scope
      .store(environmentStore)
      .getState()
      .setEnvironments([
        { id: "worker", projectId: "p", name: "build", order: 0 } as Environment,
        { id: "other", projectId: "q", name: "build-tools", order: 0 } as Environment,
      ]);
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <WindowScopeProvider windowScope={windowScope}>
      <NodeScopeProvider scope={scope}>{children}</NodeScopeProvider>
    </WindowScopeProvider>
  );
  return wrapper;
}

/** What the menu lists for `@build` with the given scope. */
async function rows(role: "command" | "leaf", homeDirectory: boolean) {
  const wrapper = scopeFor(role);
  const view = renderHook(
    () => ({
      search: useEnvironmentMentionSearch(searchFiles, { projectId: "p", homeDirectory }),
      directory: useHomeMentionDirectory(homeDirectory),
    }),
    { wrapper },
  );
  // Let the sidebar-order read an enabled home hook starts settle.
  await act(async () => {});
  return {
    results: view.result.current.search("build"),
    directory: view.result.current.directory,
  };
}

test.each([
  ["a command node whose federation scope has not bound this machine", "command", true],
  ["a leaf node asked for the home directory", "leaf", true],
  ["a composer that does not ask for it (a side conversation)", "command", false],
] as const)("%s keeps the project-scoped search", async (_, role, homeDirectory) => {
  const { results, directory } = await rows(role, homeDirectory);
  expect(directory).toBeNull();
  expect(results).toEqual([
    { filename: "build", relativePath: "", environment: { id: "worker", name: "build" } },
    file,
  ]);
  expect(results.some((row) => row.project)).toBe(false);
});
