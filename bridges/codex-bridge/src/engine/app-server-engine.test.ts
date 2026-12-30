import { AGENT_GOAL_TOOL_NAMES } from "@orkestrator/protocol/native-agent-goal";
import { AGENT_SUBORK_TOOL_NAMES } from "@orkestrator/protocol/suborks";
import { AGENT_AUTO_PIPELINE_TOOL_NAMES } from "@orkestrator/protocol/auto-pipeline-tool";
import { AGENT_MACHINE_TOOL_NAMES } from "@orkestrator/protocol/machine-load";
import { KEY_INFORMATION_TOOL_NAMES } from "@orkestrator/protocol/build-pipeline-key-information";
import {
  BUILD,
  PLAN,
  HOSTED_NETWORK_LOCKED,
  harness,
  thread,
  settle,
} from "./app-server-engine-test-harness.js";
import { ManualClock } from "@orkestrator/protocol/testing/manual-clock";
import { AGENT_MAIL_TOOL_NAMES } from "@orkestrator/protocol/agent-mail";
import { ARTIFACT_TOOL_NAMES } from "@orkestrator/protocol/transcript-artifacts";
import { RICH_INTERACTION_TOOL_NAMES } from "@orkestrator/protocol/rich-interaction-tools";
import { coordinatorCapabilityPolicy } from "@orkestrator/protocol/coordinator-web-research";
import { afterEach, describe, test, expect, spyOn } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_SIGN_IN_EXPIRED_NOTICE, ROOT_THREAD_SOURCE_KINDS } from "./app-server-engine.js";
import type { EngineTurnConfig } from "./types.js";
import { CODEX_TOOL_HISTORY_FEATURES_OFF, codexCoordinatorPolicy } from "../codex-config.js";
import {
  AUTH_SECRET_CANARIES,
  captureOutput,
  expectNothingSecretLogged,
} from "../../../../tests/helpers/auth-secret-canaries.js";

describe("device login", () => {
  const deviceLogin = {
    type: "chatgptDeviceCode",
    loginId: "login-one",
    verificationUrl: "https://auth.example.test/device",
    userCode: "TEST-CODE",
  };

  test("sends the device-code RPC and rehydrates the same bounded login without restarting it", async () => {
    const h = harness({
      "account/login/start": () => deviceLogin,
      "account/read": () => ({ account: null, requiresOpenaiAuth: true }),
    });
    await h.engine.start();
    try {
      await h.engine.beginAccountLogin("device-code");
      expect(h.child().requests.at(-1)).toEqual({
        method: "account/login/start",
        params: { type: "chatgptDeviceCode" },
      });
      const first = (await h.engine.readAccount()) as {
        pendingSignIn: { url: string; code: string; expiresAt: number };
      };
      expect(first.pendingSignIn).toMatchObject({
        url: deviceLogin.verificationUrl,
        code: deviceLogin.userCode,
      });
      expect(first.pendingSignIn.expiresAt).toBeGreaterThan(Date.now());
      expect(first.pendingSignIn.expiresAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
      expect(await h.engine.readAccount()).toEqual(first);
      expect(h.child().requests.filter((r) => r.method === "account/login/start")).toHaveLength(1);
    } finally {
      await h.engine.stop();
    }
  });

  test.each(["cancel", "expiry", "complete"])(
    "retains replacement login through signed-in polls until %s",
    async (ending) => {
      const h = harness({
        "account/login/start": () => deviceLogin,
        "account/login/cancel": () => ({ status: "canceled" }),
        "account/read": () => ({ account: { type: "apiKey" }, requiresOpenaiAuth: true }),
      });
      await h.engine.start();
      let now: ReturnType<typeof spyOn> | undefined;
      let expire: (() => void) | undefined;
      const realTimeout = globalThis.setTimeout;
      const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((
        callback: () => void,
        delay: number,
        ...args: unknown[]
      ) => {
        if (delay > 14 * 60_000 && delay <= 15 * 60_000) expire = callback;
        return realTimeout(callback, delay, ...args);
      }) as typeof setTimeout);
      try {
        await h.engine.beginAccountLogin("device-code");
        const first = await h.engine.readAccount();
        const timer = (h.engine as unknown as { pendingSignInTimer: unknown }).pendingSignInTimer;
        expect(timer).toBeDefined();
        expect(first).toMatchObject({ pendingSignIn: { code: "TEST-CODE" } });
        expect(await h.engine.readAccount()).toEqual(first);
        expect((h.engine as unknown as { pendingSignInTimer: unknown }).pendingSignInTimer).toBe(
          timer,
        );
        if (ending === "complete") {
          h.child().notify("account/login/completed", {
            loginId: deviceLogin.loginId,
            success: true,
          });
          await settle();
        } else if (ending === "expiry") {
          now = spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
          expect(expire).toBeDefined();
          expire!();
          await settle();
          // Cleanup belongs to the bridge timer even with no renderer polling.
          expect(
            h.child().requests.filter((r) => r.method === "account/login/cancel"),
          ).toHaveLength(1);
        } else {
          expect(await h.engine.cancelAccountLogin()).toBe("canceled");
        }
        expect(await h.engine.readAccount()).not.toHaveProperty("pendingSignIn");
        await settle();
        expect(h.child().requests.filter((r) => r.method === "account/login/cancel")).toEqual(
          ending === "complete"
            ? []
            : [{ method: "account/login/cancel", params: { loginId: deviceLogin.loginId } }],
        );
      } finally {
        now?.mockRestore();
        timeout.mockRestore();
        await h.engine.stop();
      }
    },
  );

  test.each([true, false])(
    "clears the owning login on completion (success=%s), ignoring a different login",
    async (success) => {
      const h = harness({
        "account/login/start": () => deviceLogin,
        "account/read": () => ({ account: null }),
      });
      await h.engine.start();
      try {
        await h.engine.beginAccountLogin("device-code");
        h.child().notify("account/login/completed", { loginId: "old-login", success });
        await settle();
        expect(await h.engine.readAccount()).toHaveProperty("pendingSignIn");
        h.child().notify("account/login/completed", { loginId: deviceLogin.loginId, success });
        await settle();
        expect(await h.engine.readAccount()).not.toHaveProperty("pendingSignIn");
      } finally {
        await h.engine.stop();
      }
    },
  );

  test.each(["expiry", "logout", "generation-exit", "start-failure"])(
    "clears pending display on %s",
    async (reason) => {
      const account: unknown = null;
      let failStart = false;
      const h = harness({
        "account/login/start": () => {
          if (failStart) throw new Error("login unavailable");
          return deviceLogin;
        },
        "account/read": () => ({ account }),
        "account/logout": () => ({}),
      });
      await h.engine.start();
      let now: ReturnType<typeof spyOn> | undefined;
      try {
        await h.engine.beginAccountLogin("device-code");
        if (reason === "expiry") now = spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
        if (reason === "logout") await h.engine.logoutAccount();
        if (reason === "generation-exit") {
          h.child().exit(1);
          await settle();
        }
        if (reason === "start-failure") {
          failStart = true;
          await expect(h.engine.beginAccountLogin("device-code")).rejects.toThrow(
            "login unavailable",
          );
        }
        expect(await h.engine.readAccount()).not.toHaveProperty("pendingSignIn");
      } finally {
        now?.mockRestore();
        await h.engine.stop();
      }
    },
  );
});

describe("login cancel", () => {
  const browserLogin = {
    type: "chatgpt",
    loginId: AUTH_SECRET_CANARIES.oauthCode,
    authUrl: "https://auth.example.test/authorize",
  };

  test("cancels the open browser login with its own id, once, and logs nothing", async () => {
    const h = harness({
      "account/login/start": () => browserLogin,
      "account/login/cancel": () => ({ status: "canceled" }),
      "account/read": () => ({ account: null }),
    });
    await h.engine.start();
    try {
      await h.engine.beginAccountLogin("browser");
      // An account read with no device-code display must not forget the login.
      await h.engine.readAccount();
      const { result, output } = await captureOutput(() => h.engine.cancelAccountLogin());
      expect(result).toBe("canceled");
      expect(h.child().requests.filter((r) => r.method === "account/login/cancel")).toEqual([
        { method: "account/login/cancel", params: { loginId: browserLogin.loginId } },
      ]);
      expectNothingSecretLogged(output, "Codex login cancel");
      expect(await h.engine.cancelAccountLogin()).toBe("none");
      expect(h.child().requests.filter((r) => r.method === "account/login/cancel")).toHaveLength(1);
    } finally {
      await h.engine.stop();
    }
  });

  test("cancels a login whose start response arrives after cancellation", async () => {
    let resolveStart!: (value: unknown) => void;
    const response = new Promise((resolve) => {
      resolveStart = resolve;
    });
    const h = harness({
      "account/login/start": () => response,
      "account/login/cancel": () => ({ status: "canceled" }),
      "account/read": () => ({ account: null }),
    });
    await h.engine.start();
    try {
      const starting = h.engine.beginAccountLogin("device-code");
      await settle();
      const cancelling = h.engine.cancelAccountLogin();
      resolveStart({
        loginId: "late-login",
        verificationUrl: "https://auth.example.test/device",
        userCode: "TEST-CODE",
      });
      await starting;
      expect(await cancelling).toBe("canceled");
      expect(h.child().requests.filter((r) => r.method === "account/login/cancel")).toEqual([
        { method: "account/login/cancel", params: { loginId: "late-login" } },
      ]);
      expect(await h.engine.readAccount()).not.toHaveProperty("pendingSignIn");
      expect(await h.engine.cancelAccountLogin()).toBe("none");
    } finally {
      await h.engine.stop();
    }
  });

  test("retains the login and expiry after a rejected cancel so retry uses the same ID", async () => {
    let attempts = 0;
    const h = harness({
      "account/login/start": () => ({
        loginId: "retry-login",
        verificationUrl: "https://auth.example.test/device",
        userCode: "TEST-CODE",
      }),
      "account/login/cancel": () => {
        if (++attempts === 1) throw new Error("cancel unavailable");
        return { status: "canceled" };
      },
      "account/read": () => ({ account: null }),
    });
    await h.engine.start();
    try {
      await h.engine.beginAccountLogin("device-code");
      const before = await h.engine.readAccount();
      const timer = (h.engine as unknown as { pendingSignInTimer: unknown }).pendingSignInTimer;
      await expect(h.engine.cancelAccountLogin()).rejects.toThrow("cancel unavailable");
      expect(await h.engine.readAccount()).toEqual(before);
      expect((h.engine as unknown as { pendingSignInTimer: unknown }).pendingSignInTimer).toBe(
        timer,
      );
      expect(await h.engine.cancelAccountLogin()).toBe("canceled");
      expect(
        h
          .child()
          .requests.filter((r) => r.method === "account/login/cancel")
          .map((r) => r.params.loginId),
      ).toEqual(["retry-login", "retry-login"]);
      expect(await h.engine.readAccount()).not.toHaveProperty("pendingSignIn");
    } finally {
      await h.engine.stop();
    }
  });

  test.each([false, true])(
    "an older cancellation cannot erase a newer login (reject=%s)",
    async (reject) => {
      let finishCancel!: () => void;
      let login = 0;
      const h = harness({
        "account/login/start": () => ({
          loginId: `login-${++login}`,
          verificationUrl: "https://auth.example.test/device",
          userCode: `CODE-${login}`,
        }),
        "account/login/cancel": () =>
          new Promise((resolve, fail) => {
            finishCancel = () =>
              reject ? fail(new Error("cancel unavailable")) : resolve({ status: "canceled" });
          }),
        "account/read": () => ({ account: null }),
      });
      await h.engine.start();
      try {
        await h.engine.beginAccountLogin("device-code");
        const cancelling = h.engine.cancelAccountLogin();
        void cancelling.catch(() => undefined);
        await settle();
        await h.engine.beginAccountLogin("device-code");
        finishCancel();
        if (reject) await expect(cancelling).rejects.toThrow("cancel unavailable");
        else expect(await cancelling).toBe("canceled");
        expect(await h.engine.readAccount()).toMatchObject({ pendingSignIn: { code: "CODE-2" } });
        const next = h.engine.cancelAccountLogin();
        void next.catch(() => undefined);
        await settle();
        expect(
          h
            .child()
            .requests.filter((r) => r.method === "account/login/cancel")
            .at(-1)?.params,
        ).toEqual({ loginId: "login-2" });
        finishCancel();
        if (reject) await expect(next).rejects.toThrow("cancel unavailable");
        else expect(await next).toBe("canceled");
      } finally {
        await h.engine.stop();
      }
    },
  );

  test("clears the pending device code and reports a login app-server already closed", async () => {
    const h = harness({
      "account/login/start": () => ({
        type: "chatgptDeviceCode",
        loginId: "login-device",
        verificationUrl: "https://auth.example.test/device",
        userCode: "TEST-CODE",
      }),
      "account/login/cancel": () => ({ status: "notFound" }),
      "account/read": () => ({ account: null }),
    });
    await h.engine.start();
    try {
      await h.engine.beginAccountLogin("device-code");
      expect(await h.engine.readAccount()).toHaveProperty("pendingSignIn");
      expect(await h.engine.cancelAccountLogin()).toBe("none");
      expect(await h.engine.readAccount()).not.toHaveProperty("pendingSignIn");
    } finally {
      await h.engine.stop();
    }
  });

  test.each(["completed", "logout", "none-started"])(
    "sends no cancel when the login is not open (%s)",
    async (reason) => {
      const h = harness({
        "account/login/start": () => browserLogin,
        "account/login/cancel": () => ({ status: "canceled" }),
        "account/logout": () => ({}),
        "account/read": () => ({ account: null }),
      });
      await h.engine.start();
      try {
        if (reason !== "none-started") await h.engine.beginAccountLogin("browser");
        if (reason === "completed") {
          h.child().notify("account/login/completed", {
            loginId: browserLogin.loginId,
            success: false,
          });
          await settle();
        }
        if (reason === "logout") await h.engine.logoutAccount();
        expect(await h.engine.cancelAccountLogin()).toBe("none");
        expect(h.child().requests.some((r) => r.method === "account/login/cancel")).toBe(false);
      } finally {
        await h.engine.stop();
      }
    },
  );
});

describe("account usage", () => {
  test("reads and allowlists account token windows", async () => {
    const h = harness({
      "account/usage/read": () => ({
        summary: { lifetimeTokens: 123_000, peakDailyTokens: "4500" },
        dailyUsageBuckets: [
          { startDate: "2026-09-06", tokens: 1_250 },
          { startDate: "/private/path", tokens: -1 },
        ],
      }),
    });
    await h.engine.start();

    await expect(h.engine.readAccountUsage()).resolves.toEqual([
      { window: "lifetime", label: "Lifetime", tokens: 123_000 },
      { window: "peak-daily", label: "Peak day", tokens: 4_500 },
      { window: "daily:2026-09-06", label: "2026-09-06", tokens: 1_250 },
    ]);
    expect(h.child().requests.at(-1)?.method).toBe("account/usage/read");
  });
});

describe("startup and capabilities", () => {
  test("advertises app-server capabilities", async () => {
    const h = harness();
    const info = await h.engine.start();

    expect(info.kind).toBe("app-server");
    expect(info.codexVersion).toBe("0.145.0");
    expect(h.engine.capabilities).toMatchObject({
      readThread: true,
      listThreads: true,
      setThreadName: true,
      clientUserMessageId: true,
      asyncInterrupt: true,
      itemDeltas: true,
    });
  });
});

describe("thread lifecycle", () => {
  test("returns the model resolved by app-server rather than echoing request intent", async () => {
    const h = harness({
      "thread/start": () => ({
        thread: thread("t1"),
        model: "gpt-5.6-terra",
      }),
    });
    await h.engine.start();

    const started = await h.engine.startThread({ config: BUILD });

    expect(BUILD.model).toBe("gpt-5.6-sol");
    expect(started.model).toBe("gpt-5.6-terra");
  });

  test("ignores a blank response-envelope model", async () => {
    const h = harness({
      "thread/start": () => ({
        thread: thread("t1", { model: "untrusted-raw-model" }),
        model: "   ",
      }),
    });
    await h.engine.start();

    expect((await h.engine.startThread({ config: BUILD })).model).toBeUndefined();
  });

  test("ignores a non-string response-envelope model", async () => {
    const h = harness({
      "thread/resume": () => ({
        thread: thread("t1", { model: "untrusted-raw-model" }),
        model: 42,
      }),
    });
    await h.engine.start();

    expect((await h.engine.resumeThread("t1", { config: BUILD })).model).toBeUndefined();
  });

  test("a resume names the session's model, or adopts the one the thread kept", async () => {
    // Codex 0.164 resumes a thread on its own saved model, not the global
    // default. A configured model is still stated on every resume; an unset
    // one is left to the thread, and the model app-server reports is bound so
    // the transcript labels what the next turn will run.
    const h = harness({
      "thread/resume": (params) => ({
        thread: thread("t1"),
        model: (params as { model?: string }).model ?? "gpt-6-astra",
      }),
    });
    await h.engine.start();

    const named = await h.engine.resumeThread("t1", { config: BUILD });
    const unset = await h.engine.resumeThread("t1", { config: PLAN });

    const resumes = h.child().requests.filter((r) => r.method === "thread/resume");
    expect(resumes[0]!.params).toMatchObject({ threadId: "t1", model: "gpt-5.6-sol" });
    expect(resumes[1]!.params).not.toHaveProperty("model");
    expect(named.model).toBe("gpt-5.6-sol");
    expect(unset.model).toBe("gpt-6-astra");
  });

  test("thread/start passes explicit policy and clears the service tier", async () => {
    const h = harness({ "thread/start": () => ({ thread: thread("t1") }) });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });

    expect(started.id).toBe("t1");
    const params = h.child().requests.find((r) => r.method === "thread/start")!.params;
    expect(params).toMatchObject({
      cwd: "/tmp/workspace",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      model: "gpt-5.6-sol",
      // Explicitly null, so a previously set fast tier is cleared rather than
      // silently inherited.
      serviceTier: null,
    });
  });

  test("adds a workflow turn's artifact-only server under its own grant", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
    });
    const config: EngineTurnConfig = {
      ...BUILD,
      workflowResultTool: "submit_review_report",
      agentMcp: {
        url: "http://127.0.0.1:4567/mcp",
        token: "attempt-secret",
        artifacts: { token: "oag1.turn-grant" },
      },
    };
    await h.engine.start();
    await h.engine.startThread({ config });
    const sent = h.child().requests.find((request) => request.method === "thread/start")?.params
      .config as Record<string, Record<string, unknown>>;
    expect(sent["mcp_servers.orkestrator-artifacts"]).toEqual({
      url: "http://127.0.0.1:4567/artifact-mcp",
      http_headers: { Authorization: "Bearer oag1.turn-grant" },
      required: false,
      startup_timeout_sec: 15,
      default_tools_approval_mode: "approve",
    });
    // The attempt's result server keeps its own credential.
    expect(sent["mcp_servers.orkestrator"]?.http_headers).toEqual({
      Authorization: "Bearer attempt-secret",
    });
  });

  test("lets a watched session ask questions on every thread entry point, and never an unattended one", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "thread/resume": () => ({ thread: thread("t1") }),
      "thread/fork": () => ({ thread: thread("t2") }),
    });
    const policy = {
      id: "interactive-host",
      sandbox: "none",
      approvals: "auto-approve",
      projectResources: true,
      networkAccess: "full",
    } as const;
    const watched: EngineTurnConfig = { ...BUILD, policy };
    await h.engine.start();
    await h.engine.startThread({ config: watched });
    await h.engine.resumeThread("t1", { config: watched });
    await h.engine.forkThread("t1", watched);
    for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
      expect(
        h.child().requests.find((request) => request.method === method)?.params.config,
      ).toEqual({ "features.default_mode_request_user_input": true });
    }

    // Nobody sees a pipeline's question, so Codex keeps refusing it; an older
    // backend that sends no policy changes nothing either.
    for (const config of [{ ...BUILD, policy: { ...policy, id: "pipeline" as const } }, BUILD]) {
      const unattended = harness({ "thread/start": () => ({ thread: thread("t1") }) });
      await unattended.engine.start();
      await unattended.engine.startThread({ config });
      expect(
        unattended.child().requests.find((request) => request.method === "thread/start")?.params
          .config,
      ).toBeUndefined();
    }
  });

  test("pins the checkout untrusted on every thread entry point when project resources are off", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "thread/resume": () => ({ thread: thread("t1") }),
      "thread/fork": () => ({ thread: thread("t2") }),
    });
    const policy = {
      id: "interactive-host",
      sandbox: "none",
      approvals: "auto-approve",
      networkAccess: "full",
    } as const;
    const off: EngineTurnConfig = { ...BUILD, policy: { ...policy, projectResources: false } };
    await h.engine.start();
    await h.engine.startThread({ config: off });
    await h.engine.resumeThread("t1", { config: off });
    await h.engine.forkThread("t1", off);

    // A resumed or forked thread is rebuilt from its rollout with these
    // settings, so each one must carry the pin, not only the first start.
    for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
      expect(
        h.child().requests.find((request) => request.method === method)?.params.config,
      ).toEqual({
        projects: { "/tmp/workspace": { trust_level: "untrusted" } },
        "features.default_mode_request_user_input": true,
      });
    }

    const on = harness({ "thread/start": () => ({ thread: thread("t1") }) });
    await on.engine.start();
    await on.engine.startThread({
      config: { ...BUILD, policy: { ...policy, projectResources: true } },
    });
    expect(
      on.child().requests.find((request) => request.method === "thread/start")?.params.config,
    ).toEqual({ "features.default_mode_request_user_input": true });
  });

  test("a coordinator keeps the checkout untrusted but its skills loaded", async () => {
    const previous = process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY;
    process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY = "coordinator-read-only";
    try {
      const h = harness(
        {
          "skills/extraRoots/set": () => ({}),
          "skills/list": () => ({
            data: [
              {
                cwd: "/tmp/workspace",
                errors: [],
                skills: [
                  {
                    name: "release",
                    path: "/tmp/workspace/.agents/skills/release/SKILL.md",
                    scope: "repo",
                    enabled: true,
                  },
                ],
              },
            ],
          }),
          "thread/start": () => ({ thread: thread("t1") }),
        },
        { skillExtraRoots: ["/home/u/.codex/skills", "/tmp/workspace/.claude/skills"] },
      );
      const config: EngineTurnConfig = {
        ...BUILD,
        policy: codexCoordinatorPolicy({}),
      };
      await h.engine.start();
      await h.engine.startThread({ config });
      await h.engine.startThread({ config });
      await h.engine.listSkills({ cwd: "/tmp/workspace" });
      const requests = h.child().requests;
      // The checkout stays untrusted; no skill is switched off.
      const started = requests.find((request) => request.method === "thread/start");
      expect(started?.params.config).toMatchObject({
        projects: { "/tmp/workspace": { trust_level: "untrusted" } },
      });
      expect(started?.params.config).not.toHaveProperty("skills");
      // The extra roots are set once for this child, before anything lists
      // skills or starts a thread.
      const extra = requests.filter((request) => request.method === "skills/extraRoots/set");
      expect(extra.map((request) => request.params)).toEqual([
        { extraRoots: ["/home/u/.codex/skills", "/tmp/workspace/.claude/skills"] },
      ]);
      expect(requests.indexOf(extra[0]!)).toBeLessThan(
        requests.findIndex((request) => request.method === "thread/start"),
      );
    } finally {
      if (previous === undefined) delete process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY;
      else process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY = previous;
    }
  });

  test("a child that refuses the extra skill roots refuses the thread, and the next try asks again", async () => {
    let refusals = 1;
    const h = harness(
      {
        "skills/extraRoots/set": () => {
          if (refusals-- > 0) throw new Error("extra roots refused");
          return {};
        },
        "thread/start": () => ({ thread: thread("t1") }),
      },
      { skillExtraRoots: ["/home/u/.codex/skills"] },
    );
    await h.engine.start();
    await expect(h.engine.startThread({ config: BUILD })).rejects.toThrow();
    expect(h.child().requests.some((request) => request.method === "thread/start")).toBe(false);
    await h.engine.startThread({ config: BUILD });
    expect(
      h.child().requests.filter((request) => request.method === "skills/extraRoots/set"),
    ).toHaveLength(2);
  });

  test("disables the checkout's own skills on every thread entry point when project resources are off", async () => {
    const skills = {
      data: [
        {
          cwd: "/tmp/workspace",
          errors: [],
          skills: [
            {
              name: "repo-skill",
              path: "/tmp/workspace/.codex/skills/a/SKILL.md",
              scope: "repo",
              enabled: true,
            },
            {
              name: "mine",
              path: "/home/u/.agents/skills/mine/SKILL.md",
              scope: "user",
              enabled: true,
            },
            {
              name: "off",
              path: "/home/u/.agents/skills/off/SKILL.md",
              scope: "user",
              enabled: false,
            },
          ],
        },
      ],
    };
    const h = harness({
      "skills/list": () => skills,
      "thread/start": () => ({ thread: thread("t1") }),
      "thread/resume": () => ({ thread: thread("t1") }),
      "thread/fork": () => ({ thread: thread("t2") }),
    });
    const config: EngineTurnConfig = {
      ...BUILD,
      policy: {
        id: "interactive-host",
        sandbox: "none",
        approvals: "auto-approve",
        projectResources: false,
        networkAccess: "full",
      },
    };
    await h.engine.start();
    await h.engine.startThread({ config });
    await h.engine.resumeThread("t1", { config });
    await h.engine.forkThread("t1", config);

    for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
      expect(
        h.child().requests.find((request) => request.method === method)?.params.config,
      ).toEqual({
        projects: { "/tmp/workspace": { trust_level: "untrusted" } },
        "features.default_mode_request_user_input": true,
        // The user's own disabled skill is listed again: the thread's list
        // replaces theirs, and must not switch it back on.
        skills: {
          config: [
            { path: "/tmp/workspace/.codex/skills/a/SKILL.md", enabled: false },
            { path: "/home/u/.agents/skills/off/SKILL.md", enabled: false },
          ],
        },
      });
    }
    expect(
      h
        .child()
        .requests.filter((request) => request.method === "skills/list")
        .map((r) => r.params),
    ).toEqual(Array(3).fill({ cwds: ["/tmp/workspace"], forceReload: true }));
  });

  test("compares a bound thread's disabled project skills with a fresh listing", async () => {
    const repoSkill = (name: string) => ({
      name,
      path: `/tmp/workspace/.agents/skills/${name}/SKILL.md`,
      scope: "repo",
      enabled: true,
    });
    const skills = [repoSkill("a")];
    const h = harness({
      "skills/list": () => ({ data: [{ cwd: "/tmp/workspace", errors: [], skills }] }),
      "thread/start": () => ({ thread: thread("t1") }),
    });
    const off: EngineTurnConfig = {
      ...BUILD,
      policy: {
        id: "interactive-host",
        sandbox: "none",
        approvals: "auto-approve",
        projectResources: false,
        networkAccess: "full",
      },
    };
    await h.engine.start();
    const started = await h.engine.startThread({ config: off });
    // A user-scope or plugin skill changes nothing this thread disables.
    skills.push({ ...repoSkill("plugin"), scope: "user" });
    expect(await h.engine.projectSkillsUnchanged(started.handle)).toBe(true);
    skills.push(repoSkill("b"));
    expect(await h.engine.projectSkillsUnchanged(started.handle)).toBe(false);
    // Unknown handles and policies that load project skills record no key.
    expect(await h.engine.projectSkillsUnchanged("missing")).toBe(false);
    const on = await h.engine.startThread({ config: BUILD });
    expect(await h.engine.projectSkillsUnchanged(on.handle)).toBe(false);
  });

  test("answers changed when the skills cannot be compared", async () => {
    let failListing = false;
    const h = harness({
      "skills/list": () => {
        if (failListing) throw new Error("skills unavailable");
        return { data: [{ cwd: "/tmp/workspace", errors: [], skills: [] }] };
      },
      "thread/start": () => ({ thread: thread("t1") }),
    });
    const off: EngineTurnConfig = {
      ...BUILD,
      policy: {
        id: "interactive-host",
        sandbox: "none",
        approvals: "auto-approve",
        projectResources: false,
        networkAccess: "full",
      },
    };
    await h.engine.start();
    const started = await h.engine.startThread({ config: off });
    expect(await h.engine.projectSkillsUnchanged(started.handle)).toBe(true);

    // A failed listing is not evidence that nothing changed.
    failListing = true;
    expect(await h.engine.projectSkillsUnchanged(started.handle)).toBe(false);
    failListing = false;

    // A binding from a dead generation describes a thread the new child has
    // not loaded; it is never compared, so the new child is not asked.
    const firstChild = h.child();
    firstChild.exit(1);
    await h.engine.getSupervisor().ensureReady();
    expect(h.child()).not.toBe(firstChild);
    const listingsBefore = h.child().requests.filter((r) => r.method === "skills/list").length;
    expect(await h.engine.projectSkillsUnchanged(started.handle)).toBe(false);
    expect(h.child().requests.filter((r) => r.method === "skills/list")).toHaveLength(
      listingsBefore,
    );
  });

  test("fails closed when skills/list is not supported", async () => {
    const h = harness({
      "skills/list": () => {
        const error = new Error("unknown skills/list");
        (error as Error & { rpcCode: number }).rpcCode = -32601;
        throw error;
      },
    });
    await h.engine.start();
    await expect(
      h.engine.startThread({
        config: {
          ...BUILD,
          policy: {
            id: "interactive-host",
            sandbox: "none",
            approvals: "auto-approve",
            projectResources: false,
            networkAccess: "full",
          },
        },
      }),
    ).rejects.toThrow("without skills/list");
    expect(h.child().requests.some((r) => r.method === "thread/start")).toBe(false);
  });

  test("refuses a thread whose project skills cannot be listed", async () => {
    const h = harness({
      "skills/list": () => {
        throw new Error("skills unavailable");
      },
      "thread/start": () => ({ thread: thread("t1") }),
    });
    await h.engine.start();
    await expect(
      h.engine.startThread({
        config: {
          ...BUILD,
          policy: {
            id: "interactive-host",
            sandbox: "none",
            approvals: "auto-approve",
            projectResources: false,
            networkAccess: "full",
          },
        },
      }),
    ).rejects.toThrow("skills unavailable");
    expect(h.child().requests.some((request) => request.method === "thread/start")).toBe(false);
  });

  test("passes a tab-scoped MCP header without overriding ordinary approvals", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "thread/resume": () => ({ thread: thread("t1") }),
      "thread/fork": () => ({ thread: thread("t2") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
    });
    const config: EngineTurnConfig = {
      ...BUILD,
      agentMcp: { url: "http://127.0.0.1:4567/mcp", token: "tab-secret", design: true },
    };
    await h.engine.start();
    const started = await h.engine.startThread({ config });
    await h.engine.resumeThread("t1", { config });
    await h.engine.forkThread("t1", config);
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "work" }],
      config,
    });

    // Every entry point that can open or re-open a thread sends the whole
    // server table. turn/start deliberately does not: its protocol has no
    // config field, so callers must resume before changing MCP scope.
    for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
      expect(
        h.child().requests.find((request) => request.method === method)?.params.config,
      ).toEqual({
        "mcp_servers.orkestrator-design": {
          url: "http://127.0.0.1:4567/design-mcp",
          http_headers: { Authorization: "Bearer tab-secret" },
          required: false,
          startup_timeout_sec: 15,
        },
        "mcp_servers.orkestrator": {
          url: "http://127.0.0.1:4567/mcp",
          http_headers: { Authorization: "Bearer tab-secret" },
          required: false,
          startup_timeout_sec: 15,
          // Only the mail and artifact tools bypass the ordinary approval policy.
          tools: Object.fromEntries(
            [
              ...AGENT_MAIL_TOOL_NAMES,
              ...ARTIFACT_TOOL_NAMES,
              ...RICH_INTERACTION_TOOL_NAMES,
              ...AGENT_GOAL_TOOL_NAMES,
              ...AGENT_SUBORK_TOOL_NAMES,
              ...AGENT_AUTO_PIPELINE_TOOL_NAMES,
              ...AGENT_MACHINE_TOOL_NAMES,
              ...KEY_INFORMATION_TOOL_NAMES,
            ].map((name) => [name, { approval_mode: "approve" }]),
          ),
        },
      });
    }
    expect(
      h.child().requests.find((request) => request.method === "turn/start")?.params.config,
    ).toBeUndefined();
  });

  test.each([
    ["ask", "on-request"],
    ["deny", "never"],
  ] as const)(
    "preserves an ordinary session's %s MCP approval policy",
    async (approvals, approvalPolicy) => {
      const h = harness({ "thread/start": () => ({ thread: thread("t1") }) });
      const config: EngineTurnConfig = {
        ...BUILD,
        approvalPolicy,
        policy: {
          id: "interactive-host",
          sandbox: "none",
          approvals,
          projectResources: true,
          networkAccess: "full",
        },
        agentMcp: { url: "http://127.0.0.1:4567/mcp", token: "tab-secret" },
      };
      await h.engine.start();
      await h.engine.startThread({ config });

      const params = h
        .child()
        .requests.find((request) => request.method === "thread/start")!.params;
      expect(params.approvalPolicy).toBe(approvalPolicy);
      expect(
        (params.config as Record<string, Record<string, unknown>>)["mcp_servers.orkestrator"]
          ?.default_tools_approval_mode,
      ).toBeUndefined();
    },
  );

  test("auto-approves MCP tools only for an explicitly auto-approved ordinary policy", async () => {
    const h = harness({ "thread/start": () => ({ thread: thread("t1") }) });
    const config: EngineTurnConfig = {
      ...BUILD,
      approvalPolicy: "never",
      policy: {
        id: "interactive-host",
        sandbox: "none",
        approvals: "auto-approve",
        projectResources: true,
        networkAccess: "full",
      },
      agentMcp: { url: "http://127.0.0.1:4567/mcp", token: "tab-secret" },
    };
    await h.engine.start();
    await h.engine.startThread({ config });

    const params = h.child().requests.find((request) => request.method === "thread/start")!.params;
    expect(
      (params.config as Record<string, Record<string, unknown>>)["mcp_servers.orkestrator"]
        ?.default_tools_approval_mode,
    ).toBe("approve");
  });

  test("auto-approves an attempt-scoped workflow result server when tool and connection are paired", async () => {
    const h = harness({ "thread/start": () => ({ thread: thread("t1") }) });
    const config: EngineTurnConfig = {
      ...BUILD,
      approvalPolicy: "never",
      policy: {
        id: "interactive-host",
        sandbox: "provider",
        approvals: "ask",
        projectResources: false,
        networkAccess: "full",
      },
      agentMcp: { url: "http://127.0.0.1:4567/mcp", token: "attempt-secret" },
      workflowResultTool: "submit_consolidated_review",
    };
    await h.engine.start();
    await h.engine.startThread({ config });

    const params = h.child().requests.find((request) => request.method === "thread/start")!.params;
    expect(params.approvalPolicy).toBe("never");
    expect(
      (params.config as Record<string, Record<string, unknown>>)["mcp_servers.orkestrator"]
        ?.default_tools_approval_mode,
    ).toBe("approve");
  });

  test("does not widen MCP approval when a workflow result tool has no scoped connection", async () => {
    const h = harness({ "thread/start": () => ({ thread: thread("t1") }) });
    const config: EngineTurnConfig = {
      ...BUILD,
      workflowResultTool: "submit_consolidated_review",
    };
    await h.engine.start();
    await h.engine.startThread({ config });

    const params = h.child().requests.find((request) => request.method === "thread/start")!.params;
    expect(params.config).toBeUndefined();
  });

  test("keeps coordinator MCP approval on thread start and resume", async () => {
    const activePermissionProfile = { id: "coordinator-conversation-1" };
    const h = harness({
      "config/read": HOSTED_NETWORK_LOCKED,
      "thread/start": () => ({ thread: thread("t1"), activePermissionProfile }),
      "thread/resume": () => ({ thread: thread("t1"), activePermissionProfile }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
    });
    const config: EngineTurnConfig = {
      ...BUILD,
      sandbox: "read-only",
      approvalPolicy: "never",
      permissionProfile: "coordinator-conversation-1",
      policy: {
        id: "coordinator-read-only",
        sandbox: "provider",
        approvals: "deny",
        projectResources: false,
        networkAccess: "restricted",
      },
      agentMcp: { url: "http://127.0.0.1:4567/mcp", token: "tab-secret" },
    };
    await h.engine.start();
    const started = await h.engine.startThread({ config });
    await h.engine.resumeThread("t1", { config });
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "inspect it" }],
      config,
    });

    for (const method of ["thread/start", "thread/resume"]) {
      const params = h.child().requests.find((request) => request.method === method)!.params;
      expect(params.sandbox).toBeUndefined();
      expect(
        (params.config as Record<string, Record<string, unknown>>)["mcp_servers.orkestrator"]
          ?.default_tools_approval_mode,
      ).toBe("approve");
    }
    const turn = h.child().requests.find((request) => request.method === "turn/start")!.params;
    expect(turn.sandbox).toBeUndefined();
    expect(turn.config).toBeUndefined();
  });

  test("a search-denied resume or fork is refused while the history still declares tools", async () => {
    const denied: EngineTurnConfig = {
      ...BUILD,
      sandbox: "read-only",
      networkAccessEnabled: false,
      policy: {
        id: "pipeline",
        sandbox: "provider",
        approvals: "auto-approve",
        projectResources: true,
        capabilityPolicy: { deny: ["network"] },
        networkAccess: "restricted",
      },
    };
    const checked: string[] = [];
    for (const verdict of ["declares", "unknown"] as const) {
      const h = harness(
        {
          "thread/resume": () => ({ thread: thread("t1") }),
          "thread/fork": () => ({ thread: thread("t2") }),
          "thread/unsubscribe": () => ({ status: "unsubscribed" }),
        },
        {
          toolHistoryVerdict: async (threadId) => {
            checked.push(threadId);
            return verdict;
          },
        },
      );
      await h.engine.start();
      await expect(h.engine.resumeThread("t1", { config: denied })).rejects.toThrow(
        "a turn with web search off was refused",
      );
      // The resumed thread is let go, so no turn can reach it.
      const methods = h.child().requests.map((request) => request.method);
      expect(methods.at(-1)).toBe("thread/unsubscribe");
      // A fork is refused before it exists, and its source is left loaded.
      await expect(h.engine.forkThread("t1", denied)).rejects.toThrow("web search off");
      expect(h.child().requests.some((request) => request.method === "thread/fork")).toBe(false);
      expect(
        h
          .child()
          .requests.map((request) => request.method)
          .at(-1),
      ).toBe(methods.at(-1));
      // Search is allowed on a build turn, so its history is not consulted.
      await h.engine.resumeThread("t1", { config: BUILD });
    }
    expect(checked).toEqual(["t1", "t1", "t1", "t1"]);
  });

  test("a network-denied policy turns hosted web search off on the thread", async () => {
    const h = harness({ "thread/start": () => ({ thread: thread("t1") }) });
    const config: EngineTurnConfig = {
      ...BUILD,
      sandbox: "workspace-write",
      networkAccessEnabled: false,
      policy: {
        id: "pipeline",
        sandbox: "provider",
        approvals: "auto-approve",
        projectResources: false,
        capabilityPolicy: { deny: ["network"] },
        networkAccess: "restricted",
      },
    };
    await h.engine.start();
    await h.engine.startThread({ config });

    // The sandbox's network switch stops commands; web search runs on OpenAI's
    // servers, so only this removes it from the model's tools.
    const params = h.child().requests.find((request) => request.method === "thread/start")!.params;
    expect(params.config).toEqual({
      web_search: "disabled",
      "features.standalone_web_search": false,
      // Project resources are off, so the checkout's own `.codex` stays out.
      projects: { "/tmp/workspace": { trust_level: "untrusted" } },
    });
    // Not a coordinator process: the search mode is the thread's own, so only
    // the process's tool-history setting is read back (codex 0.164).
    expect(h.child().requests.filter((request) => request.method === "config/read")).toHaveLength(
      1,
    );
  });

  test("keeps hosted web search off alongside a scoped MCP connection", async () => {
    const h = harness({ "thread/start": () => ({ thread: thread("t1") }) });
    await h.engine.start();
    await h.engine.startThread({
      config: {
        ...BUILD,
        policy: {
          id: "pipeline",
          sandbox: "provider",
          approvals: "auto-approve",
          projectResources: false,
          capabilityPolicy: { deny: ["network"] },
          networkAccess: "restricted",
        },
        agentMcp: { url: "http://127.0.0.1:4567/mcp", token: "tab-secret" },
      },
    });

    const params = h.child().requests.find((request) => request.method === "thread/start")!.params;
    expect(params.config).toMatchObject({
      web_search: "disabled",
      "mcp_servers.orkestrator": { url: "http://127.0.0.1:4567/mcp" },
    });
  });

  test("leaves web search to Codex when the policy does not deny the network", async () => {
    const h = harness({ "thread/start": () => ({ thread: thread("t1") }) });
    await h.engine.start();
    await h.engine.startThread({
      config: {
        ...BUILD,
        policy: {
          id: "interactive-container",
          sandbox: "container",
          approvals: "auto-approve",
          projectResources: true,
          // A container's restricted network is its own firewall; it is not a
          // capability denial and keeps Codex's default search.
          networkAccess: "restricted",
        },
      },
    });

    const params = h.child().requests.find((request) => request.method === "thread/start")!.params;
    expect(params.config).toEqual({ "features.default_mode_request_user_input": true });
  });

  test("refuses a coordinator thread when app-server does not confirm web search is off", async () => {
    const config: EngineTurnConfig = {
      ...PLAN,
      permissionProfile: "coordinator-conversation-1",
      networkAccessEnabled: false,
    };
    for (const configRead of [
      // Codex's default: no setting, which serves cached search.
      () => ({ config: { web_search: null, features: {} }, origins: {}, layers: null }),
      () => ({ config: { web_search: "live" }, origins: {}, layers: null }),
      () => ({
        config: { web_search: "disabled", features: { standalone_web_search: true } },
        origins: {},
        layers: null,
      }),
      () => ({}),
    ]) {
      const h = harness({
        "config/read": configRead,
        "thread/start": () => ({
          thread: thread("t1"),
          activePermissionProfile: { id: "coordinator-conversation-1" },
        }),
      });
      await h.engine.start();
      await expect(h.engine.startThread({ config })).rejects.toThrow(
        "did not confirm its hosted web search mode",
      );
      // Refused before a thread exists, so nothing could have run in it.
      expect(h.child().requests.some((request) => request.method === "thread/start")).toBe(false);
    }

    // An app-server that cannot answer at all is refused the same way.
    const unanswered = harness({
      "config/read": undefined as unknown as () => unknown,
      "thread/start": () => ({
        thread: thread("t1"),
        activePermissionProfile: { id: "coordinator-conversation-1" },
      }),
    });
    await unanswered.engine.start();
    await expect(unanswered.engine.startThread({ config })).rejects.toThrow("config/read");
    expect(unanswered.child().requests.some((request) => request.method === "thread/start")).toBe(
      false,
    );
  });

  test("a researching coordinator runs cached search and is refused live search", async () => {
    const config: EngineTurnConfig = {
      ...PLAN,
      permissionProfile: "coordinator-conversation-1",
      networkAccessEnabled: false,
      policy: {
        id: "coordinator-read-only",
        sandbox: "provider",
        approvals: "deny",
        projectResources: false,
        capabilityPolicy: coordinatorCapabilityPolicy("search"),
        networkAccess: "restricted",
      },
    };
    const started = (webSearch: string) =>
      harness({
        "config/read": () => ({
          config: { web_search: webSearch, features: CODEX_TOOL_HISTORY_FEATURES_OFF },
          origins: {},
          layers: null,
        }),
        "thread/start": () => ({
          thread: thread("t1"),
          activePermissionProfile: { id: "coordinator-conversation-1" },
        }),
      });

    const cached = started("cached");
    await cached.engine.start();
    await cached.engine.startThread({ config });
    const params = cached
      .child()
      .requests.find((request) => request.method === "thread/start")!.params;
    expect(params.config).toEqual({
      web_search: "cached",
      "features.standalone_web_search": false,
      projects: { "/tmp/workspace": { trust_level: "untrusted" } },
      // A coordinator is a conversation, so it may ask the user a question.
      "features.default_mode_request_user_input": true,
    });

    // `live` opens any URL the model names, and `disabled` is not what this
    // coordinator was launched with: both are refused before a thread exists.
    for (const mode of ["live", "disabled"]) {
      const refused = started(mode);
      await refused.engine.start();
      await expect(refused.engine.startThread({ config })).rejects.toThrow(
        `web_search is "${mode}", not "cached"`,
      );
    }
  });

  test("reads the coordinator's web search setting once per app-server generation", async () => {
    const activePermissionProfile = { id: "coordinator-conversation-1" };
    const h = harness({
      "config/read": HOSTED_NETWORK_LOCKED,
      "thread/start": () => ({ thread: thread("t1"), activePermissionProfile }),
      "thread/resume": () => ({ thread: thread("t1"), activePermissionProfile }),
      "thread/fork": () => ({ thread: thread("t2"), activePermissionProfile }),
    });
    const config: EngineTurnConfig = {
      ...PLAN,
      permissionProfile: "coordinator-conversation-1",
      networkAccessEnabled: false,
    };
    await h.engine.start();
    await h.engine.startThread({ config });
    await h.engine.resumeThread("t1", { config });
    await h.engine.forkThread("t1", config);
    const firstChild = h.child();
    expect(firstChild.requests.filter((request) => request.method === "config/read")).toEqual([
      { method: "config/read", params: { cwd: "/tmp/workspace" } },
    ]);

    // A restart can bring up a different binary under the same overrides.
    firstChild.exit(1);
    await h.engine.resumeThread("t1", { config });
    expect(h.child()).not.toBe(firstChild);
    expect(h.child().requests.filter((request) => request.method === "config/read")).toHaveLength(
      1,
    );
  });

  for (const method of ["start", "resume", "fork"] as const) {
    for (const invalid of [{ web_search: "live" }, {}]) {
      test(`lazy replacement refuses ${method} with ${JSON.stringify(invalid)}`, async () => {
        let readback = HOSTED_NETWORK_LOCKED();
        const h = harness({
          "config/read": () => readback,
          "thread/start": () => ({
            thread: thread("t1"),
            activePermissionProfile: { id: "profile" },
          }),
          "thread/resume": () => ({
            thread: thread("t1"),
            activePermissionProfile: { id: "profile" },
          }),
          "thread/fork": () => ({
            thread: thread("t2"),
            activePermissionProfile: { id: "profile" },
          }),
        });
        const config = { ...PLAN, permissionProfile: "profile", networkAccessEnabled: false };
        await h.engine.startThread({ config });
        h.child().exit(1);
        readback = { ...readback, config: invalid } as typeof readback;
        const request =
          method === "start"
            ? h.engine.startThread({ config })
            : method === "resume"
              ? h.engine.resumeThread("t1", { config })
              : h.engine.forkThread("t1", config);
        await expect(request).rejects.toThrow("did not confirm its hosted web search mode");
        expect(h.children).toHaveLength(2);
        expect(
          h.child().requests.filter((request) => request.method.startsWith("thread/")),
        ).toEqual([]);
        await h.engine.stop();
      });
    }
  }

  test("an exit after config/read cannot send thread/start into a replacement", async () => {
    const h = harness({ "config/read": HOSTED_NETWORK_LOCKED });
    const supervisor = h.engine.getSupervisor();
    const request = supervisor.requestOnGeneration.bind(supervisor);
    spyOn(supervisor, "requestOnGeneration").mockImplementation(
      async (generation, method, params, options) => {
        const result = await request(generation, method, params, options);
        if (method === "config/read") h.child().exit(1);
        return result;
      },
    );
    await expect(
      h.engine.startThread({ config: { ...PLAN, permissionProfile: "profile" } }),
    ).rejects.toThrow();
    expect(h.children).toHaveLength(1);
    expect(h.child().requests.some((request) => request.method === "thread/start")).toBe(false);
    await h.engine.stop();
  });

  test("an exit after verification cannot lazily replace the verified generation", async () => {
    const h = harness({ "config/read": HOSTED_NETWORK_LOCKED });
    const supervisor = h.engine.getSupervisor();
    const request = supervisor.requestOnGeneration.bind(supervisor);
    spyOn(supervisor, "requestOnGeneration").mockImplementation(
      (generation, method, params, options) => {
        if (method === "thread/start") h.child().exit(1);
        return request(generation, method, params, options);
      },
    );
    await expect(
      h.engine.startThread({ config: { ...PLAN, permissionProfile: "profile" } }),
    ).rejects.toThrow();
    expect(h.children).toHaveLength(1);
    expect(h.child().requests.some((request) => request.method === "thread/start")).toBe(false);
    await h.engine.stop();
  });

  test("plan mode resolves to a read-only sandbox", async () => {
    const h = harness({ "thread/start": () => ({ thread: thread("t1") }) });
    await h.engine.start();
    await h.engine.startThread({ config: PLAN });

    expect(h.child().requests.find((r) => r.method === "thread/start")!.params.sandbox).toBe(
      "read-only",
    );
  });

  test("uses and verifies a restricted permission profile without legacy sandbox overrides", async () => {
    const config: EngineTurnConfig = {
      ...PLAN,
      permissionProfile: "coordinator-conversation-1",
      networkAccessEnabled: false,
    };
    const h = harness({
      "config/read": HOSTED_NETWORK_LOCKED,
      "thread/start": () => ({
        thread: thread("t1"),
        activePermissionProfile: { id: "coordinator-conversation-1" },
      }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config });
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "inspect it" }],
      config,
    });

    const start = h.child().requests.find((request) => request.method === "thread/start")!.params;
    const turn = h.child().requests.find((request) => request.method === "turn/start")!.params;
    expect(start.sandbox).toBeUndefined();
    expect(turn.sandbox).toBeUndefined();
    expect(turn.sandboxPolicy).toBeUndefined();

    const rejected = harness({
      "config/read": HOSTED_NETWORK_LOCKED,
      "thread/start": () => ({
        thread: thread("wrong"),
        activePermissionProfile: { id: ":read-only" },
      }),
    });
    await rejected.engine.start();
    await expect(rejected.engine.startThread({ config })).rejects.toThrow(
      "did not activate the required permission profile",
    );
  });

  test("resume and fork ask app-server to leave the turn history out", async () => {
    const h = harness({
      // An app-server that ignored the flag would still send its history.
      "thread/resume": () => ({
        thread: thread("t1", {
          turns: [
            {
              id: "turn-1",
              status: "completed",
              startedAt: 1_700_000_000,
              items: [{ type: "userMessage", clientId: "req-1" }],
            },
          ],
        }),
      }),
      "thread/fork": () => ({ thread: thread("t2") }),
    });
    await h.engine.start();
    const resumed = await h.engine.resumeThread("t1", { config: BUILD });
    await h.engine.forkThread("t1", BUILD, "turn-1");

    for (const method of ["thread/resume", "thread/fork"]) {
      const request = h.child().requests.find((entry) => entry.method === method);
      expect(request?.params).toMatchObject({ threadId: "t1", excludeTurns: true });
    }
    // Nothing reads a resume's history, so none is adapted.
    expect(resumed.turns).toBeUndefined();
  });

  test("resume reads the model from the response envelope, not the raw thread", async () => {
    const h = harness({
      "thread/resume": () => ({
        thread: thread("t1", { model: "unreachable-raw-model" }),
        model: "gpt-resumed",
      }),
    });
    await h.engine.start();

    const resumed = await h.engine.resumeThread("t1", { config: BUILD });
    expect(resumed.model).toBe("gpt-resumed");
  });

  test("an unmaterialized thread reads as empty turns, not an error", async () => {
    const h = harness({
      "thread/read": () => {
        const error = new Error(
          "thread t1 is not materialized yet; includeTurns is unavailable before first user message",
        );
        (error as { rpcCode?: number }).rpcCode = -32600;
        throw error;
      },
    });
    await h.engine.start();

    // This is the first-turn ambiguous-dispatch case: "no turns" is the correct
    // reading, and it is what makes a single clean re-dispatch safe.
    const read = await h.engine.readThread("t1", { includeTurns: true });
    expect(read).toEqual({ id: "t1", handle: "t1", turns: [] });
  });

  test("the new unmaterialized error is accepted only for an untouched start snapshot", async () => {
    let reads = 0;
    const h = harness({
      "thread/read": () => {
        reads += 1;
        if (reads === 1) {
          const error = new Error("list_turns is not supported yet");
          (error as { rpcCode?: number }).rpcCode = -32601;
          throw error;
        }
        return {
          thread: thread("t1", {
            historyMode: "paginated",
            path: "/tmp/rollout.jsonl",
            preview: "",
            createdAt: 1,
            updatedAt: 1,
            status: { type: "idle" },
          }),
        };
      },
    });
    await h.engine.start();

    const read = await h.engine.readThread("t1", { includeTurns: true });
    expect(read).toMatchObject({ id: "t1", handle: "t1", turns: [] });
    expect(reads).toBe(2);
  });

  test("unsupported paginated history never masquerades as an unmaterialized thread", async () => {
    let reads = 0;
    const h = harness({
      "thread/read": () => {
        reads += 1;
        if (reads === 1) {
          const error = new Error("list_turns is not supported yet");
          (error as { rpcCode?: number }).rpcCode = -32601;
          throw error;
        }
        return {
          thread: thread("t1", {
            historyMode: "paginated",
            path: "/tmp/rollout.jsonl",
            preview: "persisted prompt",
          }),
        };
      },
    });
    await h.engine.start();

    await expect(h.engine.readThread("t1", { includeTurns: true })).rejects.toThrow(
      "list_turns is not supported yet",
    );
    expect(reads).toBe(2);
  });

  test("a failed metadata cross-check preserves the original history error", async () => {
    let reads = 0;
    const h = harness({
      "thread/read": () => {
        reads += 1;
        const error = new Error(
          reads === 1 ? "list_turns is not supported yet" : "metadata read failed",
        );
        (error as { rpcCode?: number }).rpcCode = reads === 1 ? -32601 : -32603;
        throw error;
      },
    });
    await h.engine.start();

    await expect(h.engine.readThread("t1", { includeTurns: true })).rejects.toThrow(
      "list_turns is not supported yet",
    );
    expect(reads).toBe(2);
  });

  test("a genuine read failure still propagates", async () => {
    const h = harness({
      "thread/read": () => {
        throw new Error("disk on fire");
      },
    });
    await h.engine.start();
    await expect(h.engine.readThread("t1")).rejects.toThrow("disk on fire");
  });

  test("closing a thread unsubscribes and never deletes", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "thread/unsubscribe": () => ({}),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    await h.engine.unsubscribeThread(started.handle);

    const methods = h.child().requests.map((r) => r.method);
    expect(methods).toContain("thread/unsubscribe");
    // Deleting would destroy the user's conversation and its descendants.
    expect(methods).not.toContain("thread/delete");
  });
});

describe("history listing", () => {
  test("requests every root source kind explicitly", async () => {
    const h = harness({ "thread/list": () => ({ data: [], nextCursor: null }) });
    await h.engine.start();
    await h.engine.listThreads();

    const params = h.child().requests.find((r) => r.method === "thread/list")!.params;
    // Omitting sourceKinds silently returns zero threads, emptying the resume
    // dialog for both legacy exec and new appServer conversations.
    expect(params.sourceKinds).toEqual([...ROOT_THREAD_SOURCE_KINDS]);
    expect(params.cwd).toBe("/tmp/workspace");
  });

  test("excludes sub-agent children and foreign working directories", async () => {
    const h = harness({
      "thread/list": () => ({
        data: [
          thread("root-1"),
          thread("child-1", { parentThreadId: "root-1" }),
          thread("other-cwd", { cwd: "/tmp/workspace-sibling" }),
        ],
        nextCursor: null,
      }),
    });
    await h.engine.start();
    const result = await h.engine.listThreads();

    expect(result.threads.map((entry) => entry.id)).toEqual(["root-1"]);
    expect(result.supported).toBe(true);
  });

  test("keeps legacy exec threads created by the SDK engine", async () => {
    const h = harness({
      "thread/list": () => ({
        data: [thread("legacy", { source: "exec" })],
        nextCursor: null,
      }),
    });
    await h.engine.start();
    const result = await h.engine.listThreads();

    expect(result.threads[0]).toMatchObject({ id: "legacy", source: "exec" });
  });

  test("unwraps an object-form session source", async () => {
    const h = harness({
      "thread/list": () => ({
        data: [thread("sub", { source: { subagent: { kind: "review" } }, parentThreadId: null })],
        nextCursor: null,
      }),
    });
    await h.engine.start();
    expect((await h.engine.listThreads()).threads[0]!.source).toBe("subagent");
  });
});

describe("model catalog", () => {
  test("paginates and preserves the server's reasoning order", async () => {
    let call = 0;
    const h = harness({
      "model/list": () => {
        call += 1;
        return call === 1
          ? {
              data: [
                {
                  id: "gpt-5.6-sol",
                  displayName: "GPT-5.6-Sol",
                  description: "frontier",
                  hidden: false,
                  isDefault: true,
                  defaultReasoningEffort: "medium",
                  // Deliberately not alphabetical: the order is meaningful and
                  // clients must not re-sort it.
                  supportedReasoningEfforts: [
                    { reasoningEffort: "low", description: "fast" },
                    { reasoningEffort: "medium", description: "balanced" },
                    { reasoningEffort: "xhigh", description: "deepest" },
                  ],
                  serviceTiers: [{ id: "fast", name: "Fast", description: "" }],
                },
              ],
              nextCursor: "page-2",
            }
          : { data: [{ id: "gpt-5.6-mini", displayName: "Mini" }], nextCursor: null };
      },
    });
    await h.engine.start();
    const models = await h.engine.listModels();

    expect(models.map((model) => model.id)).toEqual(["gpt-5.6-sol", "gpt-5.6-mini"]);
    expect(models[0]!.supportedReasoningEfforts.map((entry) => entry.effort)).toEqual([
      "low",
      "medium",
      "xhigh",
    ]);
    expect(models[0]!.serviceTiers).toEqual(["fast"]);
    expect(models[0]!.isDefault).toBe(true);
  });

  test("rejects an incomplete catalogue rather than looping on a repeated cursor", async () => {
    let calls = 0;
    const h = harness({
      "model/list": () => {
        calls += 1;
        return { data: [{ id: `m${calls}`, displayName: "m" }], nextCursor: "always" };
      },
    });
    await h.engine.start();
    await expect(h.engine.listModels()).rejects.toThrow(
      "Codex model catalogue exceeded its page limit",
    );

    expect(calls).toBe(20);
  });
});

describe("turn dispatch", () => {
  test("sends Persistent as the app-server effort and lets Codex translate it", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "continue" }],
      config: { ...BUILD, reasoningEffort: "persistent" },
      requestId: "req-persistent",
    });
    expect(h.child().requests.find((r) => r.method === "turn/start")?.params.effort).toBe(
      "persistent",
    );
  });

  test("forwards the request id as clientUserMessageId", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    const turn = await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "do the thing" }],
      config: BUILD,
      requestId: "req-42",
    });

    expect(turn).toMatchObject({ threadId: "t1", turnId: "turn-1" });
    const params = h.child().requests.find((r) => r.method === "turn/start")!.params;
    // This is what lets recovery ask "did my request run?" instead of guessing.
    expect(params.clientUserMessageId).toBe("req-42");
    expect(params.input).toEqual([{ type: "text", text: "do the thing", text_elements: [] }]);
  });

  test("forwards outputSchema on turn/start without changing the tool-capable turn", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    const outputSchema = {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
      additionalProperties: false,
    };
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "review it" }],
      config: BUILD,
      outputSchema,
    });

    const params = h.child().requests.find((r) => r.method === "turn/start")!.params;
    expect(params.outputSchema).toEqual(outputSchema);
    expect(params.sandboxPolicy).toEqual({ type: "dangerFullAccess" });
  });

  test("sends a resolved sandboxPolicy object, not the mode shorthand", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: PLAN });
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "plan it" }],
      config: PLAN,
    });

    const params = h.child().requests.find((r) => r.method === "turn/start")!.params;
    expect(params.sandboxPolicy).toEqual({ type: "readOnly", networkAccess: true });
    expect(params.sandbox).toBeUndefined();
  });

  test("carries image attachments", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    await h.engine.startTurn({
      handle: started.handle,
      input: [
        { type: "text", text: "look" },
        { type: "local_image", path: "/tmp/shot.png" },
      ],
      config: BUILD,
    });

    expect(h.child().requests.find((r) => r.method === "turn/start")!.params.input).toEqual([
      { type: "text", text: "look", text_elements: [] },
      { type: "localImage", path: "/tmp/shot.png" },
    ]);
  });

  test("serializes a skill binding as its own input item next to the text", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    await h.engine.startTurn({
      handle: started.handle,
      input: [
        { type: "text", text: "$deploy to staging" },
        { type: "skill", name: "deploy", path: "/repo/.codex/skills/deploy/SKILL.md" },
        { type: "local_image", path: "/tmp/shot.png" },
      ],
      config: BUILD,
    });

    // A skill must never fall through to the image branch.
    expect(h.child().requests.find((r) => r.method === "turn/start")!.params.input).toEqual([
      { type: "text", text: "$deploy to staging", text_elements: [] },
      { type: "skill", name: "deploy", path: "/repo/.codex/skills/deploy/SKILL.md" },
      { type: "localImage", path: "/tmp/shot.png" },
    ]);
  });

  test("an overload rejection is the only immediately retryable failure", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => {
        const error = new Error("ingress queue full");
        (error as { rpcCode?: number }).rpcCode = -32001;
        throw error;
      },
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });

    const failure = await h.engine
      .startTurn({ handle: started.handle, input: [{ type: "text", text: "x" }], config: BUILD })
      .catch((error: unknown) => h.engine.classifyFailure(error));

    expect(failure).toMatchObject({ class: "rejected", retryImmediately: true });
  });

  test("a process exit during dispatch is ambiguous, never retried blind", async () => {
    const h = harness({ "thread/start": () => ({ thread: thread("t1") }) });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });

    const pending = h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "x" }],
      config: BUILD,
      requestId: "req-1",
    });
    h.child().exit(1);

    const failure = await pending.catch((error: unknown) => h.engine.classifyFailure(error));
    expect(failure).toMatchObject({ class: "ambiguous", retryImmediately: false });
  });

  test("a non-overload RPC error is ambiguous and requires reconciliation", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => {
        const error = new Error("internal failure after acceptance");
        (error as { rpcCode?: number }).rpcCode = -32603;
        throw error;
      },
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });

    const failure = await h.engine
      .startTurn({
        handle: started.handle,
        input: [{ type: "text", text: "x" }],
        config: BUILD,
        requestId: "req-ambiguous",
      })
      .catch((error: unknown) => h.engine.classifyFailure(error));

    expect(failure).toMatchObject({ class: "ambiguous", retryImmediately: false });
  });

  test("dispatching on an unknown handle fails loudly", async () => {
    const h = harness();
    await h.engine.start();
    await expect(
      h.engine.startTurn({ handle: "nope", input: [{ type: "text", text: "x" }], config: BUILD }),
    ).rejects.toThrow(/Unknown app-server thread handle/);
  });
});

describe("reconciliation", () => {
  test("reports absent through the 0.153.3 unmaterialized-thread path", async () => {
    let reads = 0;
    const h = harness({
      "thread/read": () => {
        reads += 1;
        if (reads === 1) {
          const error = new Error("list_turns is not supported yet");
          (error as { rpcCode?: number }).rpcCode = -32601;
          throw error;
        }
        return {
          thread: thread("t1", {
            historyMode: "paginated",
            preview: "",
            createdAt: 1,
            updatedAt: 1,
            status: { type: "idle" },
          }),
        };
      },
    });
    await h.engine.start();

    expect(await h.engine.reconcileRequest("t1", "req-1")).toEqual({ result: "absent" });
    expect(reads).toBe(2);
  });

  test("finds an already-dispatched request by client id", async () => {
    const h = harness({
      "thread/read": () => ({
        thread: thread("t1", {
          turns: [
            {
              id: "turn-1",
              status: "completed",
              items: [{ type: "userMessage", clientId: "req-1" }],
            },
          ],
        }),
      }),
    });
    await h.engine.start();

    expect(await h.engine.reconcileRequest("t1", "req-1")).toEqual({
      result: "terminal",
      turnId: "turn-1",
      status: "completed",
      precedingItemIds: [],
      followingItemIds: [],
    });
  });

  test("finds a steering request after the turn's original user message", async () => {
    const h = harness({
      "thread/read": () => ({
        thread: thread("t1", {
          turns: [
            {
              id: "turn-1",
              status: "inProgress",
              itemsView: "full",
              items: [
                { type: "userMessage", clientId: "req-original" },
                { id: "before-steer", type: "agentMessage", text: "working" },
                { type: "userMessage", clientId: "req-steer" },
                { id: "after-steer", type: "commandExecution" },
              ],
            },
          ],
        }),
      }),
    });
    await h.engine.start();

    expect(await h.engine.reconcileRequest("t1", "req-steer")).toEqual({
      result: "attach",
      turnId: "turn-1",
      precedingItemIds: ["before-steer"],
      followingItemIds: ["after-steer"],
      items: [
        { id: "before-steer", type: "agent_message", text: "working" },
        expect.objectContaining({ id: "after-steer", type: "command_execution" }),
      ],
    });
  });

  test("records how much of a turn's item list app-server actually loaded", async () => {
    const h = harness({
      "thread/read": () => ({
        thread: thread("t1", {
          turns: [
            {
              id: "turn-1",
              status: "inProgress",
              itemsView: "summary",
              items: [{ type: "userMessage", clientId: "req-1" }],
            },
            {
              id: "turn-2",
              status: "completed",
              itemsView: "nonsense",
              items: [{ type: "userMessage", clientId: "req-2" }],
            },
          ],
        }),
      }),
    });
    await h.engine.start();

    const read = await h.engine.readThread("t1", { includeTurns: true });
    expect(read?.turns?.map((turn) => turn.itemsView)).toEqual(["summary", undefined]);
  });

  test("reports a still-running turn as attach", async () => {
    const h = harness({
      "thread/read": () => ({
        thread: thread("t1", {
          turns: [
            {
              id: "turn-1",
              status: "inProgress",
              items: [{ type: "userMessage", clientId: "req-1" }],
            },
          ],
        }),
      }),
    });
    await h.engine.start();
    expect(await h.engine.reconcileRequest("t1", "req-1")).toMatchObject({ result: "attach" });
  });

  test("reports absent when the request never landed, making one dispatch safe", async () => {
    const h = harness({ "thread/read": () => ({ thread: thread("t1", { turns: [] }) }) });
    await h.engine.start();
    expect(await h.engine.reconcileRequest("t1", "req-1")).toEqual({ result: "absent" });
  });
});

describe("interrupt lifecycle", () => {
  test("resolves once the terminal turn/completed arrives", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
      "turn/interrupt": () => ({}),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "x" }],
      config: BUILD,
    });

    await h.engine.interruptTurn(started.handle, "turn-1");
    const waiting = h.engine.waitForTurnTerminal(started.handle, "turn-1");

    // The interrupt response alone does not mean stopped.
    h.child().notify("turn/completed", {
      threadId: "t1",
      turn: { id: "turn-1", status: "interrupted" },
    });

    expect(await waiting).toBe("interrupted");
  });

  // app-server may report the turn's end around its interrupt response, before
  // the caller has had a chance to wait. Missing it re-interrupted a finished
  // turn and, when history could not answer, restarted app-server under every
  // other thread.
  test("a turn that ended before the wait began is not escalated", async () => {
    const clock = new ManualClock();
    const h = harness(
      {
        "thread/start": () => ({ thread: thread("t1") }),
        "turn/start": () => ({ turn: { id: "turn-1" } }),
        "turn/interrupt": () => {
          h.child().notify("turn/completed", {
            threadId: "t1",
            turn: { id: "turn-1", status: "interrupted" },
          });
          return {};
        },
      },
      { interruptTimers: clock },
    );
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "x" }],
      config: BUILD,
    });

    await h.engine.interruptTurn(started.handle, "turn-1");
    await h.engine.getSupervisor().notificationQueue.drainAll();
    const waiting = h.engine.waitForTurnTerminal(started.handle, "turn-1", { allowRestart: true });

    expect(clock.pendingCount()).toBe(0);
    expect(await waiting).toBe("interrupted");
    expect(h.child().requests.filter((r) => r.method === "turn/interrupt")).toHaveLength(1);
    expect(h.children).toHaveLength(1);
  });

  test("an end reported while persisted history is read prevents the restart", async () => {
    const clock = new ManualClock();
    let interrupts = 0;
    const h = harness(
      {
        "thread/start": () => ({ thread: thread("t1") }),
        "turn/start": () => ({ turn: { id: "turn-1" } }),
        "turn/interrupt": () => {
          interrupts += 1;
          return {};
        },
        "thread/read": () => {
          h.child().notify("turn/completed", {
            threadId: "t1",
            turn: { id: "turn-1", status: "interrupted" },
          });
          return { thread: thread("t1", { turns: [] }) };
        },
      },
      { interruptTimers: clock },
    );
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "x" }],
      config: BUILD,
    });

    const waiting = h.engine.waitForTurnTerminal(started.handle, "turn-1", { allowRestart: true });
    clock.advance(30);
    // The second wait is armed only after the repeated interrupt is answered.
    while (clock.pendingCount() === 0) await settle();
    expect(interrupts).toBe(1);
    clock.advance(30);

    expect(await waiting).toBe("interrupted");
    expect(h.children).toHaveLength(1);
  });

  // Closing the last tab drops the thread's remembered end, and a later turn
  // replaces it. A Stop already waiting must keep what it saw.
  test.each(["the last tab closes", "a later turn ends"])(
    "an end reported while history is read survives when %s",
    async (then) => {
      const clock = new ManualClock();
      let answerHistory!: () => void;
      const history = new Promise<void>((resolve) => {
        answerHistory = resolve;
      });
      const h = harness(
        {
          "thread/start": () => ({ thread: thread("t1") }),
          "turn/start": () => ({ turn: { id: "turn-1" } }),
          "turn/interrupt": () => ({}),
          "thread/unsubscribe": () => ({}),
          "thread/read": () => history.then(() => ({ thread: thread("t1", { turns: [] }) })),
        },
        { interruptTimers: clock },
      );
      await h.engine.start();
      const started = await h.engine.startThread({ config: BUILD });
      await h.engine.startTurn({
        handle: started.handle,
        input: [{ type: "text", text: "x" }],
        config: BUILD,
      });
      const end = (turnId: string, status: string) =>
        h.child().notify("turn/completed", { threadId: "t1", turn: { id: turnId, status } });

      const waiting = h.engine.waitForTurnTerminal(started.handle, "turn-1", {
        allowRestart: true,
      });
      clock.advance(30);
      while (clock.pendingCount() === 0) await settle();
      clock.advance(30);
      while (!h.child().requests.some((r) => r.method === "thread/read")) await settle();

      end("turn-1", "completed");
      if (then === "a later turn ends") end("turn-2", "failed");
      await h.engine.getSupervisor().notificationQueue.drainAll();
      if (then === "the last tab closes") await h.engine.unsubscribeThread(started.handle);
      answerHistory();

      expect(await waiting).toBe("completed");
      expect(h.children).toHaveLength(1);
    },
  );

  test("re-asks before escalating when no terminal event arrives", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
      "turn/interrupt": () => ({}),
      "thread/read": () => ({
        thread: thread("t1", { turns: [{ id: "turn-1", status: "interrupted", items: [] }] }),
      }),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "x" }],
      config: BUILD,
    });

    const status = await h.engine.waitForTurnTerminal(started.handle, "turn-1", { timeoutMs: 10 });

    // Persisted state settled it without needing a restart.
    expect(status).toBe("interrupted");
    expect(h.child().requests.filter((r) => r.method === "turn/interrupt").length).toBeGreaterThan(
      0,
    );
    expect(h.children).toHaveLength(1);
  });

  test("returns unknown rather than falsely reporting idle", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
      "turn/interrupt": () => ({}),
      // Still running, and no terminal event will come.
      "thread/read": () => ({
        thread: thread("t1", { turns: [{ id: "turn-1", status: "inProgress", items: [] }] }),
      }),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "x" }],
      config: BUILD,
    });

    // Saying "idle" here would let a new prompt overlap a live turn.
    expect(await h.engine.waitForTurnTerminal(started.handle, "turn-1", { timeoutMs: 10 })).toBe(
      "unknown",
    );
  });

  test("restarts the child only as an explicit last resort", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
      "turn/interrupt": () => ({}),
      "thread/read": () => ({
        thread: thread("t1", { turns: [{ id: "turn-1", status: "inProgress", items: [] }] }),
      }),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "x" }],
      config: BUILD,
    });

    const status = await h.engine.waitForTurnTerminal(started.handle, "turn-1", {
      timeoutMs: 10,
      allowRestart: true,
    });

    expect(status).toBe("interrupted");
    expect(h.children).toHaveLength(2);
  });
});

describe("notification fan-out", () => {
  test("streams deltas and the authoritative item as engine events", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
    });
    await h.engine.start();
    const started = await h.engine.startThread({ config: BUILD });
    await h.engine.startTurn({
      handle: started.handle,
      input: [{ type: "text", text: "x" }],
      config: BUILD,
    });

    const child = h.child();
    child.notify("turn/started", { threadId: "t1", turn: { id: "turn-1" } });
    child.notify("item/agentMessage/delta", {
      threadId: "t1",
      turnId: "turn-1",
      itemId: "i1",
      delta: "par",
    });
    child.notify("item/completed", {
      threadId: "t1",
      turnId: "turn-1",
      item: { id: "i1", type: "agentMessage", text: "partial complete" },
    });
    child.notify("turn/completed", {
      threadId: "t1",
      turn: { id: "turn-1", status: "completed" },
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    expect(h.events.map((event) => event.kind)).toEqual(
      expect.arrayContaining([
        "turn.started",
        "item.text.delta",
        "item.completed",
        "turn.completed",
      ]),
    );
  });

  test("events from a replaced generation are discarded", async () => {
    const h = harness({
      "thread/start": () => ({ thread: thread("t1") }),
      "turn/start": () => ({ turn: { id: "turn-1" } }),
    });
    await h.engine.start();
    const firstChild = h.child();
    firstChild.exit(1);
    await h.engine.getSupervisor().ensureReady();

    h.events.length = 0;
    // Generation 1 is dead; anything it says describes state that no longer
    // exists and must not be applied to the new process's threads.
    firstChild.notify("item/agentMessage/delta", {
      threadId: "t1",
      turnId: "turn-1",
      itemId: "i1",
      delta: "stale",
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    expect(h.events.filter((event) => event.kind === "item.text.delta")).toHaveLength(0);
  });

  test("an unknown notification is counted, not fatal", async () => {
    const h = harness();
    await h.engine.start();
    h.child().notify("codex/invented/method", { threadId: "t1" });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    expect(h.engine.getHealth().unknownNotifications).toBe(1);
    expect(h.events.some((event) => event.kind === "unknown.protocol")).toBe(true);
  });

  test("replayHistory rebuilds a transcript through the live event path", async () => {
    const h = harness();
    await h.engine.start();
    h.events.length = 0;

    h.engine.replayHistory("t1", [
      {
        id: "turn-1",
        status: "completed",
        items: [
          { id: "u1", type: "userMessage", clientId: "req-1" },
          { id: "a1", type: "agentMessage", text: "answer" },
        ],
      },
    ]);

    // Same events a live stream would have produced, so a rehydrated transcript
    // cannot drift from the original.
    expect(h.events.map((event) => event.kind)).toEqual([
      "turn.started",
      "item.completed",
      "turn.completed",
    ]);
  });
});

describe("server requests", () => {
  test("an unexpected approval is declined and surfaced to the transcript", async () => {
    const h = harness({ "thread/start": () => ({ thread: thread("t1") }) });
    await h.engine.start();

    h.child().stdout.pushMessage({
      jsonrpc: "2.0",
      id: "srv-1",
      method: "item/fileChange/requestApproval",
      params: { threadId: "t1", turnId: "turn-1", itemId: "i1" },
    });
    await settle();
    await settle();

    const answer = h
      .child()
      .stdin.parsed()
      .find((message) => message.id === "srv-1");
    expect(answer).toMatchObject({ result: { decision: "decline" } });
    // The user is told why, instead of watching the turn stall.
    expect(
      h.events.some(
        (event) => event.kind === "error" && event.error.code === "server-request-declined",
      ),
    ).toBe(true);
  });

  test("exposes parked approval and interaction snapshots through the engine", async () => {
    const h = harness();
    h.engine.setApprovalHandlers({
      present: () => true,
      resolved: () => undefined,
    });
    h.engine.setInteractionHandlers({
      present: () => true,
      resolved: () => undefined,
    });
    await h.engine.start();

    h.child().stdout.pushMessage({
      jsonrpc: "2.0",
      id: "approval-1",
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "t1",
        turnId: "turn-1",
        itemId: "item-1",
        command: "echo ok",
        cwd: "/tmp/ws",
      },
    });
    h.child().stdout.pushMessage({
      jsonrpc: "2.0",
      id: "question-1",
      method: "item/tool/requestUserInput",
      params: {
        threadId: "t1",
        turnId: "turn-1",
        itemId: "item-2",
        questions: [
          {
            id: "q",
            header: "Choice",
            question: "Continue?",
            options: [{ label: "Yes" }],
          },
        ],
      },
    });
    await settle();

    expect(h.engine.getParkedApprovals()).toHaveLength(1);
    expect(h.engine.getParkedInteractions()).toHaveLength(1);
  });

  test("withdraws a dead generation's approval before a late answer can approve it", async () => {
    const h = harness();
    const resolutions: string[] = [];
    h.engine.setApprovalHandlers({
      present: () => true,
      resolved: (_request, _decision, resolution) => resolutions.push(resolution),
    });
    await h.engine.start();
    h.child().stdout.pushMessage({
      jsonrpc: "2.0",
      id: "approval-dead",
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "t1",
        turnId: "turn-1",
        itemId: "item-1",
        command: "echo never-runs",
        cwd: "/tmp/ws",
      },
    });
    await settle();
    const approvalId = h.engine.getParkedApprovals()[0]!.approvalId;

    h.child().exit(1);

    expect(h.engine.resolveApproval(approvalId, "approve")).toBe(false);
    expect(resolutions).toEqual(["engine-restarted"]);
    expect(h.engine.getParkedApprovals()).toEqual([]);
  });

  test("unknown server requests are answered with a JSON-RPC method error", async () => {
    const h = harness();
    await h.engine.start();
    h.child().stdout.pushMessage({
      jsonrpc: "2.0",
      id: "future-1",
      method: "future/request",
      params: {},
    });
    await settle();

    const response = h.child().stdin.lines.join("");
    expect(response).toContain('"id":"future-1"');
    expect(response).toContain('"code":-32601');
  });
});

describe("thread operations behind the new session routes", () => {
  test("forkThread forwards lastTurnId and binds the returned thread", async () => {
    const h = harness({
      "thread/fork": () => ({
        thread: thread("fork-1", { model: "unreachable-raw-model" }),
        model: "gpt-forked",
      }),
    });
    await h.engine.start();

    const forked = await h.engine.forkThread("t1", BUILD, "turn-3");

    expect(forked.id).toBe("fork-1");
    // A handle is what every later call addresses; a fork with none would be
    // unusable even though the RPC succeeded.
    expect(forked.handle).toBeTruthy();
    expect(forked.model).toBe("gpt-forked");
    expect(
      h.child().requests.find((entry) => entry.method === "thread/fork")?.params,
    ).toMatchObject({ threadId: "t1", lastTurnId: "turn-3" });
  });

  test("forkThread omits lastTurnId entirely when forking the whole thread", async () => {
    const h = harness({ "thread/fork": () => ({ thread: thread("fork-1") }) });
    await h.engine.start();
    await h.engine.forkThread("t1", BUILD);

    const params = h.child().requests.find((entry) => entry.method === "thread/fork")?.params;
    // Sending `lastTurnId: undefined` would serialize as an explicit null and
    // truncate the fork at nothing.
    expect(params && "lastTurnId" in params).toBe(false);
  });

  test("a rejected fork propagates rather than yielding a half-bound thread", async () => {
    const h = harness({
      "thread/fork": () => {
        throw new Error("no such turn");
      },
    });
    await h.engine.start();
    await expect(h.engine.forkThread("t1", BUILD, "turn-nope")).rejects.toThrow("no such turn");
  });

  test("compactThread starts compaction and does not wait for it to finish", async () => {
    const h = harness({ "thread/compact/start": () => ({}) });
    await h.engine.start();
    await h.engine.compactThread("t1");

    expect(
      h.child().requests.find((entry) => entry.method === "thread/compact/start")?.params,
    ).toEqual({ threadId: "t1" });
  });

  test("a rejected compaction propagates so the caller can release the busy state", async () => {
    const h = harness({
      "thread/compact/start": () => {
        throw new Error("nothing to compact");
      },
    });
    await h.engine.start();
    await expect(h.engine.compactThread("t1")).rejects.toThrow("nothing to compact");
  });

  test("steerTurn pins the expected turn and returns the turn it steered", async () => {
    const h = harness({ "turn/steer": () => ({ turnId: "turn-1" }) });
    await h.engine.start();

    const turnId = await h.engine.steerTurn(
      "t1",
      "turn-1",
      [{ type: "text", text: "also check the tests" }],
      "req-9",
    );

    expect(turnId).toBe("turn-1");
    expect(h.child().requests.find((entry) => entry.method === "turn/steer")?.params).toMatchObject(
      {
        threadId: "t1",
        // Without expectedTurnId the steer could land on a turn the user never
        // saw, which is the whole reason the caller reports "mismatch".
        expectedTurnId: "turn-1",
        clientUserMessageId: "req-9",
        input: [{ type: "text", text: "also check the tests" }],
      },
    );
  });

  test("steerTurn omits the client id when no request id was supplied", async () => {
    const h = harness({ "turn/steer": () => ({ turnId: "turn-1" }) });
    await h.engine.start();
    await h.engine.steerTurn("t1", "turn-1", [{ type: "text", text: "x" }]);

    const params = h.child().requests.find((entry) => entry.method === "turn/steer")?.params;
    expect(params && "clientUserMessageId" in params).toBe(false);
  });

  test("startReview reads the turn id out of the nested turn object", async () => {
    const h = harness({
      "review/start": () => ({ reviewThreadId: "review-1", turn: { id: "turn-r" } }),
    });
    await h.engine.start();

    const review = await h.engine.startReview("t1", { type: "uncommittedChanges" });

    // The response nests the turn; reading `response.turnId` would silently
    // yield undefined and register an accumulator on nothing.
    expect(review).toEqual({ reviewThreadId: "review-1", turnId: "turn-r" });
    expect(h.child().requests.find((entry) => entry.method === "review/start")?.params).toEqual({
      threadId: "t1",
      target: { type: "uncommittedChanges" },
      delivery: "inline",
    });
  });

  test("startReview forwards each target shape, always inline", async () => {
    const h = harness({
      "review/start": () => ({ reviewThreadId: "review-1", turn: { id: "turn-r" } }),
    });
    await h.engine.start();

    await h.engine.startReview("t1", { type: "baseBranch", branch: "main" });
    expect(h.child().requests.at(-1)?.params).toMatchObject({
      target: { type: "baseBranch", branch: "main" },
      delivery: "inline",
    });

    await h.engine.startReview("t1", { type: "commit", sha: "abc123", title: null });
    expect(h.child().requests.at(-1)?.params).toMatchObject({
      target: { type: "commit", sha: "abc123", title: null },
    });

    await h.engine.startReview("t1", { type: "custom", instructions: "check the auth path" });
    expect(h.child().requests.at(-1)?.params).toMatchObject({
      target: { type: "custom", instructions: "check the auth path" },
    });
  });
});

describe("skill inventory", () => {
  test("lists skills for the workspace, reloading from disk only when asked", async () => {
    const response = {
      data: [
        {
          cwd: "/tmp/workspace",
          skills: [
            {
              name: "review",
              description: "Review changes",
              path: "/tmp/workspace/.codex/skills/review/SKILL.md",
              scope: "repo",
              enabled: true,
              pluginId: null,
            },
          ],
          errors: [],
        },
      ],
    };
    const h = harness({ "skills/list": () => response });
    await h.engine.start();

    const listed = await h.engine.listSkills({ cwd: "/tmp/workspace" });
    // Unlike the health projection, the executable inventory keeps the path.
    expect(listed).toEqual({ result: response, generation: h.engine.info().generation });
    await h.engine.listSkills({ cwd: "/tmp/workspace", forceReload: true });
    const calls = h.child().requests.filter((request) => request.method === "skills/list");
    expect(calls.map((call) => call.params)).toEqual([
      { cwds: ["/tmp/workspace"] },
      { cwds: ["/tmp/workspace"], forceReload: true },
    ]);
  });

  test("skills/changed becomes an invalidation event instead of being ignored", async () => {
    const h = harness();
    await h.engine.start();
    h.child().notify("skills/changed", {});
    await h.engine.getSupervisor().notificationQueue.drainAll();
    expect(h.events.filter((event) => event.kind === "skills.changed")).toHaveLength(1);
    expect(h.engine.getHealth().unknownNotifications).toBe(0);
  });
});

describe("runtime health", () => {
  const HEALTH_HANDLERS = {
    "mcpServerStatus/list": () => ({
      data: [{ name: "deploy", serverInfo: { name: "deploy", version: "1" }, tools: {} }],
      nextCursor: null,
    }),
    "skills/list": () => ({
      data: [
        {
          cwd: "/private/workspace",
          skills: [
            {
              name: "review",
              description: "Review changes",
              path: "/private/workspace/.codex/skills/review/SKILL.md",
              scope: "repo",
              enabled: true,
            },
          ],
          errors: [],
        },
      ],
    }),
    "hooks/list": () => ({
      data: [
        {
          cwd: "/private/workspace",
          hooks: [
            {
              key: "pre-turn",
              eventName: "preTurn",
              handlerType: "command",
              command: "./hook.sh",
              sourcePath: "/private/workspace/hooks.json",
              source: "project",
              enabled: true,
              isManaged: false,
              trustStatus: "trusted",
            },
          ],
          warnings: [],
          errors: [],
        },
      ],
    }),
    "account/rateLimits/read": () => ({ rateLimits: { primary: { usedPercent: 4 } } }),
  };

  test("collects every panel in one snapshot", async () => {
    const h = harness(HEALTH_HANDLERS);
    await h.engine.start();

    const health = (await h.engine.getRuntimeHealth("t1")) as Record<string, unknown>;
    expect(health.engine).toMatchObject({ state: expect.any(String) });
    expect(health.mcp).toMatchObject({ data: [{ name: "deploy" }] });
    expect(health.skills).toMatchObject({ data: [{ skills: [{ name: "review" }] }] });
    expect(health.hooks).toMatchObject({ data: [{ hooks: [{ eventName: "preTurn" }] }] });
    expect(health.rateLimits).toMatchObject({ rateLimits: { primary: { usedPercent: 4 } } });
    expect(
      h.child().requests.find((entry) => entry.method === "mcpServerStatus/list")?.params,
    ).toMatchObject({ threadId: "t1", detail: "full" });
  });

  test("reports each skill that failed to load as an error notice without its path", async () => {
    const h = harness({
      ...HEALTH_HANDLERS,
      "skills/list": () => ({
        data: [
          {
            cwd: "/private/workspace",
            skills: [],
            errors: [
              {
                path: "/private/workspace/.codex/skills/broken/SKILL.md",
                message: "invalid frontmatter in /private/workspace/.codex/skills/broken/SKILL.md",
              },
            ],
          },
        ],
      }),
    });
    await h.engine.start();

    const health = (await h.engine.getRuntimeHealth("t1")) as {
      notices: Array<Record<string, unknown>>;
    };
    expect(health.notices).toContainEqual(
      expect.objectContaining({
        method: "skill/load",
        message: "Codex skill broken failed to load",
        severity: "error",
        id: expect.stringMatching(/^skill:broken:[a-z0-9]+$/),
        subject: "broken",
      }),
    );
    const notice = health.notices.find((entry) => entry.method === "skill/load");
    expect(String(notice?.detail)).not.toContain("/private/workspace");
  });

  test("bounds skill notices and keeps namesakes and pathless errors distinct", async () => {
    const h = harness({
      ...HEALTH_HANDLERS,
      "skills/list": () => ({
        data: [
          {
            errors: [
              { path: "/root/a/shared/SKILL.md", message: "first" },
              { path: "/root/b/shared/SKILL.md", message: "second" },
              { message: "pathless" },
              ...Array.from({ length: 20 }, (_, index) => ({
                path: `/root/skill-${index}/SKILL.md`,
                message: "bad",
              })),
            ],
          },
        ],
      }),
    });
    await h.engine.start();
    const health = (await h.engine.getRuntimeHealth("t1")) as {
      notices: Array<{ method: string; id?: string }>;
    };
    const notices = health.notices.filter((notice) => notice.method === "skill/load");
    expect(notices).toHaveLength(16);
    expect(new Set(notices.map((notice) => notice.id)).size).toBe(16);
    expect(notices[0]?.id).toMatch(/^skill:shared:/);
    expect(notices[1]?.id).toMatch(/^skill:shared:/);
    expect(notices[0]?.id).not.toBe(notices[1]?.id);
    expect(notices[2]?.id).toBe("skill:2");
  });

  test("reports no skill notice once skills/list is clean", async () => {
    const h = harness(HEALTH_HANDLERS);
    await h.engine.start();
    const health = (await h.engine.getRuntimeHealth("t1")) as {
      notices: Array<{ method: string }>;
    };
    expect(health.notices.some((entry) => entry.method === "skill/load")).toBe(false);
  });

  /**
   * `/global/health` is public and stripped, so the drift counters an operator
   * watches after a Codex bump live on this authenticated snapshot instead.
   */
  test("reports the protocol drift counters", async () => {
    const h = harness(HEALTH_HANDLERS);
    await h.engine.start();
    h.child().notify("codex/invented/method", { threadId: "t1" });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    const health = (await h.engine.getRuntimeHealth()) as {
      protocol: {
        unknownNotifications: number;
        unsupportedItems: number;
        serverRequests: { pending: number; awaitingUser: number };
      };
    };
    expect(health.protocol.unknownNotifications).toBe(1);
    expect(health.protocol.unsupportedItems).toBe(0);
    expect(health.protocol.serverRequests).toMatchObject({ pending: 0, awaitingUser: 0 });
  });

  test("follows every MCP status page, for the inventory and the health snapshot", async () => {
    const pages: Record<string, { data: unknown[]; nextCursor: string | null }> = {
      "": { data: [{ name: "a", tools: {} }], nextCursor: "p2" },
      p2: { data: [{ name: "b", tools: {} }], nextCursor: "p3" },
      p3: { data: [{ name: "c", tools: {} }], nextCursor: null },
    };
    const h = harness({
      ...HEALTH_HANDLERS,
      "mcpServerStatus/list": (params) => pages[String(params.cursor ?? "")]!,
    });
    await h.engine.start();

    const inventory = (await h.engine.listMcpServers("t1")) as {
      data: Array<{ name: string }>;
      nextCursor: string | null;
    };
    expect(inventory.data.map((entry) => entry.name)).toEqual(["a", "b", "c"]);
    expect(inventory.nextCursor).toBeNull();
    const calls = h
      .child()
      .requests.filter((entry) => entry.method === "mcpServerStatus/list")
      .map((entry) => entry.params);
    expect(calls.map((params) => params.cursor)).toEqual([undefined, "p2", "p3"]);
    expect(calls.every((params) => params.threadId === "t1")).toBe(true);

    const health = (await h.engine.getRuntimeHealth("t1")) as {
      mcp: { data: Array<{ name: string }> };
    };
    expect(health.mcp.data.map((entry) => entry.name)).toEqual(["a", "b", "c"]);
  });

  test.each([null, { unexpected: true }, "invalid"])(
    "a malformed later MCP page (%j) preserves preceding pages and stops paging",
    async (data) => {
      const h = harness({
        ...HEALTH_HANDLERS,
        "mcpServerStatus/list": (params) =>
          params.cursor
            ? { data, nextCursor: "unread" }
            : { data: [{ name: "a", tools: {} }], nextCursor: "p2" },
      });
      await h.engine.start();
      const inventory = (await h.engine.listMcpServers("t1")) as {
        data: Array<{ name: string }>;
        nextCursor: string;
      };
      expect(inventory.data.map((entry) => entry.name)).toEqual(["a"]);
      expect(inventory.nextCursor).toBe("unread");
      const health = (await h.engine.getRuntimeHealth("t1")) as {
        mcp: { data: Array<{ name: string }> };
        skills: unknown;
        hooks: unknown;
      };
      expect(health.mcp.data.map((entry) => entry.name)).toEqual(["a"]);
      expect(health.skills).toMatchObject({ data: [{ skills: [{ name: "review" }] }] });
      expect(health.hooks).not.toHaveProperty("error");
      const calls = h.child().requests.filter((entry) => entry.method === "mcpServerStatus/list");
      expect(calls.map((entry) => entry.params.cursor)).toEqual([undefined, "p2", undefined, "p2"]);
      expect(calls.every((entry) => entry.params.threadId === "t1")).toBe(true);
    },
  );

  test("a rejected later MCP page rejects inventory and degrades only the health MCP panel", async () => {
    const h = harness({
      ...HEALTH_HANDLERS,
      "mcpServerStatus/list": (params) => {
        if (params.cursor) throw new Error("later page unavailable");
        return { data: [{ name: "a", tools: {} }], nextCursor: "p2" };
      },
    });
    await h.engine.start();
    await expect(h.engine.listMcpServers("t1")).rejects.toThrow("later page unavailable");
    const health = (await h.engine.getRuntimeHealth("t1")) as Record<string, unknown>;
    expect(health.mcp).toEqual({ error: "Unavailable" });
    expect(health.skills).toMatchObject({ data: [{ skills: [{ name: "review" }] }] });
    expect(health.hooks).not.toHaveProperty("error");
    expect(health.rateLimits).not.toHaveProperty("error");
    const calls = h.child().requests.filter((entry) => entry.method === "mcpServerStatus/list");
    expect(calls.map((entry) => entry.params.cursor)).toEqual([undefined, "p2", undefined, "p2"]);
    expect(calls.every((entry) => entry.params.threadId === "t1")).toBe(true);
  });

  test("stops at the MCP status page bound and keeps the cursor", async () => {
    let served = 0;
    const h = harness({
      "mcpServerStatus/list": () => {
        served += 1;
        return { data: [{ name: `s${served}`, tools: {} }], nextCursor: `after-${served}` };
      },
    });
    await h.engine.start();

    const inventory = (await h.engine.listMcpServers()) as {
      data: unknown[];
      nextCursor: string | null;
    };
    expect(served).toBe(10);
    expect(inventory.data).toHaveLength(10);
    expect(inventory.nextCursor).toBe("after-10");
  });

  test("scopes the MCP list to the whole environment when no thread is given", async () => {
    const h = harness(HEALTH_HANDLERS);
    await h.engine.start();
    await h.engine.getRuntimeHealth();

    const params = h
      .child()
      .requests.find((entry) => entry.method === "mcpServerStatus/list")?.params;
    expect(params && "threadId" in params).toBe(false);
  });

  test("one failing sub-request degrades a single panel, not the whole view", async () => {
    // Promise.allSettled is the point: an app-server too old for `hooks/list`
    // must not make the MCP and skills panels unusable too.
    const h = harness({
      ...HEALTH_HANDLERS,
      "hooks/list": () => {
        throw new Error("hooks/list unavailable");
      },
    });
    await h.engine.start();

    const health = (await h.engine.getRuntimeHealth()) as Record<string, unknown>;
    expect(health.hooks).toEqual({ error: "Unavailable" });
    expect(health.mcp).toMatchObject({ data: [{ name: "deploy" }] });
    expect(health.skills).toMatchObject({ data: [{ skills: [{ name: "review" }] }] });
  });

  test("every sub-request failing still returns a renderable snapshot", async () => {
    const h = harness({
      "skills/list": () => {
        throw new Error("skills unavailable");
      },
    });
    await h.engine.start();

    const health = (await h.engine.getRuntimeHealth()) as Record<string, unknown>;
    for (const key of ["mcp", "skills", "hooks", "rateLimits"]) {
      expect(health[key]).toMatchObject({ error: expect.any(String) });
    }
    expect(health.engine).toBeDefined();
  });

  test("the MCP inventory is redacted and its auth mode dropped", async () => {
    const h = harness({
      ...HEALTH_HANDLERS,
      "mcpServerStatus/list": () => ({
        data: [
          {
            name: "deploy",
            authStatus: "bearerToken",
            serverInfo: {
              name: "deploy",
              websiteUrl: "https://deploy.test/api?api_key=abcdef123456",
            },
            headers: { Authorization: "Bearer abcdef1234567890" },
            tools: { ship: { description: "Ships it" } },
          },
        ],
      }),
    });
    await h.engine.start();

    const health = (await h.engine.getRuntimeHealth()) as { mcp: { data: unknown[] } };
    const server = health.mcp.data[0] as Record<string, unknown>;
    // Only explicitly useful inventory fields leave the bridge.
    expect(server.authStatus).toBeUndefined();
    expect(server.headers).toBeUndefined();
    expect(JSON.stringify(health)).not.toContain("abcdef123456");
    // The useful inventory survives.
    expect(server.name).toBe("deploy");
    expect(server.tools).toMatchObject({ ship: { description: "Ships it" } });
  });

  test("hook commands, environments, and paths are omitted without emptying the panel", async () => {
    const h = harness({
      ...HEALTH_HANDLERS,
      "hooks/list": () => ({
        data: [
          {
            cwd: "/Users/private/project",
            hooks: [
              {
                key: "pre-turn",
                eventName: "preTurn",
                handlerType: "command",
                command: "curl -H 'Authorization: Bearer ghp_0123456789abcdefghij' https://x.test",
                env: { OPENAI_API_KEY: "sk-live-0123456789abcdef" },
                sourcePath: "/Users/private/project/hooks.json",
                source: "project",
                enabled: true,
                isManaged: false,
                trustStatus: "trusted",
              },
            ],
            warnings: ["private warning"],
            errors: [],
          },
        ],
      }),
    });
    await h.engine.start();

    const health = (await h.engine.getRuntimeHealth()) as { hooks: { data: unknown[] } };
    const hook = (health.hooks.data[0] as { hooks: Record<string, unknown>[] }).hooks[0]!;
    expect(hook.eventName).toBe("preTurn");
    expect(hook.env).toBeUndefined();
    expect(hook.command).toBeUndefined();
    expect(JSON.stringify(health.hooks)).not.toContain("/Users/private");
  });

  test("engine and rate-limit panels expose only the allowlisted public fields", async () => {
    const h = harness({
      ...HEALTH_HANDLERS,
      "account/rateLimits/read": () => ({
        rateLimits: {
          limitName: "Pro",
          primary: {
            usedPercent: 12,
            resetsAt: 42,
            windowDurationMins: 10_080,
            rawTokenCount: 99,
          },
          secondary: {
            usedPercent: 34,
            resetsAt: 84,
            windowDurationMins: 300,
            internalWindowId: "private-window-id",
          },
          credits: { balance: "123.45", hasCredits: true },
          spendControl: { monthlyLimit: 500 },
        },
        rateLimitsByLimitId: {
          codex: {
            limitName: "Codex",
            primary: {
              usedPercent: 56,
              resetsAt: 126,
              windowDurationMins: 300,
              private: "drop-me",
            },
            secondary: null,
            credits: { balance: "999.00" },
          },
          review: {
            limitName: "Review",
            primary: { usedPercent: 78, windowDurationMins: 10_080 },
          },
        },
        account: { email: "private@example.test" },
      }),
    });
    await h.engine.start();

    const health = (await h.engine.getRuntimeHealth()) as Record<string, unknown>;
    const serialized = JSON.stringify(health);
    expect(health.engine).toEqual({
      state: "ready",
      generation: 1,
      codexVersion: "0.145.0",
      restartCount: 0,
      circuitOpen: false,
    });
    expect(health.rateLimits).toEqual({
      rateLimits: {
        limitName: "Pro",
        primary: { usedPercent: 12, resetsAt: 42, windowDurationMins: 10_080 },
        secondary: { usedPercent: 34, resetsAt: 84, windowDurationMins: 300 },
      },
      rateLimitsByLimitId: {
        codex: {
          limitName: "Codex",
          primary: { usedPercent: 56, resetsAt: 126, windowDurationMins: 300 },
        },
        review: {
          limitName: "Review",
          primary: { usedPercent: 78, windowDurationMins: 10_080 },
        },
      },
    });
    expect(serialized).not.toContain("codexHome");
    expect(serialized).not.toContain('"pid"');
    expect(serialized).not.toContain("private@example.test");
    expect(serialized).not.toContain("123.45");
    expect(serialized).not.toContain("monthlyLimit");
    expect(serialized).not.toContain("private-window-id");
    expect(serialized).not.toContain("drop-me");
    expect(serialized).not.toContain("999.00");
  });

  test("invalid rate-limit durations are omitted at the runtime-health boundary", async () => {
    const invalidDurations: unknown[] = [-1, Number.NaN, Number.POSITIVE_INFINITY, "10080"];

    for (const windowDurationMins of invalidDurations) {
      const h = harness({
        ...HEALTH_HANDLERS,
        "account/rateLimits/read": () => ({
          rateLimits: {
            primary: {
              usedPercent: 12,
              windowDurationMins,
            },
          },
        }),
      });
      await h.engine.start();

      const health = (await h.engine.getRuntimeHealth()) as {
        rateLimits: {
          rateLimits: {
            primary: Record<string, unknown>;
          };
        };
      };
      expect(health.rateLimits.rateLimits.primary).toEqual({ usedPercent: 12 });
    }
  });
});

describe("runtime notices", () => {
  async function noticesFor(notifications: Array<[string, unknown]>): Promise<
    Array<{
      method: string;
      message: string;
      severity: "info" | "warning" | "error";
      detail?: string;
      receivedAt: string;
    }>
  > {
    const h = harness();
    await h.engine.start();
    for (const [method, params] of notifications) h.child().notify(method, params);
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();
    const health = (await h.engine.getRuntimeHealth()) as {
      notices: Array<{
        method: string;
        message: string;
        severity: "info" | "warning" | "error";
        detail?: string;
        receivedAt: string;
      }>;
    };
    return health.notices;
  }

  test("captures advisory methods without duplicating routine MCP lifecycle inventory", async () => {
    const captured = await noticesFor([
      ["warning", { message: "a warning" }],
      ["guardianWarning", { message: "a guardian warning" }],
      ["deprecationNotice", { message: "a deprecation" }],
      ["configWarning", { message: "a config warning" }],
      ["model/rerouted", { message: "rerouted" }],
      ["mcpServer/startupStatus/updated", { status: "starting" }],
      // Not advisory: it has a rendering of its own and must not be duplicated
      // into the notice ring.
      ["thread/name/updated", { threadId: "t1", threadName: "not a notice" }],
    ]);

    expect(captured.map((notice) => notice.method)).toEqual([
      "warning",
      "guardianWarning",
      "deprecationNotice",
      "configWarning",
      "model/rerouted",
    ]);
    expect(captured.map((notice) => notice.severity)).toEqual([
      "warning",
      "warning",
      "warning",
      "warning",
      "warning",
    ]);
  });

  test("keeps known lifecycle updates quiet and failure-shaped or unknown updates visible", async () => {
    const captured = await noticesFor([
      ["mcpServer/startupStatus/updated", { name: "docs", status: "starting" }],
      ["mcpServer/startupStatus/updated", { name: "docs", status: "ready" }],
      ["mcpServer/startupStatus/updated", { name: "docs", status: "cancelled" }],
      ["mcpServer/startupStatus/updated", { name: "failed", status: "failed" }],
      ["mcpServer/startupStatus/updated", { name: "errored", error: "Connection refused" }],
      ["mcpServer/startupStatus/updated", { name: "timed-out", failureReason: "Timed out" }],
      ["mcpServer/startupStatus/updated", { name: "retrying", status: "retrying" }],
      ["mcpServer/startupStatus/updated", { name: "unknown" }],
    ]);

    expect(captured.map((notice) => notice.severity)).toEqual([
      "error",
      "error",
      "error",
      "warning",
      "warning",
    ]);
  });

  test("retires an MCP failure when the server later reports ready", async () => {
    const captured = await noticesFor([
      [
        "mcpServer/startupStatus/updated",
        { name: "docs", status: "failed", error: "Connection refused" },
      ],
      ["mcpServer/startupStatus/updated", { name: "docs", status: "ready" }],
    ]);

    expect(captured).toEqual([]);
  });

  test("uses the current MCP inventory to suppress historical failures", async () => {
    const h = harness({
      "mcpServerStatus/list": () => ({
        data: [{ name: "docs", runtimeStatus: "connected", tools: {} }],
      }),
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "docs",
      status: "failed",
      error: "Connection refused",
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    const health = await h.engine.getRuntimeHealth();
    expect(health.notices).toEqual([]);
    const inventory = (await h.engine.listMcpServers()) as {
      data: Array<{ error?: string }>;
    };
    expect(inventory.data[0]?.error).toBeUndefined();
  });

  test("keeps a failure when the matching inventory status is unavailable", async () => {
    const h = harness({
      "mcpServerStatus/list": () => ({
        data: [{ name: "docs", runtimeStatus: null, tools: {} }],
      }),
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      threadId: "t1",
      name: "docs",
      status: "failed",
      error: "Connection refused",
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    const health = await h.engine.getRuntimeHealth("t1");
    expect(health.notices).toEqual([
      expect.objectContaining({ id: "mcp:t1:docs", message: "docs MCP failed to start" }),
    ]);
    const inventory = (await h.engine.listMcpServers("t1")) as {
      data: Array<{ error?: string }>;
    };
    expect(inventory.data[0]?.error).toBe("Connection refused");
  });

  test("retires an MCP failure when a successful inventory omits the server", async () => {
    const h = harness({ "mcpServerStatus/list": () => ({ data: [] }) });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "removed",
      status: "failed",
      error: "Connection refused",
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    expect((await h.engine.getRuntimeHealth()).notices).toEqual([]);
  });

  test("fails open when the MCP inventory cannot be read", async () => {
    const h = harness({
      "mcpServerStatus/list": () => {
        throw new Error("inventory unavailable");
      },
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "docs",
      status: "failed",
      error: "Connection refused",
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    expect((await h.engine.getRuntimeHealth()).notices).toEqual([
      expect.objectContaining({ id: "mcp:global:docs" }),
    ]);
  });

  test("exposes a current MCP failure with stable identity and safe detail", async () => {
    const h = harness({
      "mcpServerStatus/list": () => ({
        data: [{ name: "docs", runtimeStatus: "failed", tools: {} }],
      }),
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      threadId: "t1",
      name: "docs",
      status: "failed",
      error: "Connection refused",
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    const health = await h.engine.getRuntimeHealth("t1");
    expect(health.notices).toEqual([
      expect.objectContaining({
        id: "mcp:t1:docs",
        subject: "docs",
        message: "docs MCP failed to start",
        severity: "error",
      }),
    ]);
    const inventory = (await h.engine.listMcpServers("t1")) as {
      data: Array<{ error?: string }>;
    };
    expect(inventory.data[0]?.error).toBe("Connection refused");
  });

  test("uses accurate messages for authentication and unknown startup states", async () => {
    const authentication = harness({
      "mcpServerStatus/list": () => ({
        data: [{ name: "github", runtimeStatus: "authenticationRequired", tools: {} }],
      }),
    });
    await authentication.engine.start();
    authentication.child().notify("mcpServer/startupStatus/updated", {
      name: "github",
      status: "failed",
      failureReason: "reauthenticationRequired",
    });
    await settle();
    await authentication.engine.getSupervisor().notificationQueue.drainAll();
    expect((await authentication.engine.getRuntimeHealth()).notices).toEqual([
      expect.objectContaining({
        message: "github MCP authentication required",
        severity: "error",
      }),
    ]);

    const unknown = harness({
      "mcpServerStatus/list": () => {
        throw new Error("inventory unavailable");
      },
    });
    await unknown.engine.start();
    unknown.child().notify("mcpServer/startupStatus/updated", {
      name: "docs",
      status: "retrying",
    });
    await settle();
    await unknown.engine.getSupervisor().notificationQueue.drainAll();
    expect((await unknown.engine.getRuntimeHealth()).notices).toEqual([
      expect.objectContaining({
        message: "docs MCP reported a startup warning",
        severity: "warning",
      }),
    ]);
  });

  test("keeps global and thread-scoped recovery identities isolated", async () => {
    const h = harness();
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      threadId: "t1",
      name: "docs",
      status: "failed",
      error: "thread failure",
    });
    h.child().notify("mcpServer/startupStatus/updated", { name: "docs", status: "ready" });
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "github",
      status: "failed",
      error: "global failure",
    });
    h.child().notify("mcpServer/startupStatus/updated", {
      threadId: "t1",
      name: "github",
      status: "cancelled",
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    const health = await h.engine.getRuntimeHealth();
    expect(health.notices.map((notice) => notice.id).sort()).toEqual([
      "mcp:global:github",
      "mcp:t1:docs",
    ]);
  });

  test("does not attach a thread-scoped failure to a global-only inventory", async () => {
    const h = harness({
      "mcpServerStatus/list": () => ({
        data: [{ name: "docs", runtimeStatus: "failed", tools: {} }],
      }),
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      threadId: "t1",
      name: "docs",
      status: "failed",
      error: "thread secret",
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    const globalOnly = (await h.engine.listMcpServers(null)) as {
      data: Array<{ error?: string }>;
    };
    const owningThread = (await h.engine.listMcpServers("t1")) as {
      data: Array<{ error?: string }>;
    };
    expect(globalOnly.data[0]?.error).toBeUndefined();
    expect(owningThread.data[0]?.error).toBe("thread secret");
  });

  test("retains existing diagnostics when MCP reload fails", async () => {
    const h = harness({
      "mcpServerStatus/list": () => ({
        data: [{ name: "docs", runtimeStatus: "failed", tools: {} }],
      }),
      "config/mcpServer/reload": () => {
        throw new Error("reload unavailable");
      },
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "docs",
      status: "failed",
      error: "Connection refused",
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    await expect(h.engine.reconnectMcpServers()).rejects.toThrow("reload unavailable");
    expect((await h.engine.getRuntimeHealth()).notices).toEqual([
      expect.objectContaining({ id: "mcp:global:docs" }),
    ]);
  });

  test("successful MCP reload removes only notices that predate the request", async () => {
    let emitFreshFailure = () => undefined;
    const h = harness({
      "mcpServerStatus/list": () => ({
        data: [{ name: "docs", runtimeStatus: "failed", tools: {} }],
      }),
      "config/mcpServer/reload": () => {
        emitFreshFailure();
        return {};
      },
    });
    emitFreshFailure = () => {
      h.child().notify("mcpServer/startupStatus/updated", {
        name: "docs",
        status: "failed",
        error: "fresh failure",
      });
    };
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "docs",
      status: "failed",
      error: "old failure",
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    await h.engine.reconnectMcpServers();
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();
    const inventory = (await h.engine.listMcpServers()) as {
      data: Array<{ error?: string }>;
    };
    expect(inventory.data[0]?.error).toBe("fresh failure");
  });

  test("exposes only the selected provider detail fields", async () => {
    const captured = await noticesFor([
      ["warning", { message: "m", reason: "r", error: "e", status: "s" }],
      ["warning", { reason: "r", error: "e", status: "s" }],
      ["warning", { error: "e", status: "s" }],
      ["warning", { status: "s" }],
    ]);
    expect(captured.map((notice) => notice.message)).toEqual([
      "Codex reported warning",
      "Codex reported warning",
      "Codex reported warning",
      "Codex reported warning",
    ]);
    expect(captured.map((notice) => notice.detail)).toEqual(["m\nr\ne\ns", "r\ne\ns", "e\ns", "s"]);
  });

  test("turns structured MCP, config, and reroute notifications into readable detail", async () => {
    const captured = await noticesFor([
      [
        "mcpServer/startupStatus/updated",
        {
          name: "context7",
          status: "failed",
          error: "Connection timed out",
          failureReason: "reauthenticationRequired",
        },
      ],
      ["configWarning", { summary: "Ignored setting", details: "Use the new key instead" }],
      [
        "model/rerouted",
        {
          threadId: "thread-1",
          fromModel: "gpt-5.6",
          toModel: "gpt-5.6-codex",
          reason: "The coding model is available",
        },
      ],
    ]);

    expect(Object.fromEntries(captured.map((notice) => [notice.method, notice.detail]))).toEqual({
      "mcpServer/startupStatus/updated":
        "context7: failed\nConnection timed out\nreauthenticationRequired",
      configWarning: "Ignored setting\nUse the new key instead",
      "model/rerouted": "gpt-5.6 → gpt-5.6-codex\nThe coding model is available",
    });
  });

  test("isolates thread notices while retaining engine-global notices", async () => {
    const h = harness();
    await h.engine.start();
    h.child().notify("warning", { threadId: "thread-1", message: "warning for one" });
    h.child().notify("guardianWarning", {
      threadId: "thread-2",
      message: "warning for two",
    });
    h.child().notify("warning", { message: "unattributed warning" });
    h.child().notify("configWarning", {
      summary: "Global configuration warning",
      details: "Visible to every thread",
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    const detailsFor = async (threadId?: string | null) => {
      const health = (await h.engine.getRuntimeHealth(threadId)) as {
        notices: Array<{ detail?: string }>;
      };
      return health.notices.map((notice) => notice.detail).sort();
    };

    expect(await detailsFor("thread-1")).toEqual([
      "Global configuration warning\nVisible to every thread",
      "warning for one",
    ]);
    expect(await detailsFor("thread-2")).toEqual([
      "Global configuration warning\nVisible to every thread",
      "warning for two",
    ]);
    expect(await detailsFor(null)).toEqual([
      "Global configuration warning\nVisible to every thread",
    ]);
    expect(await detailsFor()).toEqual([
      "Global configuration warning\nVisible to every thread",
      "unattributed warning",
      "warning for one",
      "warning for two",
    ]);
  });

  test("falls back to a readable form of the method when nothing is quotable", async () => {
    const captured = await noticesFor([
      ["mcpServer/startupStatus/updated", {}],
      ["configWarning", { message: 7, reason: null }],
      ["warning", undefined],
    ]);
    expect(captured.map((notice) => notice.message)).toEqual([
      "Codex reported mcpServer startupStatus updated",
      "Codex reported configWarning",
      "Codex reported warning",
    ]);
  });

  test("a very long notice keeps a bounded detail behind its generic label", async () => {
    const captured = await noticesFor([["warning", { message: "x".repeat(5_000) }]]);
    expect(captured[0]?.message).toBe("Codex reported warning");
    expect(captured[0]?.detail).toHaveLength(1_000);
  });

  test("the notice ring keeps only the most recent 100", async () => {
    const captured = await noticesFor(
      Array.from(
        { length: 130 },
        (_, index) => ["warning", { message: `w${index}` }] as [string, unknown],
      ),
    );
    expect(captured).toHaveLength(100);
    expect(captured.every((notice) => notice.message === "Codex reported warning")).toBe(true);
  });

  test("repeated MCP failures do not evict unrelated runtime warnings", async () => {
    const notifications: Array<[string, unknown]> = [
      ["configWarning", { summary: "Keep this warning" }],
      ...Array.from(
        { length: 130 },
        (_, index) =>
          [
            "mcpServer/startupStatus/updated",
            { name: "docs", status: "failed", error: `failure ${index}` },
          ] as [string, unknown],
      ),
    ];
    const captured = await noticesFor(notifications);
    expect(captured.map((notice) => notice.method)).toEqual([
      "configWarning",
      "mcpServer/startupStatus/updated",
    ]);
    expect(captured[1]?.detail).toContain("failure 129");
  });

  test("credentials in a startup error are redacted at capture, not on the way out", async () => {
    const captured = await noticesFor([
      [
        "mcpServer/startupStatus/updated",
        {
          error:
            "deploy failed: GET https://svc:hunter2@api.test/v1?api_key=abcdef123456 " +
            "(Authorization: Bearer ghp_0123456789abcdefghij)",
        },
      ],
    ]);

    const message = captured[0]!.message;
    expect(message).not.toContain("hunter2");
    expect(message).not.toContain("abcdef123456");
    expect(message).not.toContain("ghp_0123456789abcdefghij");
    expect(message).toBe("Codex reported mcpServer startupStatus updated");
    expect(captured[0]?.detail).toContain("[redacted]");
  });

  /**
   * The generation check guards notice capture too, not just event reduction. A
   * warning from a replaced child describes a process that no longer exists, so
   * showing it in the live runtime panel would report a condition the running
   * app-server may not have at all.
   */
  test("a notice from a replaced generation is dropped", async () => {
    const h = harness();
    await h.engine.start();
    const dead = h.child();
    dead.notify("configWarning", { summary: "still actionable after restart" });
    dead.notify("deprecationNotice", { summary: "migration still required after restart" });
    dead.notify("warning", { threadId: "thread-1", message: "old thread warning" });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();
    dead.exit(1);
    await h.engine.getSupervisor().ensureReady();

    dead.notify("warning", { message: "from the dead child" });
    h.child().notify("configWarning", { message: "from the live child" });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();

    const health = (await h.engine.getRuntimeHealth()) as {
      notices: Array<{ method: string }>;
    };
    expect(health.notices.map((notice) => notice.method)).toEqual([
      "configWarning",
      "deprecationNotice",
      "configWarning",
    ]);
    expect(health.notices.map((notice) => notice.detail)).toContain(
      "still actionable after restart",
    );
    expect(health.notices.map((notice) => notice.detail)).toContain(
      "migration still required after restart",
    );
  });

  test("absolute paths, identity, and private filenames never leave runtime health", async () => {
    const captured = await noticesFor([
      [
        "warning",
        {
          message:
            "Failed reading /Users/alice/private-client-name/config.json, " +
            "file:///Users/alice/app/index.js, c:\\Users\\alice\\AppData\\codex.toml, " +
            "\\\\fileserver\\share\\alice\\private.json, and ~/Library/private.json " +
            "for alice@example.test",
        },
      ],
    ]);
    const serialized = JSON.stringify(captured);
    expect(serialized).not.toContain("/Users/alice");
    expect(serialized).not.toContain("file://");
    expect(serialized).not.toContain("c:\\Users\\alice");
    expect(serialized).not.toContain("fileserver");
    expect(serialized).not.toContain("~/Library");
    expect(serialized).not.toContain("alice@example.test");
    expect(serialized).not.toContain("private-client-name");
  });

  test("slash commands and bare slashes survive path redaction", async () => {
    const captured = await noticesFor([
      [
        "deprecationNotice",
        {
          summary: "The /compact command is deprecated",
          details: "Use /new instead; codex 0.145.0 / app-server 2 mismatch",
        },
      ],
    ]);

    expect(captured[0]?.detail).toBe(
      "The /compact command is deprecated\nUse /new instead; codex 0.145.0 / app-server 2 mismatch",
    );
  });
});

describe("account sign-in", () => {
  /** What app-server reports when `codex_apps` is refused the account token. */
  const EXPIRED_ACCOUNT_TOKEN =
    "MCP startup failed: handshaking with MCP server failed: unexpected server response: " +
    'HTTP 401: {"error":{"message":"Provided authentication token is expired.","code":"token_expired"}}';
  const SIGNED_OUT = { account: null, requiresOpenaiAuth: true };
  const SIGNED_IN = { account: { type: "chatgpt", email: null, planType: "plus" } };

  async function flush(h: Harness): Promise<void> {
    for (let index = 0; index < 5; index += 1) {
      await settle();
      await h.engine.getSupervisor().notificationQueue.drainAll();
    }
  }

  function requestCount(h: Harness, method: string): number {
    return h.child().requests.filter((request) => request.method === method).length;
  }

  function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => (resolve = done));
    return { promise, resolve };
  }

  test("an expired account token on codex_apps asks for sign-in, and signing in clears it", async () => {
    let account: unknown = SIGNED_OUT;
    const h = harness({
      "account/read": () => account,
      "config/mcpServer/reload": () => ({}),
      "mcpServerStatus/list": () => ({
        data: [{ name: "codex_apps", runtimeStatus: "failed", tools: {} }],
      }),
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "codex_apps",
      status: "failed",
      error: EXPIRED_ACCOUNT_TOKEN,
    });
    await flush(h);

    expect(h.engine.isAccountSignInRequired()).toBe(true);
    expect(requestCount(h, "config/mcpServer/reload")).toBe(0);
    expect((await h.engine.getRuntimeHealth()).notices).toEqual([
      expect.objectContaining({
        subject: "codex_apps",
        message: CODEX_SIGN_IN_EXPIRED_NOTICE,
        severity: "error",
      }),
    ]);

    account = SIGNED_IN;
    h.child().notify("account/login/completed", { loginId: "l1", success: true, error: null });
    await flush(h);

    expect(h.engine.isAccountSignInRequired()).toBe(false);
    // The connector reconnects with the new token, retiring the stale failure.
    expect(requestCount(h, "config/mcpServer/reload")).toBe(1);
    expect((await h.engine.getRuntimeHealth()).notices).toEqual([]);
  });

  test("a refreshable token retries the connector once instead of asking for sign-in", async () => {
    const h = harness({
      "account/read": () => SIGNED_IN,
      "config/mcpServer/reload": () => ({}),
    });
    await h.engine.start();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      h.child().notify("mcpServer/startupStatus/updated", {
        name: "codex_apps",
        status: "failed",
        error: EXPIRED_ACCOUNT_TOKEN,
      });
      await flush(h);
    }

    expect(h.engine.isAccountSignInRequired()).toBe(false);
    expect(requestCount(h, "config/mcpServer/reload")).toBe(1);
  });

  test("a refreshable account is not called signed out while its connector reloads", async () => {
    const reload = deferred<unknown>();
    const h = harness({
      "account/read": () => SIGNED_IN,
      "config/mcpServer/reload": () => reload.promise,
      "mcpServerStatus/list": () => ({
        data: [{ name: "codex_apps", runtimeStatus: "failed", tools: {} }],
      }),
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "codex_apps",
      status: "failed",
      error: EXPIRED_ACCOUNT_TOKEN,
    });
    await flush(h);
    expect(requestCount(h, "config/mcpServer/reload")).toBe(1);
    expect(h.engine.isAccountSignInRequired()).toBe(false);
    expect((await h.engine.getRuntimeHealth()).notices).toEqual([
      expect.objectContaining({ subject: "codex_apps", message: "codex_apps MCP failed to start" }),
    ]);
    reload.resolve({});
    await flush(h);
  });

  test("a routine account read that supersedes the failure check still reloads the connector", async () => {
    const first = deferred<unknown>();
    let reads = 0;
    const h = harness({
      "account/read": () => (++reads === 1 ? first.promise : SIGNED_IN),
      "config/mcpServer/reload": () => ({}),
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "codex_apps",
      status: "failed",
      error: EXPIRED_ACCOUNT_TOKEN,
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();
    expect(requestCount(h, "account/read")).toBe(1);

    await h.engine.readAccount();
    first.resolve(SIGNED_IN);
    await flush(h);
    expect(requestCount(h, "config/mcpServer/reload")).toBe(1);
    expect(h.engine.isAccountSignInRequired()).toBe(false);
  });

  test("a failed routine account read does not cancel a pending connector recovery", async () => {
    const first = deferred<unknown>();
    let reads = 0;
    const h = harness({
      "account/read": () => {
        if (++reads === 1) return first.promise;
        throw new Error("routine read unavailable");
      },
      "config/mcpServer/reload": () => ({}),
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "codex_apps",
      status: "failed",
      error: EXPIRED_ACCOUNT_TOKEN,
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();
    await expect(h.engine.readAccount()).rejects.toThrow("routine read unavailable");
    first.resolve(SIGNED_IN);
    await flush(h);
    expect(requestCount(h, "config/mcpServer/reload")).toBe(1);
  });

  test("a failed sign-in check logs app-server's reason with credentials redacted", async () => {
    const h = harness({
      "account/read": () => {
        throw new Error(
          `refresh rejected: Bearer ${AUTH_SECRET_CANARIES.accessToken} ${AUTH_SECRET_CANARIES.openAiApiKey}`,
        );
      },
    });
    const { output } = await captureOutput(async () => {
      await h.engine.start();
      h.child().notify("account/login/completed", { loginId: "l1", success: true, error: null });
      await flush(h);
    });
    expect(output).toContain("account.sign-in-check-failed");
    expectNothingSecretLogged(output, "Codex sign-in check");
  });

  test("a failed connector recovery logs its reason with credentials redacted", async () => {
    let account: unknown = SIGNED_OUT;
    const h = harness({
      "account/read": () => account,
      "config/mcpServer/reload": () => {
        throw new Error(
          `reload rejected: Bearer ${AUTH_SECRET_CANARIES.accessToken} ${AUTH_SECRET_CANARIES.openAiApiKey}`,
        );
      },
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "codex_apps",
      status: "failed",
      error: EXPIRED_ACCOUNT_TOKEN,
    });
    await flush(h);
    expect(h.engine.isAccountSignInRequired()).toBe(true);
    account = SIGNED_IN;
    const { result, output } = await captureOutput(async () => {
      const response = await h.engine.readAccount();
      await flush(h);
      return response;
    });
    expect(result).toEqual(SIGNED_IN);
    expect(requestCount(h, "config/mcpServer/reload")).toBe(1);
    expect(output).toContain("account.connector-recovery-failed");
    expect(output).toContain("reload rejected:");
    expectNothingSecretLogged(output, "Codex connector recovery");
  });

  test("an older routine read cannot overwrite a newer account change", async () => {
    const first = deferred<unknown>();
    let reads = 0;
    const h = harness({ "account/read": () => (++reads === 1 ? first.promise : SIGNED_IN) });
    await h.engine.start();
    const routine = h.engine.readAccount();
    await settle();
    h.child().notify("account/updated", {});
    await flush(h);
    expect(h.engine.isAccountSignInRequired()).toBe(false);
    first.resolve(SIGNED_OUT);
    await routine;
    expect(h.engine.isAccountSignInRequired()).toBe(false);
  });

  test("a rejected connector reload leaves the next failure eligible to retry", async () => {
    let reloads = 0;
    const h = harness({
      "account/read": () => SIGNED_IN,
      "config/mcpServer/reload": () => {
        if (++reloads === 1) throw new Error("reload unavailable");
        return {};
      },
    });
    await h.engine.start();
    const fail = () =>
      h.child().notify("mcpServer/startupStatus/updated", {
        name: "codex_apps",
        status: "failed",
        error: EXPIRED_ACCOUNT_TOKEN,
      });
    fail();
    await flush(h);
    expect(requestCount(h, "config/mcpServer/reload")).toBe(1);
    expect((await h.engine.getRuntimeHealth()).notices).toEqual([
      expect.objectContaining({ message: "codex_apps MCP failed to start" }),
    ]);
    fail();
    await flush(h);
    expect(requestCount(h, "config/mcpServer/reload")).toBe(2);
  });

  test("a routine account read succeeds even when its connector reload fails", async () => {
    const first = deferred<unknown>();
    let reads = 0;
    const h = harness({
      "account/read": () => (++reads === 1 ? first.promise : SIGNED_IN),
      "config/mcpServer/reload": () => {
        throw new Error("reload unavailable");
      },
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "codex_apps",
      status: "failed",
      error: EXPIRED_ACCOUNT_TOKEN,
    });
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();
    await expect(h.engine.readAccount()).resolves.toEqual(SIGNED_IN);
    first.resolve(SIGNED_IN);
    await flush(h);
    expect(requestCount(h, "config/mcpServer/reload")).toBe(1);
  });

  test("account/updated retries a failed connector after sign-in", async () => {
    let account: unknown = SIGNED_OUT;
    const h = harness({
      "account/read": () => account,
      "config/mcpServer/reload": () => ({}),
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "codex_apps",
      status: "failed",
      error: EXPIRED_ACCOUNT_TOKEN,
    });
    await flush(h);
    expect(h.engine.isAccountSignInRequired()).toBe(true);
    account = SIGNED_IN;
    h.child().notify("account/updated", {});
    await flush(h);
    expect(h.engine.isAccountSignInRequired()).toBe(false);
    expect(requestCount(h, "config/mcpServer/reload")).toBe(1);
  });

  test("a replacement generation rechecks a confirmed sign-out", async () => {
    let account: unknown = SIGNED_OUT;
    const h = harness({ "account/read": () => account });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "codex_apps",
      status: "failed",
      error: EXPIRED_ACCOUNT_TOKEN,
    });
    await flush(h);
    expect(h.engine.isAccountSignInRequired()).toBe(true);

    account = SIGNED_IN;
    const dead = h.child();
    dead.exit(1);
    await h.engine.getSupervisor().ensureReady();
    await flush(h);
    expect(h.engine.isAccountSignInRequired()).toBe(false);
    expect(requestCount(h, "account/read")).toBe(1);
  });

  test("a new generation can retry while the previous generation's reload was pending", async () => {
    const oldReload = deferred<unknown>();
    let reloads = 0;
    const h = harness({
      "account/read": () => SIGNED_IN,
      "config/mcpServer/reload": () => (++reloads === 1 ? oldReload.promise : {}),
    });
    await h.engine.start();
    const fail = () =>
      h.child().notify("mcpServer/startupStatus/updated", {
        name: "codex_apps",
        status: "failed",
        error: EXPIRED_ACCOUNT_TOKEN,
      });
    fail();
    await flush(h);
    expect(requestCount(h, "config/mcpServer/reload")).toBe(1);
    h.child().exit(1);
    await h.engine.getSupervisor().ensureReady();
    fail();
    await flush(h);
    expect(requestCount(h, "config/mcpServer/reload")).toBe(1);
    oldReload.resolve({});
  });

  test("a result from a dead generation cannot restore stale sign-out state", async () => {
    const first = deferred<unknown>();
    let reads = 0;
    const h = harness({ "account/read": () => (++reads === 1 ? first.promise : SIGNED_IN) });
    await h.engine.start();
    h.child().notify("account/updated", {});
    await settle();
    await h.engine.getSupervisor().notificationQueue.drainAll();
    const dead = h.child();
    dead.exit(1);
    await h.engine.getSupervisor().ensureReady();
    await h.engine.readAccount();
    first.resolve(SIGNED_OUT);
    await flush(h);
    expect(h.engine.isAccountSignInRequired()).toBe(false);
  });

  test("an unauthorized turn asks app-server whether the account is signed out", async () => {
    const h = harness({ "account/read": () => SIGNED_OUT });
    await h.engine.start();
    h.child().notify("error", {
      threadId: "t1",
      turnId: "turn-1",
      error: {
        message: "Your access token could not be refreshed.",
        codexErrorInfo: "unauthorized",
      },
      willRetry: false,
    });
    await flush(h);

    expect(h.engine.isAccountSignInRequired()).toBe(true);
  });

  describe("an account read refused with 401", () => {
    // Codex 0.162 with an access-only login past its expiry (checked live).
    const refused = () => {
      throw new Error("workspace routing discovery unauthorized (401)");
    };

    test("reports the sign-out it stands for", async () => {
      const h = harness({ "account/read": refused });
      await h.engine.start();
      expect(await h.engine.readAccount()).toMatchObject({
        account: null,
        requiresOpenaiAuth: true,
      });
      expect(h.engine.isAccountSignInRequired()).toBe(true);
    });

    test("confirms the sign-out an unauthorized turn asks about", async () => {
      const h = harness({ "account/read": refused });
      await h.engine.start();
      h.child().notify("error", {
        threadId: "t1",
        turnId: "turn-1",
        error: { message: "Unauthorized", codexErrorInfo: "unauthorized" },
        willRetry: false,
      });
      await flush(h);
      expect(h.engine.isAccountSignInRequired()).toBe(true);
    });

    test("other account read failures stay unconfirmed", async () => {
      const h = harness({
        "account/read": () => {
          throw new Error("account service unavailable (503)");
        },
      });
      await h.engine.start();
      await expect(h.engine.readAccount()).rejects.toThrow("503");
      expect(h.engine.isAccountSignInRequired()).toBe(false);
    });
  });

  describe("a model that is answering outweighs a signed-out account read", () => {
    const startTurn = (h: Harness, turnId = "turn-1", threadId = "t1") =>
      h.child().notify("turn/started", { threadId, turn: { id: turnId } });
    const UNAUTHORIZED = {
      threadId: "t1",
      turnId: "turn-1",
      error: { message: "Unauthorized", codexErrorInfo: "unauthorized" },
      willRetry: false,
    };
    const expireConnector = (h: Harness) =>
      h.child().notify("mcpServer/startupStatus/updated", {
        name: "codex_apps",
        status: "failed",
        error: EXPIRED_ACCOUNT_TOKEN,
      });

    const MODEL_RESPONSES = [
      [
        "item/agentMessage/delta",
        { threadId: "t1", turnId: "turn-2", itemId: "i1", delta: "Working on it" },
      ],
      [
        "item/reasoning/textDelta",
        { threadId: "t1", turnId: "turn-2", itemId: "r1", delta: "Thinking", contentIndex: 0 },
      ],
      ["turn/completed", { threadId: "t1", turn: { id: "turn-2", status: "completed" } }],
    ] as const;

    test.each(MODEL_RESPONSES)("%s clears a confirmed sign-out", async (method, params) => {
      const h = harness({ "account/read": () => SIGNED_OUT });
      await h.engine.start();
      h.child().notify("error", UNAUTHORIZED);
      await flush(h);
      expect(h.engine.isAccountSignInRequired()).toBe(true);

      startTurn(h, "turn-2");
      h.child().notify(method, params);
      await flush(h);
      expect(h.engine.isAccountSignInRequired()).toBe(false);
    });

    test("a stale signed-out read cannot restore the sign-out while turns are served", async () => {
      const h = harness({ "account/read": () => SIGNED_OUT });
      await h.engine.start();
      startTurn(h);
      h.child().notify("item/agentMessage/delta", {
        threadId: "t1",
        turnId: "turn-1",
        itemId: "i1",
        delta: "Working on it",
      });
      expireConnector(h);
      await h.engine.readAccount();
      await flush(h);

      expect(requestCount(h, "account/read")).toBe(2);
      expect(h.engine.isAccountSignInRequired()).toBe(false);
    });

    test.each([
      [
        "terminal poll",
        "item/commandExecution/terminalInteraction",
        { itemId: "shell-1", stdin: "" },
        "model.tool.called",
      ],
      [
        "function call",
        "rawResponseItem/completed",
        { item: { type: "function_call", call_id: "call-1", name: "exec_command" } },
        "model.tool.called",
      ],
      [
        "custom tool call",
        "rawResponseItem/completed",
        { item: { type: "custom_tool_call", call_id: "call-1", name: "custom" } },
        "model.tool.called",
      ],
      [
        "usage snapshot",
        "thread/tokenUsage/updated",
        { tokenUsage: { total: { totalTokens: 100 }, last: { totalTokens: 50 } } },
        "thread.usage.updated",
      ],
    ] as const)(
      "%s does not prove the account is serving",
      async (_label, method, params, kind) => {
        const h = harness({ "account/read": () => SIGNED_OUT });
        await h.engine.start();
        await h.engine.readAccount();
        expect(h.engine.isAccountSignInRequired()).toBe(true);
        startTurn(h);
        h.child().notify(method, { threadId: "t1", turnId: "turn-1", ...params });
        await flush(h);

        expect(h.events).toContainEqual(expect.objectContaining({ kind }));
        expect(h.engine.isAccountSignInRequired()).toBe(true);
        await h.engine.readAccount();
        expect(h.engine.isAccountSignInRequired()).toBe(true);
      },
    );

    for (const change of ["unauthorized", "account/updated", "account/login/completed"] as const) {
      const invalidate = (h: Harness) => {
        if (change === "unauthorized") {
          h.child().notify("error", { ...UNAUTHORIZED, threadId: "t2", turnId: "refused" });
        } else {
          h.child().notify(change, { success: true });
        }
      };

      for (const resolveBeforeOutput of [true, false]) {
        test.each(MODEL_RESPONSES)(
          `${change}: an old %s cannot restore proof (read resolves ${resolveBeforeOutput ? "before" : "after"} output)`,
          async (method, params) => {
            const pending = deferred<unknown>();
            let reads = 0;
            const h = harness({
              "account/read": () => (++reads === 2 ? pending.promise : SIGNED_OUT),
            });
            await h.engine.start();
            await h.engine.readAccount();
            startTurn(h, "turn-2");
            await flush(h);
            invalidate(h);
            await flush(h);
            expect(requestCount(h, "account/read")).toBe(2);
            if (resolveBeforeOutput) {
              pending.resolve(SIGNED_OUT);
              await flush(h);
            }

            h.child().notify(method, params);
            await flush(h);
            expect(h.engine.isAccountSignInRequired()).toBe(true);
            if (!resolveBeforeOutput) {
              pending.resolve(SIGNED_OUT);
              await flush(h);
            }
            expect(h.engine.isAccountSignInRequired()).toBe(true);

            // A genuinely new turn can still repair a stale account snapshot.
            startTurn(h, "fresh");
            h.child().notify("item/agentMessage/delta", {
              threadId: "t1",
              turnId: "fresh",
              itemId: "i2",
              delta: "New answer",
            });
            await flush(h);
            expect(h.engine.isAccountSignInRequired()).toBe(false);
          },
        );
      }

      test(`${change}: a start delayed on another queue keeps its original order`, async () => {
        const h = harness({ "account/read": () => SIGNED_OUT });
        await h.engine.start();
        await h.engine.readAccount();
        const blocked = deferred<void>();
        const queue = h.engine.getSupervisor().notificationQueue;
        queue.run("t1", () => blocked.promise);
        try {
          startTurn(h);
          h.child().notify("item/agentMessage/delta", {
            threadId: "t1",
            turnId: "turn-1",
            itemId: "i1",
            delta: "Old answer",
          });
          invalidate(h);
          await settle();
          await queue.drain(change === "unauthorized" ? "t2" : "connection");
          expect(requestCount(h, "account/read")).toBe(2);
        } finally {
          blocked.resolve();
        }
        await flush(h);
        expect(h.engine.isAccountSignInRequired()).toBe(true);
      });

      test(`${change}: late usage from a completed turn cannot restore proof`, async () => {
        const h = harness({ "account/read": () => SIGNED_OUT });
        await h.engine.start();
        startTurn(h);
        h.child().notify("turn/completed", {
          threadId: "t1",
          turn: { id: "turn-1", status: "completed" },
        });
        await flush(h);
        expect(h.engine.isAccountSignInRequired()).toBe(false);
        invalidate(h);
        await flush(h);
        expect(h.engine.isAccountSignInRequired()).toBe(true);
        h.child().notify("thread/tokenUsage/updated", {
          threadId: "t1",
          turnId: "turn-1",
          tokenUsage: { total: { totalTokens: 100 }, last: { totalTokens: 50 } },
        });
        await flush(h);
        expect(h.events).toContainEqual(expect.objectContaining({ kind: "thread.usage.updated" }));
        expect(h.engine.isAccountSignInRequired()).toBe(true);
        await h.engine.readAccount();
        expect(h.engine.isAccountSignInRequired()).toBe(true);
      });
    }

    for (const source of ["routine", "connector"] as const) {
      test.each([true, false])(
        `${source}: a pending signed-out read resolving before output: %s`,
        async (resolveBeforeOutput) => {
          const pending = deferred<unknown>();
          const h = harness({ "account/read": () => pending.promise });
          await h.engine.start();
          const read = source === "routine" ? h.engine.readAccount() : undefined;
          if (source === "connector") expireConnector(h);
          await flush(h);
          expect(requestCount(h, "account/read")).toBe(1);
          if (resolveBeforeOutput) {
            pending.resolve(SIGNED_OUT);
            await read;
            await flush(h);
            expect(h.engine.isAccountSignInRequired()).toBe(true);
          }
          startTurn(h);
          h.child().notify("item/agentMessage/delta", {
            threadId: "t1",
            turnId: "turn-1",
            itemId: "i1",
            delta: "Answer",
          });
          await flush(h);
          expect(h.engine.isAccountSignInRequired()).toBe(false);
          if (!resolveBeforeOutput) pending.resolve(SIGNED_OUT);
          if (read) expect(await read).toEqual(SIGNED_OUT);
          await flush(h);
          expect(h.engine.isAccountSignInRequired()).toBe(false);
        },
      );
    }

    test("a turn refused after answering asks for sign-in again", async () => {
      const h = harness({ "account/read": () => SIGNED_OUT });
      await h.engine.start();
      startTurn(h);
      h.child().notify("item/agentMessage/delta", {
        threadId: "t1",
        turnId: "turn-1",
        itemId: "i1",
        delta: "Working on it",
      });
      await flush(h);
      h.child().notify("error", { ...UNAUTHORIZED, turnId: "turn-2" });
      await flush(h);

      expect(h.engine.isAccountSignInRequired()).toBe(true);
    });

    test("a sign-out reported through account/updated is not hidden by earlier answers", async () => {
      const h = harness({ "account/read": () => SIGNED_OUT });
      await h.engine.start();
      startTurn(h);
      h.child().notify("turn/completed", {
        threadId: "t1",
        turn: { id: "turn-1", status: "completed" },
      });
      await flush(h);
      h.child().notify("account/updated", {});
      await flush(h);

      expect(h.engine.isAccountSignInRequired()).toBe(true);
    });

    test("a failed or interrupted turn is no proof the account works", async () => {
      const h = harness({ "account/read": () => SIGNED_OUT });
      await h.engine.start();
      h.child().notify("error", UNAUTHORIZED);
      await flush(h);
      startTurn(h, "turn-2");
      h.child().notify("turn/completed", {
        threadId: "t1",
        turn: { id: "turn-2", status: "interrupted" },
      });
      startTurn(h, "turn-3");
      h.child().notify("turn/completed", {
        threadId: "t1",
        turn: { id: "turn-3", status: "failed", error: { message: "boom" } },
      });
      await flush(h);

      expect(h.engine.isAccountSignInRequired()).toBe(true);
    });

    test("proof of a working account does not survive a replacement child", async () => {
      const h = harness({ "account/read": () => SIGNED_OUT });
      await h.engine.start();
      startTurn(h);
      h.child().notify("item/agentMessage/delta", {
        threadId: "t1",
        turnId: "turn-1",
        itemId: "i1",
        delta: "Working on it",
      });
      await flush(h);
      h.child().exit(1);
      await h.engine.getSupervisor().ensureReady();
      expireConnector(h);
      await flush(h);

      expect(h.engine.isAccountSignInRequired()).toBe(true);
    });
  });

  test("only a refused turn forces a token refresh", async () => {
    const h = harness({
      "account/read": () => SIGNED_IN,
      "config/mcpServer/reload": () => ({}),
    });
    await h.engine.start();
    const forced = () =>
      h
        .child()
        .requests.filter((request) => request.method === "account/read")
        .map((request) => request.params.refreshToken);

    // A rejected forced refresh makes app-server report no account for the
    // rest of its life, so routine reads and connector failures never force one.
    await h.engine.readAccount();
    h.child().notify("account/updated", {});
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "codex_apps",
      status: "failed",
      error: EXPIRED_ACCOUNT_TOKEN,
    });
    await flush(h);
    expect(forced()).toEqual([false, false, false]);

    h.child().notify("error", {
      threadId: "t1",
      turnId: "turn-1",
      error: { message: "Unauthorized", codexErrorInfo: "unauthorized" },
      willRetry: false,
    });
    await flush(h);
    expect(forced()).toEqual([false, false, false, true]);
  });

  test("a third-party server's 401 stays an MCP failure", async () => {
    const h = harness({ "account/read": () => SIGNED_OUT });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "github",
      status: "failed",
      error: EXPIRED_ACCOUNT_TOKEN,
    });
    await flush(h);

    expect(requestCount(h, "account/read")).toBe(0);
    expect(h.engine.isAccountSignInRequired()).toBe(false);
    expect((await h.engine.getRuntimeHealth()).notices).toEqual([
      expect.objectContaining({ message: "github MCP failed to start" }),
    ]);
  });

  test("an unconfirmed check leaves prompt admission alone", async () => {
    const h = harness({
      "account/read": () => {
        throw new Error("account unavailable");
      },
    });
    await h.engine.start();
    h.child().notify("mcpServer/startupStatus/updated", {
      name: "codex_apps",
      status: "failed",
      error: EXPIRED_ACCOUNT_TOKEN,
    });
    await flush(h);

    expect(requestCount(h, "account/read")).toBe(1);
    expect(h.engine.isAccountSignInRequired()).toBe(false);
  });

  describe("a sign-out that contradicts the stored login", () => {
    const UNAUTHORIZED_TURN = {
      threadId: "t1",
      turnId: "turn-1",
      error: {
        message: "Your access token could not be refreshed.",
        codexErrorInfo: "unauthorized",
      },
      willRetry: false,
    };
    const gate = { hasActiveTurns: () => false, waitForIdle: async () => undefined };
    const homes: string[] = [];

    async function homeWith(auth: unknown | undefined): Promise<string> {
      const home = await mkdtemp(join(tmpdir(), "codex-home-"));
      homes.push(home);
      if (auth !== undefined) await writeFile(join(home, "auth.json"), JSON.stringify(auth));
      return home;
    }

    const reloadRequests = (h: Harness) =>
      h.events.filter((event) => event.kind === "account.reload.requested").length;

    /** The stored login is read from disk, which outlasts a few event-loop turns. */
    async function untilReloadRequests(h: Harness, count: number): Promise<void> {
      for (let attempt = 0; attempt < 200 && reloadRequests(h) < count; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }

    afterEach(async () => {
      await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
    });

    test("asks for a reload, and the replacement child clears the sign-out", async () => {
      let account: unknown = SIGNED_OUT;
      const home = await homeWith({
        auth_mode: "chatgpt",
        tokens: { refresh_token: "rotated-by-another-process" },
      });
      const h = harness({ "account/read": () => account }, { codexHome: home });
      await h.engine.start();
      h.child().notify("error", UNAUTHORIZED_TURN);
      await untilReloadRequests(h, 1);
      await flush(h);

      expect(h.engine.isAccountSignInRequired()).toBe(true);
      expect(reloadRequests(h)).toBe(1);

      // The stored login is good; only the replacement child sees it.
      account = SIGNED_IN;
      await h.engine.reloadAccountFromStoredLogin(gate);
      await flush(h);

      expect(h.children).toHaveLength(2);
      expect(h.engine.isAccountSignInRequired()).toBe(false);
    });

    test("does not restart when no login is stored", async () => {
      const h = harness(
        { "account/read": () => SIGNED_OUT },
        { codexHome: await homeWith(undefined) },
      );
      await h.engine.start();
      h.child().notify("error", UNAUTHORIZED_TURN);
      await flush(h);

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(h.engine.isAccountSignInRequired()).toBe(true);
      expect(reloadRequests(h)).toBe(0);
    });

    test("does not restart for a stored login that holds no credential", async () => {
      const home = await homeWith({ auth_mode: "chatgpt", tokens: {} });
      const h = harness({ "account/read": () => SIGNED_OUT }, { codexHome: home });
      await h.engine.start();
      h.child().notify("error", UNAUTHORIZED_TURN);
      await flush(h);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(reloadRequests(h)).toBe(0);
    });

    test("a login that is still refused after the reload is not reloaded again", async () => {
      const home = await homeWith({ auth_mode: "chatgpt", tokens: { refresh_token: "dead" } });
      const h = harness({ "account/read": () => SIGNED_OUT }, { codexHome: home });
      await h.engine.start();
      h.child().notify("error", UNAUTHORIZED_TURN);
      await untilReloadRequests(h, 1);
      await h.engine.reloadAccountFromStoredLogin(gate);
      await flush(h);
      h.child().notify("error", UNAUTHORIZED_TURN);
      await flush(h);
      // Give a wrongly issued second request time to land before asserting.
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(h.engine.isAccountSignInRequired()).toBe(true);
      expect(reloadRequests(h)).toBe(1);
    });

    test.each([{ tokens: { refresh_token: "dead" } }, { OPENAI_API_KEY: "test-api-key" }])(
      "identical credential rewrites cannot loop replacement children: %j",
      async (auth) => {
        const home = await homeWith(auth);
        const h = harness({ "account/read": () => SIGNED_OUT }, { codexHome: home });
        await h.engine.start();
        h.child().notify("error", UNAUTHORIZED_TURN);
        await untilReloadRequests(h, 1);
        await h.engine.reloadAccountFromStoredLogin(gate);
        await flush(h);
        await writeFile(join(home, "auth.json"), JSON.stringify(auth));
        await h.engine.readAccount();
        await flush(h);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(reloadRequests(h)).toBe(1);
        expect(h.children).toHaveLength(2);

        // Metadata and formatting changes are also the same credential identity.
        await writeFile(
          join(home, "auth.json"),
          JSON.stringify({ ...auth, last_refresh: "new" }, null, 2),
        );
        await h.engine.readAccount();
        await flush(h);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(reloadRequests(h)).toBe(1);
      },
    );

    test("a failed restart releases the unchanged credential for another request", async () => {
      const home = await homeWith({ tokens: { refresh_token: "retry" } });
      const h = harness({ "account/read": () => SIGNED_OUT }, { codexHome: home });
      await h.engine.start();
      await h.engine.readAccount();
      await untilReloadRequests(h, 1);
      const restart = spyOn(h.engine.getSupervisor(), "restartWhenIdle").mockRejectedValueOnce(
        new Error("spawn failed"),
      );
      try {
        await expect(h.engine.reloadAccountFromStoredLogin(gate)).rejects.toThrow("spawn failed");
      } finally {
        restart.mockRestore();
      }
      await h.engine.readAccount();
      await untilReloadRequests(h, 2);
      expect(reloadRequests(h)).toBe(2);
      await h.engine.reloadAccountFromStoredLogin(gate);
      expect(h.children).toHaveLength(2);
    });

    test("a login replaced on disk since the last reload is tried again", async () => {
      const home = await homeWith({ auth_mode: "chatgpt", tokens: { refresh_token: "first" } });
      const h = harness({ "account/read": () => SIGNED_OUT }, { codexHome: home });
      await h.engine.start();
      h.child().notify("error", UNAUTHORIZED_TURN);
      await untilReloadRequests(h, 1);
      await h.engine.reloadAccountFromStoredLogin(gate);
      await flush(h);
      await writeFile(
        join(home, "auth.json"),
        JSON.stringify({ auth_mode: "chatgpt", tokens: { refresh_token: "second-and-longer" } }),
      );
      h.child().notify("error", UNAUTHORIZED_TURN);
      await untilReloadRequests(h, 2);

      expect(reloadRequests(h)).toBe(2);
    });
  });
});
