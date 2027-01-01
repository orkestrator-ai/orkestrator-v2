import { describe, expect, test } from "bun:test";
import path from "node:path";
import type { AgentAccountsSnapshot } from "@orkestrator/protocol/agent-accounts";
import {
  AUTH_SECRET_CANARIES,
  expectAuthStatusShape,
  expectNoCanary,
} from "../../../../tests/helpers/auth-secret-canaries.js";
import {
  providersFromCredentialStore,
  readAgentSignInStatus,
  SETTINGS_SIGN_IN_ROUTES,
  type AgentSignInStatusDependencies,
} from "./agent-sign-in-status.js";
import type { CursorSdkAuthStatus } from "./cursor-sdk-bridge.js";

const HOME = "/home/tester";

function accounts(
  signedIn: { claude: boolean; codex: boolean },
  activeCodex = "default",
): AgentAccountsSnapshot {
  return {
    active: { claude: "default", codex: activeCodex },
    accounts: [
      {
        id: "default",
        platform: "claude",
        label: "Host login",
        isDefault: true,
        isActive: true,
        signedIn: signedIn.claude,
        identity: { email: "dev@example.test", plan: "max" },
      },
      {
        id: "default",
        platform: "codex",
        label: "Host login",
        isDefault: true,
        isActive: activeCodex === "default",
        signedIn: true,
        identity: {},
      },
      {
        id: "added",
        platform: "codex",
        label: "work@example.test",
        isDefault: false,
        isActive: activeCodex === "added",
        signedIn: signedIn.codex,
        identity: { plan: "pro" },
      },
    ],
  };
}

function deps(
  overrides: Partial<AgentSignInStatusDependencies> & { files?: Record<string, string> } = {},
): AgentSignInStatusDependencies {
  const files = overrides.files ?? {};
  return {
    listAccounts: async () => accounts({ claude: true, codex: true }),
    cursorStatus: async (): Promise<CursorSdkAuthStatus> => ({
      authenticated: false,
      source: "none",
    }),
    env: {},
    home: HOME,
    readText: async (filePath) => files[filePath],
    ...overrides,
  };
}

/** A credential store shaped like Pi's and OpenCode's, every value a planted secret. */
const STORE = JSON.stringify({
  anthropic: {
    type: "oauth",
    access: AUTH_SECRET_CANARIES.accessToken,
    refresh: AUTH_SECRET_CANARIES.refreshToken,
  },
  openai: { type: "api", key: AUTH_SECRET_CANARIES.openAiApiKey },
  "../escape": { type: "api", key: AUTH_SECRET_CANARIES.anthropicApiKey },
  [AUTH_SECRET_CANARIES.xaiApiKey]: { type: "api" },
  notAnEntry: AUTH_SECRET_CANARIES.claudeOAuthToken,
});

const GROK_LOGIN = '{"grok":{"access_token":"fixture"}}';

describe("settings sign-in status, read without a session", () => {
  test("only Antigravity provider evidence confirms sign-in in Settings", async () => {
    const file = path.join(HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    expect(
      await readAgentSignInStatus("antigravity", deps({ files: { [file]: "{}" } })),
    ).toMatchObject({
      state: "unknown",
      signIn: { kind: "browser-url" },
    });
    expect(
      await readAgentSignInStatus(
        "antigravity",
        deps({ antigravityStatus: async () => "signed-in" }),
      ),
    ).toMatchObject({ state: "signed-in" });
  });

  test.each([
    [true, "signed-in"],
    [false, "signed-out"],
  ] as const)("Claude reports the active account's login (%p)", async (signedIn, state) => {
    const status = await readAgentSignInStatus(
      "claude",
      deps({ listAccounts: async () => accounts({ claude: signedIn, codex: true }) }),
    );
    expectAuthStatusShape(status);
    expect(status).toEqual({
      state,
      account: { label: "Host login", plan: "max" },
      signIn: SETTINGS_SIGN_IN_ROUTES.claude,
      signOut: false,
    });
  });

  test.each([
    ["ANTHROPIC_API_KEY", "API key from the environment"],
    ["CLAUDE_CODE_OAUTH_TOKEN", "OAuth token from the environment"],
  ])(
    "Claude host accepts %s without leaking or inheriting it into added accounts",
    async (key, label) => {
      const snapshot = accounts({ claude: false, codex: false });
      const environment = { [key]: AUTH_SECRET_CANARIES.claudeOAuthToken };
      const status = await readAgentSignInStatus(
        "claude",
        deps({
          env: environment,
          listAccounts: async () => snapshot,
        }),
      );
      expect(status).toMatchObject({ state: "signed-in", account: { label } });
      expect(status.account).toEqual({ label });
      expectNoCanary(status, "Claude environment sign-in status");
      snapshot.accounts.push({
        ...snapshot.accounts[0]!,
        id: "added-claude",
        isDefault: false,
        signedIn: false,
      });
      snapshot.active.claude = "added-claude";
      expect(
        await readAgentSignInStatus(
          "claude",
          deps({ env: environment, listAccounts: async () => snapshot }),
        ),
      ).toMatchObject({ state: "signed-out" });
    },
  );

  test("Codex follows the active account, not the host login", async () => {
    const status = await readAgentSignInStatus(
      "codex",
      deps({ listAccounts: async () => accounts({ claude: true, codex: false }, "added") }),
    );
    expect(status).toMatchObject({
      state: "signed-out",
      account: { label: "work@example.test", plan: "pro" },
    });
  });

  test.each([
    [{ authenticated: false, source: "none" }, "signed-out", undefined, false],
    [
      { authenticated: true, source: "stored-login", email: "c@example.test" },
      "signed-in",
      "c@example.test",
      true,
    ],
    [
      { authenticated: true, source: "api-key-env" },
      "signed-in",
      "API key from the environment",
      false,
    ],
  ] as const)(
    "Cursor reads the credential its bridge resolves %#",
    async (cursor, state, label, signOut) => {
      const status = await readAgentSignInStatus(
        "cursor",
        deps({ cursorStatus: async () => ({ ...cursor }) as CursorSdkAuthStatus }),
      );
      expectAuthStatusShape(status);
      expect(status.state).toBe(state);
      expect(status.account?.label).toBe(label);
      expect(status.signOut).toBe(signOut);
    },
  );

  test.each([
    [{}, {}, "signed-out"],
    [{ GROK_AUTH_METHOD_ID: "grok.com" }, {}, "signed-in"],
    [{ GROK_AUTH_METHOD_ID: "  " }, {}, "signed-out"],
    [{ GROK_AUTH_PROVIDER_COMMAND: "credential-helper" }, {}, "signed-in"],
    [{ XAI_API_KEY: AUTH_SECRET_CANARIES.xaiApiKey }, {}, "signed-in"],
    [{}, { [path.join(HOME, ".grok", "auth.json")]: GROK_LOGIN }, "signed-in"],
    [{ GROK_HOME: "/elsewhere" }, { "/elsewhere/auth.json": GROK_LOGIN }, "signed-in"],
    [
      {},
      { [path.join(HOME, ".grok", "config.toml")]: 'auth_provider_command = "x"\n' },
      "signed-in",
    ],
  ] as const)("Grok matches its bridge's login checks %#", async (env, files, state) => {
    const status = await readAgentSignInStatus(
      "grok",
      deps({ env: { ...env }, files: { ...files } }),
    );
    expectAuthStatusShape(status);
    expectNoCanary(status, "Grok settings sign-in status");
    expect(status.state).toBe(state);
  });

  // A container is handed no login from these, so Settings must keep its
  // sign-in button; the broken file can still be removed.
  test.each(["", "{}", "not json", "[]", '{"grok":{}}', '{"grok":"x"}'])(
    "an unusable Grok auth.json (%p) is signed out but removable",
    async (text) => {
      const status = await readAgentSignInStatus(
        "grok",
        deps({ files: { [path.join(HOME, ".grok", "auth.json")]: text } }),
      );
      expect(status).toMatchObject({ state: "signed-out", signOut: true });
    },
  );

  test("an unusable Grok auth.json still counts an environment credential", async () => {
    const status = await readAgentSignInStatus(
      "grok",
      deps({
        env: { GROK_AUTH_METHOD_ID: "grok.com" },
        files: { [path.join(HOME, ".grok", "auth.json")]: "{}" },
      }),
    );
    expect(status).toMatchObject({ state: "signed-in", signOut: true });
  });

  test.each([
    ["pi", path.join(HOME, ".pi", "agent", "auth.json"), {}, true],
    ["pi", "/custom/pi/auth.json", { PI_CODING_AGENT_DIR: "/custom/pi" }, false],
    ["opencode", path.join(HOME, ".local", "share", "opencode", "auth.json"), {}, undefined],
    ["opencode", "/xdg/opencode/auth.json", { XDG_DATA_HOME: "/xdg" }, undefined],
  ] as const)(
    "%s lists stored provider logins without their values (%s)",
    async (platform, file, env, hostSignIn) => {
      const status = await readAgentSignInStatus(
        platform,
        deps({ env: { ...env }, files: { [file]: STORE } }),
      );
      expectAuthStatusShape(status);
      expectNoCanary(status, `${platform} settings sign-in status`);
      expect(status).toEqual({
        state: "signed-in",
        providers: [
          { id: "anthropic", label: "anthropic", state: "signed-in", method: "oauth" },
          { id: "openai", label: "openai", state: "signed-in", method: "api-key" },
        ],
        signIn: SETTINGS_SIGN_IN_ROUTES[platform],
        ...(hostSignIn === undefined
          ? {}
          : {
              hostSignIn: hostSignIn
                ? { available: true }
                : { available: false, reason: expect.stringContaining("PI_CODING_AGENT_DIR") },
            }),
        signOut: false,
      });
    },
  );

  test.each([
    ["grok", { GROK_HOME: "/elsewhere" }, "GROK_HOME", "grok login --device-auth"],
    ["pi", { PI_CODING_AGENT_DIR: "~/pi" }, "PI_CODING_AGENT_DIR", "/login"],
  ] as const)(
    "%s in a store containers do not read says so, and offers no change",
    async (platform, env, name, command) => {
      const status = await readAgentSignInStatus(
        platform,
        deps({
          env: { ...env },
          files: { "/elsewhere/auth.json": GROK_LOGIN, [`${HOME}/pi/auth.json`]: STORE },
        }),
      );
      expectAuthStatusShape(status);
      expect(status).toMatchObject({
        state: "signed-in",
        hostSignIn: { available: false },
        signOut: false,
      });
      expect(status.hostSignIn?.reason).toContain(name);
      expect(status.hostSignIn?.reason).toContain(command);
      // The reason is fixed text: where the store is stays on the machine.
      expect(status.hostSignIn?.reason).not.toContain(HOME);
      expect(status.hostSignIn?.reason).not.toContain("elsewhere");
    },
  );

  test("the default stores named explicitly are not relocated", async () => {
    const env = { GROK_HOME: "~/.grok", PI_CODING_AGENT_DIR: path.join(HOME, ".pi", "agent") };
    for (const platform of ["grok", "pi"] as const)
      expect((await readAgentSignInStatus(platform, deps({ env }))).hostSignIn).toEqual({
        available: true,
      });
  });

  test.each([
    ["darwin", false, false],
    ["darwin", true, true],
    ["linux", false, true],
  ] as const)(
    "on %s with the page blocker present: %p, Grok's sign-in is available: %p",
    async (platform, present, available) => {
      const loginHost = { platform, exists: () => present };
      const files = { [path.join(HOME, ".grok", "auth.json")]: GROK_LOGIN };
      const grok = await readAgentSignInStatus("grok", deps({ loginHost, files }));
      expect(grok.hostSignIn?.available).toBe(available);
      if (!available) expect(grok.hostSignIn?.reason).toContain("grok login --device-auth");
      // Signing out opens nothing, and only Grok asks macOS to open its page.
      expect(grok.signOut).toBe(true);
      for (const other of ["pi", "antigravity"] as const)
        expect((await readAgentSignInStatus(other, deps({ loginHost }))).hostSignIn).toEqual({
          available: true,
        });
    },
  );

  test.each(["pi", "opencode"] as const)(
    "%s with no stored login is unconfirmed, never signed out",
    async (platform) => {
      // An environment variable or configuration may still hold a key.
      const status = await readAgentSignInStatus(platform, deps());
      expect(status.state).toBe("unknown");
      expect(status.providers).toBeUndefined();
    },
  );

  test("ignores unreadable and malformed credential stores", () => {
    expect(providersFromCredentialStore(undefined)).toEqual([]);
    expect(providersFromCredentialStore("not json")).toEqual([]);
    expect(providersFromCredentialStore("[1,2]")).toEqual([]);
    expect(providersFromCredentialStore("null")).toEqual([]);
  });
});
