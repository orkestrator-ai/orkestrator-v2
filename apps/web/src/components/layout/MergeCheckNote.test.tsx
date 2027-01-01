import { cleanup, screen } from "@testing-library/react";
import { MERGE_CHECK_RUNNING_REASON } from "@orkestrator/protocol/pr-merge-readiness";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { configStore } from "@/stores/configStore";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { MergeCheckNote } from "./MergeCheckNote";

const PR = "https://github.com/acme/repo/pull/7";
const RESULT = {
  status: "running",
  prUrl: PR,
  source: "merge-check",
  reason: MERGE_CHECK_RUNNING_REASON,
  since: new Date().toISOString(),
  tests: { done: 3, total: 12 },
} as const;
const OPEN = { prUrl: PR, prState: "open", prPipelineResult: RESULT } as const;

const initial = appCommandStore(configStore).getState().config;
const requireChecks = (autoMergeRequireChecks: boolean) =>
  appCommandStore(configStore).setState({
    config: { ...initial, global: { ...initial.global, autoMergeRequireChecks } },
  });
beforeEach(() => requireChecks(false));
afterEach(() => {
  cleanup();
  appCommandStore(configStore).setState({ config: initial });
});

const show = (environment: Parameters<typeof MergeCheckNote>[0]["environment"]) => {
  renderInAppCommandScope(<MergeCheckNote environment={environment} />);
  return screen.queryByTestId("merge-check-note");
};

test("says that tests run before the merge, how many are done and since when", () => {
  const note = show(OPEN);
  expect(note?.textContent).toMatch(/^Tests run before the merge: 3 of 12 done, since .+\.$/);
  expect(note?.dataset.held).toBe("false");
});

test("says why a check is on hold and when it tries again", () => {
  const note = show({
    ...OPEN,
    prPipelineResult: {
      ...RESULT,
      held: true,
      reason: "The workspace has changes that are not committed.",
      retryAt: new Date().toISOString(),
    },
  });
  expect(note?.textContent).toMatch(
    /on hold\. The workspace has changes that are not committed\. Next try at .+\.$/,
  );
  expect(note?.dataset.held).toBe("true");
  // All of it is readable: nothing is cut off.
  expect(note?.innerHTML).not.toMatch(/truncate|line-clamp/);
});

test.each([
  ["a merged pull request", { ...OPEN, prState: "merged" }],
  ["another pull request's check", { ...OPEN, prUrl: `${PR}0` }],
  ["no result", { ...OPEN, prPipelineResult: null }],
  ["tests that passed", { ...OPEN, prPipelineResult: { ...RESULT, status: "passed" } }],
  ["no environment", null],
] as const)("shows nothing for %s", (_name, environment) => {
  expect(show(environment)).toBeNull();
});

test("shows nothing while checks are required, because they decide then", () => {
  requireChecks(true);
  expect(show(OPEN)).toBeNull();
});
