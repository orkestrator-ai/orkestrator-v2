import { afterAll, describe, expect, test } from "bun:test";
import { CompressionStream as NodeCompressionStream } from "node:stream/web";
import { CODEX_ROUTE_TEMPLATES } from "@orkestrator/protocol/log-essential";
import { HTTPException } from "hono/http-exception";
import {
  AUTH_SECRET_CANARIES,
  CANARY_LOGIN_URL,
  captureOutput,
  expectNothingSecretLogged,
} from "../../../tests/helpers/auth-secret-canaries.js";
import {
  AppServerCircuitOpenError,
  AppServerProcessExitError,
  AppServerProtocolError,
  AppServerRpcError,
  AppServerTimeoutError,
  AppServerUnavailableError,
  JSON_RPC_INVALID_PARAMS,
  JSON_RPC_INVALID_REQUEST,
  JSON_RPC_METHOD_NOT_FOUND,
  isCodexEngineFailure,
} from "./app-server/errors.js";
import { EngineProcessExitError } from "./engine/types.js";

// How `app.onError` reports a route that threw: the answer every caller sees
// and the log line the essential-log digest counts.

process.env.CODEX_BRIDGE_NO_ENGINE = "1";
process.env.CODEX_BRIDGE_NO_SERVER = "1";
process.env.CODEX_BRIDGE_AUTH_DISABLED_FOR_TESTING = "1";

// The UI-test preload replaces browser globals before the bridge module is
// evaluated. Hono captures this constructor while installing its middleware.
const originalCompressionStream = globalThis.CompressionStream;
globalThis.CompressionStream = NodeCompressionStream as typeof CompressionStream;
const { app, __testing } = await import("./index.js");
afterAll(() => {
  globalThis.CompressionStream = originalCompressionStream;
});
const runtimeMethods = __testing.runtimeForTesting() as unknown as Record<string, unknown>;

async function withRuntimeMethod(
  name: string,
  replacement: unknown,
  run: () => Promise<void>,
): Promise<void> {
  const original = runtimeMethods[name];
  runtimeMethods[name] = replacement;
  try {
    await run();
  } finally {
    runtimeMethods[name] = original;
  }
}

async function failingRequest(
  method: string,
  error: unknown,
  path: string,
): Promise<{ status: number; body: string; output: string }> {
  let result: { status: number; body: string; output: string } | undefined;
  await withRuntimeMethod(
    method,
    async () => {
      throw error;
    },
    async () => {
      const { result: response, output } = await captureOutput(async () => {
        const failed = await app.request(path);
        return { status: failed.status, body: await failed.text() };
      });
      result = { ...response, output };
    },
  );
  return result!;
}

const generation = 3;

describe("engine failures", () => {
  test.each([
    ["a Codex server error", new AppServerRpcError("account/read", { code: -32000, message: "x" })],
    ["an internal error", new AppServerRpcError("account/read", { code: -32603, message: "x" })],
    ["an overload", new AppServerRpcError("account/read", { code: -32001, message: "x" })],
    ["a timeout", new AppServerTimeoutError("account/read", 30_000)],
    ["an exit in flight", new AppServerProcessExitError("exited", { generation, exitCode: 1 })],
    ["an engine that is not ready", new AppServerUnavailableError("starting")],
    ["an open circuit", new AppServerCircuitOpenError(5)],
    ["an engine process exit", new EngineProcessExitError("exited", { generation })],
  ])("%s is the app-server's", (_label, error) => {
    expect(isCodexEngineFailure(error)).toBe(true);
  });

  test.each([
    ["an invalid request", JSON_RPC_INVALID_REQUEST],
    ["an unknown method", JSON_RPC_METHOD_NOT_FOUND],
    ["invalid params", JSON_RPC_INVALID_PARAMS],
  ])("%s is a bridge contract fault", (_label, code) => {
    expect(isCodexEngineFailure(new AppServerRpcError("thread/read", { code, message: "x" }))).toBe(
      false,
    );
  });

  test.each([
    ["a protocol violation", new AppServerProtocolError("bad envelope")],
    ["a plain Error", new Error("boom")],
    ["a TypeError", new TypeError("boom")],
    ["a thrown string", "boom"],
  ])("%s is a bridge fault", (_label, error) => {
    expect(isCodexEngineFailure(error)).toBe(false);
  });
});

describe("route failures", () => {
  test("the essential log allowlist matches the registered routes and middleware", () => {
    expect(new Set(app.routes.map((route) => route.path))).toEqual(CODEX_ROUTE_TEMPLATES);
  });

  test("failure during session restore middleware records its pattern", async () => {
    const { status, body, output } = await failingRequest(
      "whenSessionsRestored",
      new Error("session restore failed"),
      "/session/private-session/messages",
    );
    expect({ status, body }).toEqual({ status: 500, body: "Internal Server Error" });
    expect(output).toContain('http.request-failed method=GET route="/session/*"');
    expect(output).not.toContain("private-session");
  });

  test("a failed account read is a warning, keeps the 500, and logs no secret or error data", async () => {
    const { status, body, output } = await failingRequest(
      "readAuthStatus",
      new AppServerRpcError("account/read", {
        code: -32000,
        message: `refresh failed for Bearer ${AUTH_SECRET_CANARIES.accessToken} (${AUTH_SECRET_CANARIES.openAiApiKey}) at ${CANARY_LOGIN_URL}`,
        data: { refreshToken: AUTH_SECRET_CANARIES.refreshToken, authUrl: CANARY_LOGIN_URL },
      }),
      "/global/auth",
    );
    expect({ status, body }).toEqual({ status: 500, body: "Internal Server Error" });
    expect(output).toContain("[bridge.codex] http.engine-failed method=GET route=/global/auth");
    expect(output).toContain("error.name=AppServerRpcError");
    expect(output).not.toContain("http.request-failed");
    expectNothingSecretLogged(output, "Codex auth failure");
  });

  test("an engine that exits mid-request keeps the 500 a prompt reads as ambiguous", async () => {
    const { status, output } = await failingRequest(
      "getMessages",
      new AppServerProcessExitError("app-server exited", { generation, signal: "SIGKILL" }),
      "/session/0f8fad5b-d9cb-469f-a165-70867728950e/messages",
    );
    expect(status).toBe(500);
    expect(output).toContain("http.engine-failed method=GET route=/session/:id/messages");
    expect(output).not.toContain("http.request-failed");
  });

  test("a request the bridge built wrongly stays an error, with its route template", async () => {
    const { status, output } = await failingRequest(
      "listModels",
      new AppServerRpcError("model/list", { code: JSON_RPC_INVALID_PARAMS, message: "bad" }),
      "/global/models",
    );
    expect(status).toBe(500);
    expect(output).toContain("[bridge.codex] http.request-failed method=GET route=/global/models");
  });

  test("unexpected route errors stay errors and retain redacted stack frames", async () => {
    await withRuntimeMethod(
      "readAuthStatus",
      async function unexpectedAccountRead() {
        throw new Error(
          `account read failed: ${CANARY_LOGIN_URL} Bearer ${AUTH_SECRET_CANARIES.accessToken}`,
          { cause: { refreshToken: AUTH_SECRET_CANARIES.refreshToken } },
        );
      },
      async () => {
        const { result: response, output } = await captureOutput(async () => {
          const failed = await app.request("/global/auth");
          return { status: failed.status, body: await failed.text() };
        });
        expect(response).toEqual({ status: 500, body: "Internal Server Error" });
        expect(output).toContain("http.request-failed method=GET route=/global/auth");
        expect(output).toContain("account read failed:");
        expect(output).toContain("at unexpectedAccountRead");
        expectNothingSecretLogged(output, "Codex unexpected route failure");
      },
    );
  });

  test("HTTPException preserves its response without logging its secret cause", async () => {
    await withRuntimeMethod(
      "readAuthStatus",
      async () => {
        throw new HTTPException(409, {
          res: new Response("Account unavailable", { headers: { "Retry-After": "3" } }),
          cause: new Error(CANARY_LOGIN_URL),
        });
      },
      async () => {
        const { result: response, output } = await captureOutput(() => app.request("/global/auth"));
        expect(response.status).toBe(409);
        expect(response.headers.get("Retry-After")).toBe("3");
        expect(await response.text()).toBe("Account unavailable");
        expect(output).toBe("");
        expectNothingSecretLogged(output, "Codex HTTPException");
      },
    );
  });
});
