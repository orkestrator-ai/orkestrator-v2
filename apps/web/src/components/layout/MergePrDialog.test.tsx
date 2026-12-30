import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, mock, spyOn, test, type Mock } from "bun:test";
import { toast } from "sonner";
import { invoke } from "@/lib/native/backend";
import { MergePrDialog, type MergePrDialogProps } from "./MergePrDialog";

import { prMergeability } from "@/lib/pr-target-mismatch";

afterEach(cleanup);

function props(overrides: Partial<MergePrDialogProps> = {}): MergePrDialogProps {
  return {
    open: true,
    onOpenChange: () => {},
    mergeability: "mergeable",
    sourceBranch: "feature",
    targetBranch: "main",
    deletesBranch: true,
    mergeError: null,
    merge: { disabledReason: null, onMerge: () => {} },
    resolve: { disabledReason: null, busy: false, onResolve: () => {}, onConfigure: null },
    autoMergeCleanup: {
      disabledReason: null,
      active: false,
      saving: false,
      hold: null,
      onArm: () => {},
    },
    ...overrides,
  };
}

function options() {
  return within(screen.getByRole("group", { name: "Merge options" }));
}

const invokeMock = invoke as unknown as Mock<(...args: unknown[]) => Promise<unknown>>;
const pullRequest = {
  url: "https://github.com/acme/repo/pull/3100",
  title: "fix(tests): cut timing flakes and name isolated browser specs",
};

describe("the pull request link", () => {
  const link = () => screen.getByTestId("merge-pull-request-link");

  afterEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(() => Promise.resolve());
  });

  test("names the number and title, and opens GitHub with the window left open", async () => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async () => undefined);
    const onOpenChange = mock((_open: boolean) => {});
    const onMerge = mock(() => {});
    render(
      <MergePrDialog
        {...props({ pullRequest, onOpenChange, merge: { disabledReason: null, onMerge } })}
      />,
    );
    expect(
      screen.getByRole("link", {
        name: `#3100 ${pullRequest.title} (opens the pull request on GitHub)`,
      }),
    ).toBe(link());
    expect(link().getAttribute("href")).toBe(pullRequest.url);
    // The desktop window refuses new windows, so the browser must not try one.
    let followed = true;
    await act(async () => {
      followed = fireEvent.click(link());
    });
    expect(followed).toBe(false);
    await waitFor(() =>
      expect(invokeMock.mock.calls).toContainEqual(["open_in_browser", { url: pullRequest.url }]),
    );
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onMerge).not.toHaveBeenCalled();
    expect(options().getByRole("button", { name: "Merge PR" })).toBeTruthy();
  });

  test("a middle-click opens GitHub too, and a right-click does not", async () => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async () => undefined);
    const onOpenChange = mock((_open: boolean) => {});
    render(<MergePrDialog {...props({ pullRequest, onOpenChange })} />);
    const press = (button: number) =>
      fireEvent(link(), new MouseEvent("auxclick", { button, bubbles: true, cancelable: true }));
    const opened = () => invokeMock.mock.calls.filter(([command]) => command === "open_in_browser");
    expect(press(2)).toBe(true);
    expect(press(1)).toBe(false);
    await waitFor(() => expect(opened()).toEqual([["open_in_browser", { url: pullRequest.url }]]));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(options().getByRole("button", { name: "Merge PR" })).toBeTruthy();
  });

  test("always leads to the pull request's own page on github.com", async () => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async () => undefined);
    const url = `${pullRequest.url.replace("github.com", "www.github.com")}/files?w=1#top`;
    render(<MergePrDialog {...props({ pullRequest: { ...pullRequest, url } })} />);
    expect(link().getAttribute("href")).toBe(pullRequest.url);
    fireEvent.click(link());
    await waitFor(() =>
      expect(invokeMock.mock.calls).toContainEqual(["open_in_browser", { url: pullRequest.url }]),
    );
  });

  test.each([
    "https://example.invalid/github.com/acme/repo/pull/3100",
    "https://github.com@example.invalid/acme/repo/pull/3100",
    "http://github.com/acme/repo/pull/3100",
    "not a url",
  ])("offers no link for %s, which is not a GitHub pull request", (url) => {
    render(<MergePrDialog {...props({ pullRequest: { ...pullRequest, url } })} />);
    expect(screen.queryByRole("link") === null).toBe(true);
    expect(screen.queryByTestId("merge-pull-request-link") === null).toBe(true);
    expect(screen.getByRole("alertdialog").textContent).toContain(pullRequest.title);
    expect(screen.getByRole("alertdialog").textContent).not.toContain("on GitHub");
  });

  test("shows the number alone while the title is not known", () => {
    const view = render(
      <MergePrDialog {...props({ pullRequest: { url: pullRequest.url, title: null } })} />,
    );
    expect(
      screen.getByRole("link", { name: "#3100 (opens the pull request on GitHub)" }),
    ).toBeTruthy();
    view.rerender(<MergePrDialog {...props({ pullRequest: null })} />);
    expect(screen.queryByRole("link") === null).toBe(true);
  });

  test("says so when the browser cannot be opened", async () => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async () => {
      throw new Error("no browser");
    });
    const error = spyOn(toast, "error").mockImplementation(() => "toast");
    try {
      render(<MergePrDialog {...props({ pullRequest })} />);
      fireEvent.click(link());
      await waitFor(() => expect(error).toHaveBeenCalledWith("Could not open the pull request"));
    } finally {
      error.mockRestore();
    }
  });

  test("Cancel keeps the first focus, in the options and in the confirmation", async () => {
    render(
      <MergePrDialog
        {...props({ pullRequest, targetMismatch: { actual: "dev", configured: "main" } })}
      />,
    );
    const cancelFocused = () =>
      waitFor(() =>
        expect(document.activeElement === screen.getByRole("button", { name: "Cancel" })).toBe(
          true,
        ),
      );
    await cancelFocused();
    link().focus();
    expect(document.activeElement === link()).toBe(true);

    fireEvent.click(options().getByRole("button", { name: "Merge PR" }));
    const confirmation = screen.getByTestId("merge-non-target-confirmation");
    expect(within(confirmation).getByTestId("merge-pull-request-link").textContent).toContain(
      `#3100 ${pullRequest.title}`,
    );
    await cancelFocused();
  });
});

describe("prMergeability", () => {
  test("maps GitHub's conflict reading onto the button's three states", () => {
    expect(prMergeability(false)).toBe("mergeable");
    expect(prMergeability(true)).toBe("conflicts");
    expect(prMergeability(null)).toBe("checking");
    expect(prMergeability(undefined)).toBe("checking");
  });
});

describe("MergePrDialog", () => {
  test("offers merge, merge & cleanup, resolve and auto-merge & cleanup", () => {
    const onMerge = mock(() => {});
    const onArm = mock(() => {});
    render(
      <MergePrDialog
        {...props({
          merge: { disabledReason: null, onMerge },
          autoMergeCleanup: { ...props().autoMergeCleanup, onArm },
        })}
      />,
    );
    fireEvent.click(options().getByRole("button", { name: "Merge PR" }));
    expect(onMerge).toHaveBeenLastCalledWith(false);
    fireEvent.click(options().getByRole("button", { name: "Merge & Cleanup" }));
    expect(onMerge).toHaveBeenLastCalledWith(true);
    fireEvent.click(options().getByRole("button", { name: "Auto-merge & Cleanup" }));
    expect(onArm).toHaveBeenCalledTimes(1);
    expect(options().getByRole("button", { name: "Resolve" })).toBeTruthy();
  });

  test("a wait auto-merge cannot end by itself is named before the user chooses", () => {
    render(
      <MergePrDialog
        {...props({
          autoMergeCleanup: {
            ...props().autoMergeCleanup,
            hold: { message: "2 checks failed", transient: false },
          },
        })}
      />,
    );
    expect(options().getByRole("note").textContent).toBe("Auto-merge will wait: 2 checks failed");
  });

  test("a wait that ends on its own adds no note", () => {
    render(
      <MergePrDialog
        {...props({
          autoMergeCleanup: {
            ...props().autoMergeCleanup,
            hold: { message: "2 checks running", transient: true },
          },
        })}
      />,
    );
    expect(options().queryByRole("note") === null).toBe(true);
  });

  test("a disabled option says why in place of its description", () => {
    render(
      <MergePrDialog
        {...props({
          autoMergeCleanup: {
            ...props().autoMergeCleanup,
            disabledReason: "Never deleted.",
          },
        })}
      />,
    );
    const button = options().getByRole("button", {
      name: "Auto-merge & Cleanup",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(options().getByText("Never deleted.")).toBeTruthy();
  });

  test("leaves out Resolve and Merge & Cleanup where the surface cannot offer them", () => {
    const onMerge = mock(() => {});
    render(
      <MergePrDialog
        {...props({
          merge: { disabledReason: null, onMerge, offerCleanup: false },
          resolve: null,
        })}
      />,
    );
    expect(options().queryByRole("button", { name: "Resolve" }) === null).toBe(true);
    expect(options().queryByRole("button", { name: "Merge & Cleanup" }) === null).toBe(true);
    expect(options().getByRole("button", { name: "Auto-merge & Cleanup" })).toBeTruthy();
    fireEvent.click(options().getByRole("button", { name: "Merge PR" }));
    expect(onMerge).toHaveBeenLastCalledWith(false);
  });

  describe("into a branch other than the project's target", () => {
    const targetMismatch = { actual: "dev", configured: "main" };

    test("warns in the options and asks before merging", () => {
      const onMerge = mock(() => {});
      render(
        <MergePrDialog {...props({ targetMismatch, merge: { disabledReason: null, onMerge } })} />,
      );
      expect(screen.getByTestId("merge-target-mismatch").textContent).toContain(
        "This pull request targets dev, not main",
      );
      fireEvent.click(options().getByRole("button", { name: "Merge & Cleanup" }));
      expect(onMerge).not.toHaveBeenCalled();
      const confirmation = screen.getByTestId("merge-non-target-confirmation");
      expect(within(confirmation).getByText("Merge into non-target branch?")).toBeTruthy();
      expect(confirmation.textContent).toContain("Do you wish to accept?");
      fireEvent.click(within(confirmation).getByRole("button", { name: "Accept and merge" }));
      expect(onMerge).toHaveBeenLastCalledWith(true);
    });

    test("cancelling the question returns to the options without merging", () => {
      const onMerge = mock(() => {});
      const onOpenChange = mock((_open: boolean) => {});
      render(
        <MergePrDialog
          {...props({ targetMismatch, onOpenChange, merge: { disabledReason: null, onMerge } })}
        />,
      );
      fireEvent.click(options().getByRole("button", { name: "Merge PR" }));
      fireEvent.click(
        within(screen.getByTestId("merge-non-target-confirmation")).getByRole("button", {
          name: "Cancel",
        }),
      );
      expect(onMerge).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(options().getByRole("button", { name: "Merge PR" })).toBeTruthy();
    });

    test("arming Auto-merge & Cleanup asks too", () => {
      const onArm = mock(() => {});
      render(
        <MergePrDialog
          {...props({
            targetMismatch,
            autoMergeCleanup: { ...props().autoMergeCleanup, onArm },
          })}
        />,
      );
      fireEvent.click(options().getByRole("button", { name: "Auto-merge & Cleanup" }));
      expect(onArm).not.toHaveBeenCalled();
      fireEvent.click(
        within(screen.getByTestId("merge-non-target-confirmation")).getByRole("button", {
          name: "Accept and turn on auto-merge",
        }),
      );
      expect(onArm).toHaveBeenCalledTimes(1);
    });

    test("a reopened dialog starts at the options, not the question", () => {
      const { rerender } = render(<MergePrDialog {...props({ targetMismatch })} />);
      fireEvent.click(options().getByRole("button", { name: "Merge PR" }));
      expect(screen.getByTestId("merge-non-target-confirmation")).toBeTruthy();
      rerender(<MergePrDialog {...props({ targetMismatch, open: false })} />);
      rerender(<MergePrDialog {...props({ targetMismatch, open: true })} />);
      expect(screen.queryByTestId("merge-non-target-confirmation") === null).toBe(true);
      expect(options().getByRole("button", { name: "Merge PR" })).toBeTruthy();
    });
  });

  test("a matching target merges without a question", () => {
    const onMerge = mock(() => {});
    render(
      <MergePrDialog
        {...props({ targetMismatch: null, merge: { disabledReason: null, onMerge } })}
      />,
    );
    expect(screen.queryByTestId("merge-target-mismatch") === null).toBe(true);
    fireEvent.click(options().getByRole("button", { name: "Merge PR" }));
    expect(onMerge).toHaveBeenLastCalledWith(false);
  });
});

test("discards confirmation after a different PR with the same destination is selected", () => {
  const mismatch = { actual: "release", configured: "main" };
  const onMerge = mock(() => {});
  const shared = props({ targetMismatch: mismatch, merge: { disabledReason: null, onMerge } });
  const view = render(<MergePrDialog {...shared} prIdentity="environment-a/pr-1" />);
  fireEvent.click(options().getByRole("button", { name: "Merge PR" }));
  expect(screen.getByRole("button", { name: "Accept and merge" })).toBeTruthy();
  view.rerender(<MergePrDialog {...shared} prIdentity="environment-b/pr-2" />);
  expect(options().getByRole("button", { name: "Merge PR" })).toBeTruthy();
  expect(onMerge).not.toHaveBeenCalled();
});

test("a cleared and restored mismatch requires a new selection", () => {
  const shared = props({ targetMismatch: { actual: "release", configured: "main" } });
  const view = render(<MergePrDialog {...shared} />);
  fireEvent.click(options().getByRole("button", { name: "Merge PR" }));
  view.rerender(<MergePrDialog {...shared} targetMismatch={null} />);
  expect(options().getByRole("button", { name: "Merge PR" })).toBeTruthy();
  view.rerender(<MergePrDialog {...shared} />);
  expect(options().getByRole("button", { name: "Merge PR" })).toBeTruthy();
});

test("shows an unknown destination and disables both merge actions", () => {
  render(<MergePrDialog {...props({ targetBranch: null })} />);
  expect(screen.getByRole("alertdialog").textContent).toContain(
    "Waiting for GitHub to report the destination branch.",
  );
  for (const name of ["Merge PR", "Merge & Cleanup", "Auto-merge & Cleanup"]) {
    expect((options().getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
  }
});
