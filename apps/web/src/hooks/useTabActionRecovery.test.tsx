import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { cleanup, render, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import * as backend from "@/lib/backend";
import * as layout from "@/lib/pane-layout-authoritative";
import { appCommandScope } from "@/lib/node-scope-slots";
import { useTabActionRecovery } from "./useTabActionRecovery";

afterEach(() => {
  cleanup();
  mock.restore();
});

test("an inactive client reconnects the recorded child after remount without creating a fork", async () => {
  const scope = appCommandScope();
  const row = {
    operationId: "operation",
    kind: "fork",
    revision: 3,
    state: "interrupted",
    stage: "adoption-pending",
    tabId: "source",
    actions: ["finish-fork"],
  };
  const list = mock(async () => ({ installationId: "machine", operations: [row] }));
  const finish = mock(async () => ({
    installationId: "machine",
    operation: { ...row, state: "succeeded", tabId: "child" },
  }));
  spyOn(backend, "tabActions").mockReturnValue({
    list_tab_actions: list,
    finish_session_fork: finish,
  } as unknown as ReturnType<typeof backend.tabActions>);
  const activate = spyOn(layout, "requestPaneTabActivation").mockImplementation(() => {});
  const error = spyOn(toast, "error").mockReturnValue("notice");
  const dismiss = spyOn(toast, "dismiss").mockReturnValue("notice");
  function Observer({ active }: { active: boolean }) {
    useTabActionRecovery(scope, "env", active);
    return null;
  }
  const first = render(<Observer active={false} />);
  expect(list).not.toHaveBeenCalled();
  first.rerender(<Observer active />);
  await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
  first.unmount();
  expect(dismiss).toHaveBeenCalledWith("machine:operation");
  render(<Observer active />);
  await waitFor(() => expect(error).toHaveBeenCalledTimes(2));
  const action = error.mock.calls.at(-1)?.[1]?.action;
  if (!action || typeof action !== "object" || !("onClick" in action))
    throw new Error("No recovery action");
  action.onClick({} as React.MouseEvent<HTMLButtonElement>);
  await waitFor(() => expect(activate).toHaveBeenCalledWith("env", "child", scope));
  expect(finish).toHaveBeenCalledWith({
    installationId: "machine",
    environmentId: "env",
    operationId: "operation",
    tabId: "source",
  });
});
