/**
 * The desktop window denies `window.open` and `target="_blank"` outright
 * (`apps/desktop/electron/window.ts`), so anything this pane tried to open
 * itself would silently do nothing — which is exactly how the first version of
 * it failed. These tests pin the resulting contract: the link opens through
 * the app's own opener (`openInBrowser`), in this client's browser even when
 * another machine signs in, and the pane's fallback is a copyable URL.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CursorSdkLoginProgress } from "@/types";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import { installFakeReadCoordinator } from "@/lib/testing/read-coordinator";

const invokeCalls: Array<{ command: string; args?: Record<string, unknown> }> = [];
let progress: CursorSdkLoginProgress = {
  state: "idle",
  auth: { authenticated: false, source: "none" },
};
let statusError: Error | null = null;
let openError: Error | null = null;
/** Holds the next status read's answer until the test releases it. */
let heldStatus: Promise<CursorSdkLoginProgress> | null = null;

mock.module("@/lib/native/backend", () => ({
  invoke: mock((command: string, args?: Record<string, unknown>) => {
    invokeCalls.push({ command, args });
    if (command === "open_in_browser" && openError) return Promise.reject(openError);
    if (command === "cursor_sdk_login_status") {
      if (heldStatus) {
        const answer = heldStatus;
        heldStatus = null;
        return answer;
      }
      return statusError ? Promise.reject(statusError) : Promise.resolve(progress);
    }
    if (command === "cursor_sdk_login_start") {
      return Promise.resolve({ loginUrl: LOGIN_URL });
    }
    return Promise.resolve(undefined);
  }),
}));

afterAll(() => {
  mock.module("@/lib/native/backend", () => ({ invoke: mock(() => Promise.resolve()) }));
});

const copied: string[] = [];
mock.module("@/lib/native/clipboard", () => ({
  writeText: mock(async (text: string) => {
    copied.push(text);
  }),
}));

const { CursorSdkSignIn } = await import("./CursorSdkSignIn");

/**
 * Mount and let the pane's initial status read settle.
 *
 * The component fetches on mount, so rendering bare leaves a pending setState
 * that React reports as an unwrapped act() update.
 */
async function mount(
  credentialRevision = "false:none",
  onCredentialChange?: () => void,
): Promise<ReturnType<typeof render>> {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      <CursorSdkSignIn
        credentialRevision={credentialRevision}
        onCredentialChange={onCredentialChange}
      />,
    );
  });
  return view;
}

const LOGIN_URL = "https://cursor.com/login?challenge=abc";

const pendingProgress: CursorSdkLoginProgress = {
  state: "pending",
  loginUrl: LOGIN_URL,
  auth: { authenticated: false, source: "none" },
};

beforeEach(() => {
  invokeCalls.length = 0;
  copied.length = 0;
  statusError = null;
  openError = null;
  heldStatus = null;
  progress = { state: "idle", auth: { authenticated: false, source: "none" } };
});

afterEach(() => {
  cleanup();
  resetReadCoordinatorForTests();
});

describe("starting a sign-in", () => {
  test("starts it on the backend and opens its link in this client, never with window.open", async () => {
    const openCalls: unknown[] = [];
    const originalOpen = window.open;
    // A pane that called this would look like it worked everywhere except the
    // one place it has to: the desktop window.
    window.open = ((...args: unknown[]) => {
      openCalls.push(args);
      return null;
    }) as typeof window.open;

    try {
      await mount();
      await waitFor(() =>
        expect(invokeCalls.some((c) => c.command === "cursor_sdk_login_status")).toBe(true),
      );

      progress = pendingProgress;
      fireEvent.click(screen.getByRole("button", { name: /Sign in with Cursor/ }));

      await waitFor(() =>
        expect(invokeCalls.find((c) => c.command === "open_in_browser")?.args).toEqual({
          url: LOGIN_URL,
        }),
      );
      // The machine signing in may be another one: its own desktop stays closed.
      expect(invokeCalls.find((c) => c.command === "cursor_sdk_login_start")?.args).toEqual({
        openBrowser: false,
      });
      expect(openCalls).toHaveLength(0);
    } finally {
      window.open = originalOpen;
    }
  });
});

describe("an address the start returned", () => {
  const click = () => fireEvent.click(screen.getByRole("button", { name: /Sign in with Cursor/ }));

  test("stays with its copy button when the page and the status read both fail", async () => {
    const { clock } = installFakeReadCoordinator();
    await mount();
    await act(async () => void (await clock.advance(0)));
    statusError = new Error("backend restarting");
    openError = new Error("no browser");
    await act(async () => click());
    await act(async () => void (await clock.advance(0)));

    expect(await screen.findByText(LOGIN_URL)).toBeDefined();
    expect(await screen.findByText(/Could not open the page here/)).toBeDefined();
    expect(screen.getByRole("button", { name: /Copy link/ })).toBeDefined();
    expect(await screen.findByText("backend restarting")).toBeDefined();
    expect(screen.getByText(LOGIN_URL)).toBeDefined();

    // Polling carries on past the failure, to the end of the login.
    statusError = null;
    progress = {
      state: "authenticated",
      auth: { authenticated: true, source: "stored-login", email: "user@example.com" },
    };
    await act(async () => void (await clock.advance(60_000)));
    expect(await screen.findByText(/Signed in as user@example.com/)).toBeDefined();
    expect(screen.queryByText(LOGIN_URL) === null).toBe(true);
    expect(screen.queryByText(/Could not open the page here/) === null).toBe(true);
  });

  test("is not taken away by a status read from before the start", async () => {
    const before = Promise.withResolvers<CursorSdkLoginProgress>();
    heldStatus = before.promise;
    await mount();
    progress = pendingProgress;
    await act(async () => click());
    expect(await screen.findByText(LOGIN_URL)).toBeDefined();
    const seen: boolean[] = [];
    const observer = new MutationObserver(() =>
      seen.push(document.body.textContent!.includes(LOGIN_URL)),
    );
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    await act(async () => {
      before.resolve({ state: "idle", auth: { authenticated: false, source: "none" } });
      await Bun.sleep(20);
    });
    observer.disconnect();
    expect(seen.every(Boolean)).toBe(true);
    expect(screen.getByText(LOGIN_URL)).toBeDefined();
  });
});

describe("the pending fallback", () => {
  test("offers the URL as copyable text rather than a dead link", async () => {
    progress = pendingProgress;
    await mount();

    await waitFor(() => expect(screen.getByText(/Waiting for you to finish/)).toBeDefined());
    // No anchor: one would render as clickable and do nothing in the desktop app.
    expect(document.querySelectorAll('a[target="_blank"]').length).toBe(0);
    expect(screen.getByText(LOGIN_URL)).toBeDefined();
  });

  test("copies the URL through the clipboard helper both hosts share", async () => {
    progress = pendingProgress;
    await mount();

    await waitFor(() => expect(screen.getByRole("button", { name: /Copy link/ })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: /Copy link/ }));

    await waitFor(() => expect(copied).toEqual([LOGIN_URL]));
    await waitFor(() => expect(screen.getByRole("button", { name: /Link copied/ })).toBeDefined());
  });

  test("disables the sign-in button while a login is already in flight", async () => {
    progress = pendingProgress;
    await mount();

    await waitFor(() => {
      const button = screen.getByRole("button", { name: /Sign in with Cursor/ });
      expect((button as HTMLButtonElement).disabled).toBe(true);
    });
  });

  test("cancels the backend-owned login flow", async () => {
    progress = pendingProgress;
    await mount();

    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(invokeCalls.some((call) => call.command === "cursor_sdk_login_cancel")).toBe(true),
    );
  });

  test("offers cancel while the login is still starting", async () => {
    progress = { state: "pending", auth: { authenticated: false, source: "none" } };
    await mount();

    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(invokeCalls.some((call) => call.command === "cursor_sdk_login_cancel")).toBe(true),
    );
  });

  test("polls a pending flow through to authenticated", async () => {
    progress = pendingProgress;
    await mount();
    progress = {
      state: "authenticated",
      auth: { authenticated: true, source: "stored-login", email: "user@example.com" },
    };

    await waitFor(() => expect(screen.getByText(/Signed in as user@example.com/)).toBeDefined(), {
      timeout: 2_500,
    });
  });
});

describe("reporting which credential is in play", () => {
  test("names a stored login and offers to sign out of it", async () => {
    progress = {
      state: "idle",
      auth: { authenticated: true, source: "stored-login", email: "user@example.com" },
    };
    await mount();

    await waitFor(() => expect(screen.getByText(/Signed in as user@example.com/)).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: /Sign out/ }));
    await waitFor(() =>
      expect(invokeCalls.some((call) => call.command === "cursor_sdk_logout")).toBe(true),
    );
  });

  test("says when an API key is being used instead, and offers no sign-out", async () => {
    progress = {
      state: "idle",
      auth: { authenticated: true, source: "api-key-env" },
    };
    await mount();

    await waitFor(() =>
      expect(screen.getByText(/Using CURSOR_API_KEY from the environment/)).toBeDefined(),
    );
    // Signing out would not remove an inherited key, so the control is absent
    // rather than present and ineffective.
    expect(screen.queryByRole("button", { name: /Sign out/ }) === null).toBe(true);
  });

  test("explains how to remove a host snapshot without environment-key advice", async () => {
    progress = { state: "idle", auth: { authenticated: true, source: "host-snapshot" } };
    await mount();
    await waitFor(() =>
      expect(screen.getByText(/Remove Cursor from this test profile/)).toBeDefined(),
    );
    expect(screen.queryByText(/CURSOR_API_KEY/) === null).toBe(true);
    expect(screen.queryByRole("button", { name: /Sign out/ }) === null).toBe(true);
  });

  test("surfaces a failed login without pretending it is still pending", async () => {
    progress = {
      state: "failed",
      error: "Cursor sign-in did not complete",
      auth: { authenticated: false, source: "none" },
    };
    await mount();

    await waitFor(() => expect(screen.getByText(/did not complete/)).toBeDefined());
    expect(screen.queryByText(/Waiting for you to finish/) === null).toBe(true);
  });

  test("refreshes when the stored API-key configuration changes", async () => {
    const view = await mount("false:none");
    await waitFor(() => expect(screen.getByText("Not signed in")).toBeDefined());

    progress = {
      state: "idle",
      auth: { authenticated: true, source: "api-key-config" },
    };
    view.rerender(<CursorSdkSignIn credentialRevision="true:config" />);

    await waitFor(() => expect(screen.getByText("Using the stored Cursor API key")).toBeDefined());
  });

  test("clears a transient status error after a successful refresh", async () => {
    statusError = new Error("backend restarting");
    const view = await mount("false:none");
    await waitFor(() => expect(screen.getByText("backend restarting")).toBeDefined());

    statusError = null;
    progress = { state: "idle", auth: { authenticated: false, source: "none" } };
    view.rerender(<CursorSdkSignIn credentialRevision="false:cleared" />);

    await waitFor(() => expect(screen.queryByText("backend restarting") === null).toBe(true));
  });
});

describe("credential-change notifications", () => {
  test("does not notify while the resolved credential is unchanged", async () => {
    const onChange = mock(() => {});
    progress = { state: "idle", auth: { authenticated: false, source: "none" } };
    await mount("false:none", onChange);

    await waitFor(() => expect(screen.getByText("Not signed in")).toBeDefined());
    expect(onChange).not.toHaveBeenCalled();
  });

  test("notifies once a completed login changes the credential", async () => {
    const onChange = mock(() => {});
    progress = pendingProgress;
    await mount("false:none", onChange);

    progress = {
      state: "authenticated",
      auth: { authenticated: true, source: "stored-login", email: "user@example.com" },
    };
    await waitFor(() => expect(onChange).toHaveBeenCalled(), { timeout: 2_500 });
  });

  test("notifies when signing out clears the stored login", async () => {
    const onChange = mock(() => {});
    progress = {
      state: "idle",
      auth: { authenticated: true, source: "stored-login", email: "user@example.com" },
    };
    await mount("true:stored", onChange);
    await waitFor(() => expect(screen.getByText(/Signed in as user@example.com/)).toBeDefined());
    expect(onChange).not.toHaveBeenCalled();

    progress = { state: "idle", auth: { authenticated: false, source: "none" } };
    fireEvent.click(screen.getByRole("button", { name: /Sign out/ }));

    await waitFor(() => expect(onChange).toHaveBeenCalled());
  });
});

describe("pending-login observation", () => {
  const statusCalls = () =>
    invokeCalls.filter((call) => call.command === "cursor_sdk_login_status").length;

  test("polls only while pending, hidden pauses it, and closing settings never cancels", async () => {
    const { clock, document: fakeDocument } = installFakeReadCoordinator();
    progress = pendingProgress;
    const view = await mount();
    await act(async () => {
      await clock.advance(0);
    });
    const afterMount = statusCalls();
    await act(async () => {
      await clock.advance(4_500);
    });
    expect(statusCalls()).toBe(afterMount + 3);

    act(() => fakeDocument.setVisibility("hidden"));
    await act(async () => {
      await clock.advance(30_000);
    });
    expect(statusCalls()).toBe(afterMount + 3);
    act(() => fakeDocument.setVisibility("visible"));
    await act(async () => {
      await clock.advance(1_000);
    });
    expect(statusCalls()).toBe(afterMount + 4);

    view.unmount();
    await act(async () => {
      await clock.advance(30_000);
    });
    expect(statusCalls()).toBe(afterMount + 4);
    // Removing the observation is not a cancellation: the backend owns it.
    expect(invokeCalls.some((call) => call.command === "cursor_sdk_login_cancel")).toBe(false);
  });

  test("settled logins schedule nothing", async () => {
    const { clock } = installFakeReadCoordinator();
    await mount();
    await act(async () => {
      await clock.advance(0);
    });
    const afterMount = statusCalls();
    await act(async () => {
      await clock.advance(60_000);
    });
    expect(statusCalls()).toBe(afterMount);
  });
});
