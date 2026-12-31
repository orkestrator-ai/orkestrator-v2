import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { AGENT_PLATFORMS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type {
  NativeAgentAuthState,
  NativeAgentAuthStatus,
} from "@orkestrator/protocol/native-agent";
import { AccountMachineProvider } from "./account-machine";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";

const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
let statuses: Partial<Record<AgentPlatform, NativeAgentAuthStatus>> = {};
let failRead = false;
/** The command node's answer to `invoke_on_node` (another machine), when a test sets one. */
let routed: ((command: string, args: Record<string, unknown>) => Promise<unknown>) | null = null;

mock.module("@/lib/native/backend", () => ({
  invoke: mock((command: string, args: Record<string, unknown> = {}) => {
    // The window's command scope routes another machine's commands; they are not local calls.
    if (command === "invoke_on_node" && routed) return routed(command, args);
    calls.push({ command, args });
    switch (command) {
      case "get_agent_sign_in_status":
        return failRead
          ? Promise.reject(new Error("Could not read the sign-in state"))
          : Promise.resolve(statuses[args.platform as AgentPlatform]);
      case "get_agent_account_login":
        return Promise.resolve({ state: "idle" });
      case "start_agent_account_login":
        return Promise.resolve({
          state: "pending",
          operationId: "reauth-1",
          accountId: "default",
          platform: "claude",
          mode: "reauthenticate",
          url: "https://claude.example.test/authorize",
          needsCode: true,
        });
      default:
        return Promise.resolve(undefined);
    }
  }),
}));

afterAll(() => {
  mock.module("@/lib/native/backend", () => ({ invoke: mock(() => Promise.resolve()) }));
});

const { AgentSignInCard } = await import("./AgentSignInCard");

const STATE_LABELS: Record<NativeAgentAuthState, string> = {
  "signed-in": "Signed in",
  "signed-out": "Signed out",
  "needs-auth": "Needs sign-in",
  expired: "Login expired",
  unknown: "Not confirmed",
};

const HINTS: Record<AgentPlatform, string> = {
  claude: "Sign the active Claude account in again from this card.",
  codex: "Sign in to the active Codex account here, or add another account below.",
  cursor: "",
  grok: "Open a terminal and run grok login.",
  opencode: "Sign each model provider in under Provider sign-in.",
  pi: "Open a Pi terminal tab and run /login.",
  antigravity: "Open a terminal and run agy acp --login.",
};

function fixture(platform: AgentPlatform, state: NativeAgentAuthState): NativeAgentAuthStatus {
  return {
    state,
    ...(state === "signed-in"
      ? { account: { label: `${platform}@example.test`, plan: "pro" } }
      : {}),
    signIn: {
      kind: platform === "cursor" ? "browser-url" : "terminal",
      ...(HINTS[platform] ? { hint: HINTS[platform] } : {}),
    },
    signOut: false,
  };
}

beforeEach(() => {
  routed = null;
  calls.length = 0;
  statuses = {};
  failRead = false;
});

afterEach(() => {
  routed = null;
  cleanup();
  resetReadCoordinatorForTests();
});

describe("AgentSignInCard", () => {
  const states = Object.keys(STATE_LABELS) as NativeAgentAuthState[];
  test.each(
    AGENT_PLATFORMS.flatMap((platform) => states.map((state) => [platform, state] as const)),
  )("%s shows the %s fixture without a session", async (platform, state) => {
    statuses[platform] = fixture(platform, state);
    renderInAppCommandScope(<AgentSignInCard platform={platform} />);
    const card = screen.getByRole("region", { name: new RegExp(`sign-in$`) });
    expect(await within(card).findByText(STATE_LABELS[state])).toBeTruthy();
    expect(calls).toContainEqual({ command: "get_agent_sign_in_status", args: { platform } });
    if (state === "signed-in") {
      expect(within(card).getByText(`${platform}@example.test · pro`)).toBeTruthy();
      // Nothing to do: no hint, no sign-in action.
      if (HINTS[platform])
        expect(within(card).queryByText(HINTS[platform], { exact: false }) === null).toBe(true);
      expect(within(card).queryByRole("button", { name: "Sign in to Claude" }) === null).toBe(true);
    } else {
      if (HINTS[platform])
        expect(within(card).getByText(HINTS[platform], { exact: false })).toBeTruthy();
      expect(within(card).queryByRole("button", { name: "Sign in to Claude" }) !== null).toBe(
        platform === "claude",
      );
    }
  });

  test("Claude signs the active account in again from the card", async () => {
    statuses.claude = fixture("claude", "signed-out");
    renderInAppCommandScope(<AgentSignInCard platform="claude" />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to Claude" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        command: "start_agent_account_login",
        args: { platform: "claude", reauthenticate: true },
      }),
    );
  });

  test("status and Claude reauthentication use the selected machine", async () => {
    statuses.claude = fixture("claude", "signed-out");
    const portal = mock(async (command: string, args: Record<string, unknown> = {}) => {
      expect(command).toBe("invoke_on_node");
      expect(args.nodeId).toBe("leaf");
      const result =
        args.command === "get_agent_sign_in_status"
          ? statuses.claude
          : args.command === "start_agent_account_login"
            ? {
                state: "pending",
                operationId: "remote-reauth",
                platform: "claude",
                mode: "reauthenticate",
              }
            : { state: "idle" };
      return { outcome: "ok", result };
    });
    routed = portal;
    renderInAppCommandScope(
      <AccountMachineProvider value={{ machine: "leaf", name: "Leaf" }}>
        <AgentSignInCard platform="claude" />
      </AccountMachineProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to Claude" }));
    await waitFor(() =>
      expect(
        portal.mock.calls.some(
          ([, args]) =>
            args?.command === "start_agent_account_login" &&
            (args.args as Record<string, unknown> | undefined)?.reauthenticate === true,
        ),
      ).toBe(true),
    );
    expect(calls).toEqual([]);
  });

  test("shows no login end when the account reports none", async () => {
    statuses.cursor = fixture("cursor", "signed-in");
    const { container } = renderInAppCommandScope(<AgentSignInCard platform="cursor" />);
    expect(await screen.findByText("cursor@example.test · pro")).toBeTruthy();
    expect(container.querySelector("[data-sign-in-expiry]") === null).toBe(true);
  });

  test.each([
    [{ expiresAt: "2099-12-03T10:00:00.000Z" }, "upcoming", /^Sign-in ends (?!about)/],
    [
      { expiresAt: "2099-12-03T10:00:00.000Z", expiresAtEstimated: true as const },
      "upcoming",
      /^Sign-in ends about /,
    ],
    [{ expiresAt: "2001-01-01T00:00:00.000Z" }, "ended", /^Sign-in may have ended on /],
  ])("shows the account's login end %o under its label", async (expiry, tone, text) => {
    const signedIn = fixture("cursor", "signed-in");
    statuses.cursor = { ...signedIn, account: { ...signedIn.account!, ...expiry } };
    const { container } = renderInAppCommandScope(<AgentSignInCard platform="cursor" />);
    expect(await screen.findByText("cursor@example.test · pro")).toBeTruthy();
    const line = container.querySelector("[data-sign-in-expiry]");
    expect(line?.getAttribute("data-sign-in-expiry")).toBe(tone);
    expect(line?.textContent).toMatch(text);
  });

  test("the portable worker's Grok code survives reopening Settings and its signed-in badge follows the worker", async () => {
    let state = "idle";
    let signedIn = false;
    const portal = mock(async (_command: string, args: Record<string, unknown>) => {
      expect(args.nodeId).toBe("bk_worker");
      const input = args.args as Record<string, unknown>;
      expect(input.platform).toBe("grok");
      if (args.command === "get_agent_sign_in_status")
        return {
          outcome: "ok",
          result: {
            state: signedIn ? "signed-in" : "signed-out",
            signIn: { kind: "device-code" },
            hostSignIn: { available: true },
            signOut: signedIn,
          },
        };
      if (args.command === "start_host_provider_login") {
        if (input.action === "logout") {
          signedIn = false;
          state = "succeeded";
        } else state = "pending";
      }
      return {
        outcome: "ok",
        result: {
          state,
          action: "oauth",
          operationId: "worker-1",
          ...(state === "pending"
            ? { url: "https://auth.x.ai/device", userCode: "ABCD-EFGH" }
            : {}),
        },
      };
    });
    routed = portal;
    const open = () =>
      renderInAppCommandScope(
        <AccountMachineProvider value={{ machine: "bk_worker", name: "Portable worker" }}>
          <AgentSignInCard platform="grok" />
        </AccountMachineProvider>,
      );
    const view = open();
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to Grok Build" }));
    expect(await screen.findByText("ABCD-EFGH")).toBeTruthy();
    view.unmount();
    open();
    expect(await screen.findByText("ABCD-EFGH")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open sign-in page" }));
    await waitFor(() =>
      expect(calls).toContainEqual({
        command: "open_in_browser",
        args: { url: "https://auth.x.ai/device" },
      }),
    );
    signedIn = true;
    state = "succeeded";
    expect(await screen.findByText("Signed in", {}, { timeout: 3500 })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Sign out of Grok Build" }));
    expect(await screen.findByText("Signed out")).toBeTruthy();
    expect(
      portal.mock.calls.some(([, args]) => args.command === "open_agent_sign_in_terminal"),
    ).toBe(false);
  });

  test.each(["pi", "antigravity"] as const)(
    "%s submits the browser response only to the worker",
    async (platform) => {
      let submitted = false;
      routed = async (_, args) => {
        expect(args.nodeId).toBe("bk_worker");
        if (args.command === "get_agent_sign_in_status")
          return {
            outcome: "ok",
            result: {
              state: submitted ? "signed-in" : "signed-out",
              signIn: { kind: "browser-url" },
            },
          };
        if (args.command === "submit_host_provider_login") {
          expect(args.args).toEqual({ platform, operationId: "op", code: "pasted" });
          submitted = true;
        }
        return {
          outcome: "ok",
          result: submitted
            ? { state: "succeeded" }
            : {
                state: "pending",
                operationId: "op",
                action: "oauth",
                url: "https://accounts.google.com/o/oauth2/v2/auth?state=test",
                needsCode: true,
              },
        };
      };
      renderInAppCommandScope(
        <AccountMachineProvider value={{ machine: "bk_worker", name: "Portable worker" }}>
          <AgentSignInCard platform={platform} />
        </AccountMachineProvider>,
      );
      fireEvent.change(await screen.findByLabelText("Sign-in code"), {
        target: { value: "pasted" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      expect(await screen.findByText("Signed in")).toBeTruthy();
      expect(submitted).toBe(true);
    },
  );

  test("a start whose reply was lost is recovered by reading, never by starting again", async () => {
    let starts = 0;
    let reads = 0;
    let started = false;
    routed = async (_, args) => {
      if (args.command === "get_agent_sign_in_status")
        return {
          outcome: "ok",
          result: {
            state: "signed-out",
            signIn: { kind: "device-code" },
            hostSignIn: { available: true },
          },
        };
      if (args.command === "start_host_provider_login") {
        starts++;
        started = true;
        throw new Error("connection reset");
      }
      if (args.command === "get_host_provider_login") {
        reads++;
        // The first read after the lost reply fails too.
        if (started && reads === 2) throw new Error("still offline");
        return {
          outcome: "ok",
          result: started
            ? {
                state: "pending",
                operationId: "worker-2",
                action: "oauth",
                url: "https://auth.x.ai/device",
                userCode: "WXYZ-1234",
              }
            : { state: "idle" },
        };
      }
      return { outcome: "ok", result: undefined };
    };
    renderInAppCommandScope(
      <AccountMachineProvider value={{ machine: "bk_worker", name: "Portable worker" }}>
        <AgentSignInCard platform="grok" />
      </AccountMachineProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to Grok Build" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(await screen.findByText("WXYZ-1234", {}, { timeout: 3500 })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("alert") === null).toBe(true));
    expect(starts).toBe(1);
  });

  test("a reply from the previously selected machine never shows on the next one", async () => {
    const reply = Promise.withResolvers<void>();
    routed = async (_, args) => {
      if (args.command === "get_agent_sign_in_status")
        return {
          outcome: "ok",
          result: {
            state: "signed-out",
            signIn: { kind: "device-code" },
            hostSignIn: { available: true },
          },
        };
      if (args.command === "start_host_provider_login" && args.nodeId === "bk_first") {
        await reply.promise;
        return {
          outcome: "ok",
          result: {
            state: "pending",
            operationId: "first",
            action: "oauth",
            url: "https://auth.x.ai/device",
            userCode: "FIRS-TCOD",
          },
        };
      }
      return { outcome: "ok", result: { state: "idle" } };
    };
    const view = (machine: string) => (
      <AccountMachineProvider value={{ machine, name: machine }}>
        <AgentSignInCard platform="grok" />
      </AccountMachineProvider>
    );
    const rendered = renderInAppCommandScope(view("bk_first"));
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to Grok Build" }));
    rendered.rerender(view("bk_second"));
    await act(async () => {
      reply.resolve();
      await Bun.sleep(50);
    });
    expect(screen.queryByText("FIRS-TCOD") === null).toBe(true);
    expect(await screen.findByRole("button", { name: "Sign in to Grok Build" })).toBeTruthy();
  });

  const renderOnWorker = (platform: AgentPlatform, result: Record<string, unknown>) => {
    routed = async (_, args) => ({
      outcome: "ok",
      result: args.command === "get_agent_sign_in_status" ? result : { state: "idle" },
    });
    renderInAppCommandScope(
      <AccountMachineProvider value={{ machine: "bk_worker", name: "Portable worker" }}>
        <AgentSignInCard platform={platform} />
      </AccountMachineProvider>,
    );
  };

  test.each([
    ["grok", { state: "signed-out", signIn: { kind: "device-code" }, signOut: false }],
    [
      "pi",
      {
        state: "signed-in",
        providers: [{ id: "openai", label: "openai", state: "signed-in" }],
        signIn: { kind: "browser-url" },
        signOut: false,
      },
    ],
  ] as const)(
    "%s shows why its machine cannot sign in instead of buttons that fail",
    async (platform, status) => {
      const reason = "This machine sets a store of its own. Sign in from a terminal.";
      renderOnWorker(platform, { ...status, hostSignIn: { available: false, reason } });
      expect(await screen.findByText(reason)).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Sign (in|out)|Use API key/ }) === null).toBe(
        true,
      );
      expect(screen.queryByLabelText("Pi provider") === null).toBe(true);
    },
  );

  test("Grok is not started on another machine too old to say who opens the page", async () => {
    renderOnWorker("grok", { state: "signed-out", signIn: { kind: "device-code" } });
    expect(await screen.findByText(/run grok login --device-auth/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in to Grok Build" }) === null).toBe(true);
  });

  test("Grok on this computer signs in even from a backend that does not say", async () => {
    statuses.grok = { state: "signed-out", signIn: { kind: "device-code" }, signOut: false };
    renderInAppCommandScope(<AgentSignInCard platform="grok" />);
    expect(await screen.findByRole("button", { name: "Sign in to Grok Build" })).toBeTruthy();
  });

  test("Pi explains which providers need a terminal before asking for their key", async () => {
    statuses.pi = { state: "signed-out", signIn: { kind: "browser-url" }, signOut: false };
    renderInAppCommandScope(<AgentSignInCard platform="pi" />);
    fireEvent.change(await screen.findByLabelText("Pi provider"), {
      target: { value: "amazon-bedrock" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Use API key" }));
    expect(
      screen.getByText(/needs more than an API key|asks for more than an API key/),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Pi provider API key") === null).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Save API key" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test("a provider notice and a pending cancel are shown with the sign-in", async () => {
    let cancelled = false;
    routed = async (_, args) => {
      if (args.command === "get_agent_sign_in_status")
        return {
          outcome: "ok",
          result: { state: "signed-out", signIn: { kind: "browser-url" } },
        };
      if (args.command === "cancel_host_provider_login") cancelled = true;
      return {
        outcome: "ok",
        result: {
          state: "pending",
          operationId: "op",
          action: "oauth",
          url: "https://accounts.google.com/o/oauth2/v2/auth?state=s",
          needsCode: true,
          notice: "Google may log and review prompts and responses.",
          noticeUrl: "https://ai.google.dev/gemini-api/terms#unpaid-services",
          ...(cancelled ? { cancelling: true } : {}),
        },
      };
    };
    renderInAppCommandScope(
      <AccountMachineProvider value={{ machine: "bk_worker", name: "Portable worker" }}>
        <AgentSignInCard platform="pi" />
      </AccountMachineProvider>,
    );
    expect(await screen.findByText(/Google may log and review/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unpaid Services terms" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Cancel/ }));
    expect(await screen.findByText("Cancelling…")).toBeTruthy();
  });

  test("names the terminal command for Grok and Pi on older machines", async () => {
    statuses.grok = fixture("grok", "signed-out");
    renderInAppCommandScope(<AgentSignInCard platform="grok" />);
    expect(await screen.findByText("grok login")).toBeTruthy();
  });

  test("lists signed-in providers for provider-based platforms", async () => {
    statuses.opencode = {
      state: "signed-in",
      providers: [
        { id: "anthropic", label: "anthropic", state: "signed-in", method: "oauth" },
        { id: "openai", label: "openai", state: "signed-in", method: "api-key" },
      ],
      signIn: { kind: "terminal", hint: HINTS.opencode },
      signOut: false,
    };
    renderInAppCommandScope(<AgentSignInCard platform="opencode" />);
    const list = await screen.findByRole("list", { name: "OpenCode signed-in providers" });
    expect(within(list).getByText("anthropic · oauth")).toBeTruthy();
    expect(within(list).getByText("openai · api-key")).toBeTruthy();
  });

  test("wraps the platform's own sign-in controls and re-reads on demand", async () => {
    statuses.cursor = fixture("cursor", "signed-out");
    renderInAppCommandScope(
      <AgentSignInCard platform="cursor">
        <button type="button">Sign in with Cursor</button>
      </AgentSignInCard>,
    );
    expect(await screen.findByText("Signed out")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in with Cursor" })).toBeTruthy();

    statuses.cursor = fixture("cursor", "signed-in");
    fireEvent.click(screen.getByRole("button", { name: "Refresh Cursor Agent sign-in" }));
    expect(await screen.findByText("Signed in")).toBeTruthy();
  });

  test("shows a failed read instead of a state", async () => {
    failRead = true;
    renderInAppCommandScope(<AgentSignInCard platform="codex" />);
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Could not read the sign-in state",
    );
  });
});
