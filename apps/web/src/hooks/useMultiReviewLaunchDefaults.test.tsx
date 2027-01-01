import { afterEach, beforeAll, expect, test } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { NodeScopeProvider, WindowScopeProvider } from "@/lib/node-scope/providers";
import type { MultiReviewLaunchDefaultRows } from "@/lib/backend";
import { createLaunchesApi } from "@/lib/backend/launches";
import { useMultiReviewLaunchDefaults } from "./useMultiReviewLaunchDefaults";

afterEach(cleanupNodeScopes);

function deferred() {
  let resolve!: (value: MultiReviewLaunchDefaultRows) => void;
  const promise = new Promise<MultiReviewLaunchDefaultRows>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const rows = (model: string): MultiReviewLaunchDefaultRows => ({
  reviewers: [{ agent: "codex", model }],
  reviewModel: { agent: "codex", model },
  addressFindingsModel: { agent: "codex", model },
  autoAddressFindings: false,
  autoPr: false,
});

// The coordinator contract loads with the page's first call (`lazyDomainApi`),
// which can outlast an `act` (flaky case 10989). Load it first, so each read
// below reaches the node in the tick it is made: a stale read sent later would
// get the fresh answer, and the tests would prove nothing about stale ones.
beforeAll(async () => {
  const client = new FakeNodeClient({
    invoke: { get_multi_review_launch_defaults: rows("first-call") },
  });
  await createLaunchesApi(client).getMultiReviewLaunchDefaults("first-call");
});

/** The dialog's selection, which keeps its own names for the Address Findings row. */
const selection = (defaults: MultiReviewLaunchDefaultRows) => ({
  reviewers: defaults.reviewers,
  reviewModel: defaults.reviewModel,
  fixModel: defaults.addressFindingsModel,
  autoFix: defaults.autoAddressFindings,
  autoPr: defaults.autoPr,
});

for (const transition of ["close", "reopen", "environment"] as const) {
  test(`ignores obsolete defaults after ${transition} while a read is pending`, async () => {
    const old = deferred();
    const fresh = deferred();
    const client = new FakeNodeClient({
      invoke: {
        get_multi_review_launch_defaults: () => old.promise,
      },
    });
    const { scope, windowScope } = renderInNodeScope(<div />, { client });
    const { result, rerender, unmount } = renderHook(
      ({ open, environmentId }) => useMultiReviewLaunchDefaults(open, environmentId),
      {
        initialProps: { open: true, environmentId: "first" },
        wrapper: ({ children }) => (
          <WindowScopeProvider windowScope={windowScope}>
            <NodeScopeProvider scope={scope}>{children}</NodeScopeProvider>
          </WindowScopeProvider>
        ),
      },
    );
    expect(result.current).toEqual({ status: "loading" });
    // The stale read holds the old answer before the node gets a new one.
    expect(client.calls("get_multi_review_launch_defaults")).toHaveLength(1);
    client.respond("get_multi_review_launch_defaults", () => fresh.promise);
    if (transition !== "environment") rerender({ open: false, environmentId: "first" });
    if (transition === "close") {
      await act(async () => old.resolve(rows("obsolete")));
      expect(result.current).toBeUndefined();
    } else {
      rerender({ open: true, environmentId: transition === "environment" ? "second" : "first" });
      expect(result.current).toEqual({ status: "loading" });
      await act(async () => fresh.resolve(rows("current")));
      expect(result.current).toEqual({ status: "ready", selection: selection(rows("current")) });
      await act(async () => old.resolve(rows("obsolete")));
      expect(result.current).toEqual({ status: "ready", selection: selection(rows("current")) });
      expect(
        client.calls("get_multi_review_launch_defaults").map((call) => call.args.environmentId),
      ).toEqual(["first", transition === "environment" ? "second" : "first"]);
    }
    unmount();
  });
}
