import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { mockToastError, resetSonnerMocks } from "../../../../../tests/mocks/sonner";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { watchCoordinatorPullRequest } from "@/lib/backend/coordinator";
import { invoke } from "@/lib/native/backend";
import {
  CoordinatorPullRequestWatchProvider,
  resetCoordinatorPullRequestWatchReports,
} from "@/lib/coordinator-pull-request-watch";
import type { PeerMailPresentation } from "@/lib/chat/native-message-types";
import { PullRequestOpenerProvider } from "@/lib/pull-request-opener";
import {
  PullRequestUpdateNotice,
  watchedPullRequestRef,
  watchedPullRequestSummary,
} from "./PullRequestUpdateNotice";

function mail(overrides: Partial<PeerMailPresentation> = {}): PeerMailPresentation {
  return {
    messageId: "mail-1",
    kind: "notice",
    sender: "Orkestrator workflow",
    subject: "PR #12 updated: Add the watch",
    warning: "Orkestrator status notice.",
    body: [
      'Pull request #12 "Add the watch" in acme/app: checks passing, approved.',
      "URL: https://github.com/acme/app/pull/12",
      "",
      "This is for awareness only.",
    ].join("\n"),
    notice: {
      resource: { kind: "watched-pull-request", id: "acme/app#12", label: "Add the watch" },
      state: "pr-updated",
      tone: "info",
    },
    ...overrides,
  };
}

// The coordinator contract loads with the page's first call (`lazyDomainApi`).
// Load it first, as opening the coordinator does in the app, so each report
// below reaches `invoke` in the tick it is made.
beforeAll(async () => {
  await watchCoordinatorPullRequest(
    "first-call",
    { owner: "acme", repo: "app", number: 1 },
    "opened",
  ).catch(() => undefined);
});

describe("PullRequestUpdateNotice", () => {
  afterEach(() => {
    cleanup();
    resetCoordinatorPullRequestWatchReports();
  });

  test("is one quiet line with the number, title and what changed", () => {
    const { container } = renderInAppCommandScope(
      <PullRequestUpdateNotice mail={mail()} timestampLabel="10:04" />,
    );
    const row = container.querySelector<HTMLElement>("[data-pr-update-notice]")!;
    expect(row.textContent).toBe("PR #12updated· Add the watch· checks passing, approved10:04");
    // Not a mail tile: no expandable body, no conversation button.
    expect(container.querySelector("[data-mail-tile]") === null).toBe(true);
    expect(container.querySelector("[data-mail-body]") === null).toBe(true);
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  test("the number opens the pull request in the app", () => {
    const open = mock(() => true);
    renderInAppCommandScope(
      <PullRequestOpenerProvider open={open}>
        <PullRequestUpdateNotice mail={mail()} />
      </PullRequestOpenerProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "PR #12" }));
    expect(open).toHaveBeenCalledWith({ owner: "acme", repo: "app", number: 12 }, undefined);
  });

  test.each([{}, { metaKey: true }, { ctrlKey: true }])(
    "notice opens register a watch, including modifiers %j",
    (modifiers) => {
      const nativeInvoke = invoke as ReturnType<typeof mock>;
      nativeInvoke.mockClear();
      const open = mock(() => true);
      renderInAppCommandScope(
        <CoordinatorPullRequestWatchProvider projectId="project-a">
          <PullRequestOpenerProvider open={open}>
            <PullRequestUpdateNotice
              mail={mail({ notice: { ...mail().notice!, state: "pr-closed" } })}
            />
          </PullRequestOpenerProvider>
        </CoordinatorPullRequestWatchProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "PR #12" }), modifiers);
      expect(
        nativeInvoke.mock.calls
          .filter((call) => call[0] === "watch_coordinator_pull_request")
          .map((call) => call[1]),
      ).toContainEqual({
        projectId: "project-a",
        owner: "acme",
        repo: "app",
        number: 12,
        source: "opened",
      });
      expect(open).toHaveBeenCalledTimes("metaKey" in modifiers || "ctrlKey" in modifiers ? 0 : 1);
    },
  );

  test("a pull request page that cannot open shows its address", async () => {
    const { orkestrator, orkestratorGateway } = window;
    resetSonnerMocks();
    const logs = captureLogs();
    // A desktop window on another machine's backend, with no page opener.
    window.orkestratorGateway = { enabled: true, desktop: true };
    window.orkestrator = { ...orkestrator, shell: undefined } as typeof window.orkestrator;
    try {
      renderInAppCommandScope(<PullRequestUpdateNotice mail={mail()} />);
      fireEvent.click(screen.getByRole("button", { name: "PR #12" }), { metaKey: true });
      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith(
          "Could not open the page here",
          expect.objectContaining({ description: "https://github.com/acme/app/pull/12" }),
        ),
      );
      expect(logs.records()).toContainEqual(
        expect.objectContaining({ level: "error", area: "web.page", event: "open-failed" }),
      );
    } finally {
      logs.restore();
      window.orkestrator = orkestrator;
      window.orkestratorGateway = orkestratorGateway;
    }
  });

  test("a deleted pull request reads as one quiet line too", () => {
    const deleted = mail({
      body: 'Pull request #12 "Add the watch" in acme/app: deleted from GitHub.\nURL: x',
      notice: { ...mail().notice!, state: "pr-gone", tone: "info" },
    });
    expect(watchedPullRequestSummary(deleted)).toBe("deleted from GitHub");
    expect(watchedPullRequestSummary({ ...deleted, body: "Something else" })).toBe(
      "no longer available",
    );
  });

  test("a row with only the subject says what changed", () => {
    expect(
      watchedPullRequestSummary(
        mail({ body: "PR #12 updated (checks passing, approved): Add (more) in acme/app: x" }),
      ),
    ).toBe("checks passing, approved");
  });

  test("falls back to the state when the body has no summary", () => {
    expect(
      watchedPullRequestSummary(
        mail({
          body: "Something else",
          notice: { ...mail().notice!, state: "pr-merged", tone: "success" },
        }),
      ),
    ).toBe("merged");
    expect(watchedPullRequestRef("acme/app#12")).toEqual({
      owner: "acme",
      repo: "app",
      number: 12,
    });
    expect(watchedPullRequestRef("acme/app#0")).toBeNull();
    expect(watchedPullRequestRef("../x#1")).toBeNull();
  });
});

test("renders a linkless merged notice for a non-GitHub host", () => {
  const { container, unmount } = renderInAppCommandScope(
    <PullRequestUpdateNotice
      mail={mail({
        body: "The pull request for this environment's branch was merged.\nURL: https://git.example.com/acme/widgets/pull/7",
        notice: {
          resource: {
            kind: "watched-pull-request",
            id: "https://git.example.com/acme/widgets/pull/7",
          },
          state: "pr-merged",
          tone: "success",
        },
      })}
      timestampLabel="10:04"
    />,
  );
  expect(container.querySelector("[data-pr-update-notice]")?.textContent).toContain("merged");
  expect(container.querySelector("a, button") === null).toBe(true);
  unmount();
});
