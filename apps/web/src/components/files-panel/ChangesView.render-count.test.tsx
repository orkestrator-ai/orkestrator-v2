/**
 * ui-performance 3002 (IN-6d): when one file of the changes list changes, only
 * its row re-renders, on both the change-projection list and the older
 * git-status list. Rows are counted through wrappers that use the real rows'
 * prop comparison.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { memo, useEffect, type ComponentProps } from "react";
import { invoke } from "@/lib/native/backend";
import type { GitFileChange } from "@/lib/backend";
import { resetChangeSubscriptionsForTests } from "@/lib/changes/subscriptions";
import { TerminalProvider, useTerminalContext } from "@/contexts";
import { changeProjectionStore } from "@/stores/changeProjectionStore";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { setFilesPanelTestState } from "@/test/files-panel-state";
import { appCommandStore } from "@/test/app-command-store";
import { restoreMatchMedia, setMobileViewport } from "../../../../../tests/mocks/match-media";
import * as realChangeFileRowItem from "./ChangeFileRowItem";
import * as realChangedFileItem from "./ChangedFileItem";
import {
  environmentProjectionFixture,
  exactCount,
  fileRowFixture,
  resetChangeProjectionStore,
} from "./change-projection-test-fixture";

const realRowSnapshot = { ...realChangeFileRowItem };
const realLegacySnapshot = { ...realChangedFileItem };
const RealRow = realChangeFileRowItem.ChangeFileRowItem;
const RealLegacyRow = realChangedFileItem.ChangedFileItem;
const renders = new Map<string, number>();
const count = (key: string) => renders.set(key, (renders.get(key) ?? 0) + 1);

// The wrappers compare props exactly as the real rows' `memo` does.
mock.module("./ChangeFileRowItem", () => ({
  ...realRowSnapshot,
  ChangeFileRowItem: memo(
    function CountedRow(props: ComponentProps<typeof RealRow>) {
      count(props.row.rowId);
      return <RealRow {...props} />;
    },
    (RealRow as unknown as { compare: (a: object, b: object) => boolean }).compare,
  ),
}));
mock.module("./ChangedFileItem", () => ({
  ...realLegacySnapshot,
  ChangedFileItem: memo(
    function CountedLegacyRow(props: ComponentProps<typeof RealLegacyRow>) {
      count(props.change.path);
      return <RealLegacyRow {...props} />;
    },
    (RealLegacyRow as unknown as { compare: (a: object, b: object) => boolean }).compare,
  ),
}));

afterAll(() => {
  mock.module("./ChangeFileRowItem", () => realRowSnapshot);
  mock.module("./ChangedFileItem", () => realLegacySnapshot);
});

const { ChangesView } = await import("./ChangesView");

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const createFileTab = mock((_path: string, _options?: unknown) => undefined);

function RegisterFileTab() {
  const { setCreateFileTab } = useTerminalContext();
  useEffect(() => {
    setCreateFileTab(createFileTab);
    return () => setCreateFileTab(null);
  }, [setCreateFileTab]);
  return null;
}

function renderChanges(environmentId: string | null) {
  const onRevert = (_path: string) => undefined;
  return renderInAppCommandScope(
    <TerminalProvider>
      <RegisterFileTab />
      {/* A fresh handler each render, as a parent re-rendering would pass. */}
      <ChangesView environmentId={environmentId} onRevert={(path) => onRevert(path)} />
    </TerminalProvider>,
  );
}

const PATHS = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];

function projection(revision: number, changedPath?: string) {
  return environmentProjectionFixture("env-1", {
    revision,
    filePage: {
      snapshotToken: `token-${revision}`,
      totalRows: PATHS.length,
      nextCursor: null,
      rows: PATHS.map((path) =>
        fileRowFixture(path, path === changedPath ? { additions: exactCount(40) } : {}),
      ),
    },
  });
}

beforeEach(() => {
  resetChangeSubscriptionsForTests();
  resetChangeProjectionStore();
  createFileTab.mockClear();
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (command: string) => {
    throw new Error(`unexpected command ${command}`);
  });
  setMobileViewport(false);
  setFilesPanelTestState({
    isOpen: true,
    activeTab: "changes",
    changes: [],
    isLoadingChanges: false,
  });
});

afterEach(() => {
  cleanup();
  renders.clear();
  restoreMatchMedia();
});

describe("changes list rows", () => {
  test("a new projection revision re-renders only the changed row and opens with the new revision", () => {
    appCommandStore(changeProjectionStore).getState().applyProjection(projection(7));
    renderChanges("env-1");
    expect(screen.getAllByTestId("change-file-row")).toHaveLength(4);
    renders.clear();

    act(() => {
      appCommandStore(changeProjectionStore).getState().applyProjection(projection(8, "src/c.ts"));
    });

    expect(Object.fromEntries(renders)).toEqual({ "m-1:src/c.ts": 1 });
    // A row that did not re-render still opens the diff at the current revision.
    fireEvent.click(screen.getAllByTestId("change-file-row")[0]!);
    expect(createFileTab).toHaveBeenCalledWith(
      "src/a.ts",
      expect.objectContaining({ changeDiff: expect.objectContaining({ revision: 8 }) }),
    );
  });

  test("an optional action uses the latest handler and follows its presence in the menu", () => {
    const first = mock((_path: string) => {});
    const latest = mock((_path: string) => {});
    const content = (onRevert?: (path: string) => void) => (
      <TerminalProvider>
        <ChangesView environmentId="env-1" onRevert={onRevert} />
      </TerminalProvider>
    );
    appCommandStore(changeProjectionStore).getState().applyProjection(projection(7));
    const view = renderInAppCommandScope(content(first));
    const openMenu = () => fireEvent.contextMenu(screen.getByTitle("src/a.ts"));
    renders.clear();

    view.rerender(content(latest));
    expect(renders.size).toBe(0);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /Revert/ }));
    expect(latest).toHaveBeenCalledWith("src/a.ts");
    expect(first).not.toHaveBeenCalled();

    view.rerender(content());
    openMenu();
    expect(screen.getByRole("menuitem", { name: /Copy/ })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Revert/ }) === null).toBe(true);

    view.rerender(content(first));
    fireEvent.click(screen.getByRole("menuitem", { name: /Revert/ }));
    expect(first).toHaveBeenCalledWith("src/a.ts");
  });

  test("a git-status refresh re-renders only the changed file", () => {
    const changes = (changedPath?: string): GitFileChange[] =>
      PATHS.map((path) => ({
        path,
        filename: path.split("/").at(-1)!,
        directory: "src",
        additions: path === changedPath ? 9 : 1,
        deletions: 0,
        status: "M",
      }));
    setFilesPanelTestState({ changes: changes(), hasChanges: true });
    renderChanges(null);
    expect(screen.getByTitle("src/d.ts")).toBeTruthy();
    renders.clear();

    act(() => {
      setFilesPanelTestState({ changes: changes("src/b.ts") });
    });

    expect(Object.fromEntries(renders)).toEqual({ "src/b.ts": 1 });
    fireEvent.click(screen.getByTitle("src/a.ts"));
    expect(createFileTab).toHaveBeenCalledWith("src/a.ts", { isDiff: true, gitStatus: "M" });
  });
});
