import { describe, expect, mock, test } from "bun:test";
import { ServerResponse, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import {
  BACKEND_CAPABILITIES,
  BACKEND_HELLO_PATH,
  MAX_CODED_INVOKE_BODY_RATIO,
  parseBackendHello,
} from "@orkestrator/protocol/backend-profile";

import { GatewayHandlers } from "../src/gateway-handlers";
import { INVOKE_COMMAND_BODY_LIMITS, MAX_INVOKE_BODY_BYTES } from "../src/gateway";
import { readGatewayMetrics, requestUrl, startGateway } from "./gateway-test-harness.js";

// Network-bytes ticket 2017: `/__orkestrator/invoke` accepts a gzip request
// body from a client that read `coded-invoke-bodies` in the hello.

function invokeHeaders(token: string, encoding?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    ...(encoding ? { "content-encoding": encoding } : {}),
  };
}

describe("coded invoke bodies", () => {
  test("the hello advertises the capability", async () => {
    const { info } = await startGateway({
      backendHello: async () => ({
        installationId: "bk_test-installation",
        generation: "generation-1",
        appVersion: "9.9.9-test",
        profile: {
          revision: 1,
          displayName: "Build box",
          colorToken: "teal",
          updatedAt: "2026-12-12T00:00:00.000Z",
        },
      }),
    });
    const response = await requestUrl(new URL(BACKEND_HELLO_PATH, info.url).toString(), {
      headers: { authorization: `Bearer ${info.token}` },
    });
    const hello = parseBackendHello(response.json());
    expect(hello.capabilities[BACKEND_CAPABILITIES.codedInvokeBodies]).toBe(1);
  });

  test("a gzip body decodes to the same command and records its wire bytes", async () => {
    const invoke = mock(async (_command: string, args: Record<string, unknown>) => args);
    const { info } = await startGateway({ backend: { invoke } });
    // Distinct lines, not one repeated byte: a run of identical bytes
    // compresses past MAX_CODED_INVOKE_BODY_RATIO (Bun 1.5's zlib packs 64 KiB
    // of "x" into 182 bytes), which this gateway correctly refuses with 413.
    const source = Array.from(
      { length: 2_600 },
      (_, i) => `export const value${i} = ${(i * 7919) % 10007};\n`,
    ).join("");
    const args = { contentBase64: Buffer.from(source).toString("base64") };
    const json = JSON.stringify({ command: "get_projects", args });
    const coded = gzipSync(json);
    expect(coded.byteLength * MAX_CODED_INVOKE_BODY_RATIO).toBeGreaterThanOrEqual(
      Buffer.byteLength(json),
    );
    expect(coded.byteLength).toBeLessThan(Buffer.byteLength(json));
    const response = await requestUrl(`${info.url}__orkestrator/invoke`, {
      method: "POST",
      headers: invokeHeaders(info.token, "gzip"),
      body: coded,
    });
    expect(response.status).toBe(200);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]?.[0]).toBe("get_projects");
    expect(invoke.mock.calls[0]?.[1]).toEqual(args);
    expect((response.json() as { result: unknown }).result).toEqual(args);
    expect((await readGatewayMetrics(info)).compression).toMatchObject({
      codedRequestBodies: 1,
      codedRequestWireBytes: coded.byteLength,
      codedRequestDecodedBytes: Buffer.byteLength(json),
    });
  });

  test("does not dispatch if the response closes while gzip decoding is pending", async () => {
    const invoke = mock(async () => "ok");
    type Dependencies = ConstructorParameters<typeof GatewayHandlers>;
    const handlers = new GatewayHandlers(
      {
        backend: { invoke },
        metrics: { recordCodedRequestBody: mock() },
        traffic: { noteInvoke: mock() },
      } as unknown as Dependencies[0],
      {} as Dependencies[1],
      {} as Dependencies[2],
      {} as Dependencies[3],
    );
    const wire = gzipSync(JSON.stringify({ command: "get_projects", args: {} }));
    const request = Object.assign(Readable.from([wire]), {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
    }) as unknown as IncomingMessage;
    const response = new ServerResponse(request);
    request.once("end", () => {
      // Let the body reader submit gzip work before the codec callback can run.
      void (async () => {
        for (let hop = 0; hop < 8; hop++) await Promise.resolve();
        response.emit("close");
      })();
    });
    const metrics = { setRequestBytes: mock() } as unknown as Parameters<
      typeof handlers.handleInvoke
    >[2];
    await handlers.handleInvoke(request, response, metrics);
    expect(invoke).not.toHaveBeenCalled();
    expect(response.headersSent).toBe(false);
    expect(response.listenerCount("close")).toBe(0);
    response.destroy();
  });

  test("an identity body is unchanged", async () => {
    const invoke = mock(async () => "ok");
    const { info } = await startGateway({ backend: { invoke } });
    const response = await requestUrl(`${info.url}__orkestrator/invoke`, {
      method: "POST",
      headers: invokeHeaders(info.token, "identity"),
      body: JSON.stringify({ command: "get_projects", args: {} }),
    });
    expect(response.status).toBe(200);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect((await readGatewayMetrics(info)).compression).toMatchObject({ codedRequestBodies: 0 });
  });

  test("a per-command limit applies to the decoded bytes, before the command runs", async () => {
    const invoke = mock(async () => "ran");
    const { info } = await startGateway({ backend: { invoke } });
    const limit = INVOKE_COMMAND_BODY_LIMITS.validate_mcp_mutation!;
    const json = JSON.stringify({
      command: "validate_mcp_mutation",
      args: { padding: "a".repeat(limit) },
    });
    const coded = gzipSync(json);
    // Small on the wire, over the command's limit once decoded.
    expect(coded.byteLength).toBeLessThan(limit);
    const response = await requestUrl(`${info.url}__orkestrator/invoke`, {
      method: "POST",
      headers: invokeHeaders(info.token, "gzip"),
      body: coded,
    });
    expect(response.status).toBe(413);
    expect(invoke).not.toHaveBeenCalled();
  });

  test("a body past the gateway cap or the coded ratio is refused with 413", async () => {
    const invoke = mock(async () => "ran");
    const { info } = await startGateway({ backend: { invoke } });
    // Past the shared decoded cap.
    const huge = gzipSync(
      JSON.stringify({ command: "get_projects", args: { pad: "a".repeat(MAX_INVOKE_BODY_BYTES) } }),
    );
    const overCap = await requestUrl(`${info.url}__orkestrator/invoke`, {
      method: "POST",
      headers: invokeHeaders(info.token, "gzip"),
      body: huge,
    });
    expect(overCap.status).toBe(413);
    // Within the cap, but decoding to more than the ratio allows.
    const bomb = gzipSync(
      JSON.stringify({ command: "get_projects", args: { pad: "a".repeat(4 * 1024 * 1024) } }),
      { level: 9 },
    );
    expect(bomb.byteLength * MAX_CODED_INVOKE_BODY_RATIO).toBeLessThan(4 * 1024 * 1024);
    const overRatio = await requestUrl(`${info.url}__orkestrator/invoke`, {
      method: "POST",
      headers: invokeHeaders(info.token, "gzip"),
      body: bomb,
    });
    expect(overRatio.status).toBe(413);
    expect(invoke).not.toHaveBeenCalled();
  });

  test("a truncated, corrupt or empty coded body is a bad request", async () => {
    const invoke = mock(async () => "ran");
    const { info } = await startGateway({ backend: { invoke } });
    const coded = gzipSync(JSON.stringify({ command: "get_projects", args: { a: "b" } }));
    for (const body of [
      coded.subarray(0, coded.byteLength - 6),
      Buffer.from("not gzip at all"),
      Buffer.concat([coded, Buffer.from("trailing")]),
      Buffer.alloc(0),
    ]) {
      const response = await requestUrl(`${info.url}__orkestrator/invoke`, {
        method: "POST",
        headers: invokeHeaders(info.token, "gzip"),
        body: body.byteLength ? body : undefined,
      });
      expect(response.status).toBe(400);
      expect(response.json()).toEqual({ error: "Malformed coded request body" });
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  test("a coding other than gzip is refused with 415", async () => {
    const invoke = mock(async () => "ran");
    const { info } = await startGateway({ backend: { invoke } });
    for (const encoding of ["br", "deflate", "gzip, br"]) {
      const response = await requestUrl(`${info.url}__orkestrator/invoke`, {
        method: "POST",
        headers: invokeHeaders(info.token, encoding),
        body: JSON.stringify({ command: "get_projects", args: {} }),
      });
      expect(response.status).toBe(415);
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  test("authentication runs before a coded body is read", async () => {
    const invoke = mock(async () => "ran");
    const { info } = await startGateway({ backend: { invoke } });
    const response = await requestUrl(`${info.url}__orkestrator/invoke`, {
      method: "POST",
      headers: invokeHeaders("wrong-token-1234567", "gzip"),
      body: Buffer.from("not gzip at all"),
    });
    expect(response.status).toBe(401);
    expect(invoke).not.toHaveBeenCalled();
    expect((await readGatewayMetrics(info)).compression).toMatchObject({ codedRequestBodies: 0 });
  });

  test("cross-origin clients may send the coding", async () => {
    const { info } = await startGateway({ allowedOrigins: ["https://orkestrator.dev"] });
    const response = await requestUrl(`${info.url}__orkestrator/invoke`, {
      method: "OPTIONS",
      headers: {
        origin: "https://orkestrator.dev",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type, content-encoding",
      },
    });
    expect(response.status).toBe(204);
    expect(String(response.headers["access-control-allow-headers"])).toContain("Content-Encoding");
  });
});
