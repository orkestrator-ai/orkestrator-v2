import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as backend from "./backend";
import { appCommandScope } from "./node-scope-slots";
import { forkTab, submitTabLaunch } from "./tab-actions";

const owner = { installationId: "owner", namespace: "namespace" };
const succeeded = (tabId: string) => ({
  operationId: "op",
  revision: 2,
  stage: "submitted",
  state: "succeeded",
  actions: [],
  tabId,
});
afterEach(() => mock.restore());

test("a fork hands the forking call's draft to the new tab, and a read-back carries none", async () => {
  const start = mock(async () => ({
    ...owner,
    operation: succeeded("fork-tab"),
    draft: "the prompt being forked",
  }));
  spyOn(backend, "tabActions").mockReturnValue({
    get_tab_action: async () => ({ ...owner, operation: null }),
    start_session_fork: start,
  } as unknown as ReturnType<typeof backend.tabActions>);
  const fork = { environmentId: "env", tabId: "source", agent: "claude", sessionId: "s" };
  expect(await forkTab(appCommandScope(), fork)).toEqual({
    tabId: "fork-tab",
    draft: "the prompt being forked",
  });

  // A lost answer is recovered from the receipt, which never holds prompt text.
  let sent = false;
  spyOn(backend, "tabActions").mockReturnValue({
    get_tab_action: async () => ({ ...owner, operation: sent ? succeeded("fork-tab") : null }),
    start_session_fork: async () => {
      sent = true;
      throw new Error("lost reply");
    },
  } as unknown as ReturnType<typeof backend.tabActions>);
  expect(await forkTab(appCommandScope(), fork)).toEqual({ tabId: "fork-tab", draft: undefined });
});

test("every launch is a new request, even for a reused tab id", async () => {
  const start = mock(async ({ tabId }: { tabId: string; requestId: string }) => ({
    ...owner,
    operation: succeeded(tabId),
  }));
  spyOn(backend, "tabActions").mockReturnValue({
    get_tab_action: async () => ({ ...owner, operation: null }),
    start_tab_launch: start,
  } as unknown as ReturnType<typeof backend.tabActions>);
  const launch = { environmentId: "env", tabId: "tab", tabType: "plain", command: "ls" };
  await submitTabLaunch(appCommandScope(), launch);
  await submitTabLaunch(appCommandScope(), launch);
  const ids = start.mock.calls.map((call) => call[0].requestId);
  expect(ids).toHaveLength(2);
  expect(ids[0]).not.toBe("tab");
  expect(ids[0]).not.toBe(ids[1]);
});
