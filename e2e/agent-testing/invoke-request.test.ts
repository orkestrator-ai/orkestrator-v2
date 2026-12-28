import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { invokeRequestBody, invokeResultOf } from "./invoke-request";

const request = (body: Buffer | null) => ({ postDataBuffer: () => body });

describe("reading a gateway command's request body", () => {
  const command = { command: "graph_template_import", args: { text: "é".repeat(20_000) } };
  const json = Buffer.from(JSON.stringify(command));

  test("reads a plain and a compressed body alike", () => {
    expect(invokeRequestBody(request(json))).toEqual(command);
    expect(invokeRequestBody(request(gzipSync(json)))).toEqual(command);
  });

  test("answers null without a body and refuses one that is not JSON", () => {
    expect(invokeRequestBody(request(null))).toBeNull();
    expect(() => invokeRequestBody(request(Buffer.from("not json")))).toThrow();
  });

  test("finds a command's answer whether it was sent alone or in a batch", async () => {
    const response = (sent: unknown, answer: unknown, ok = true) => ({
      url: () => "http://127.0.0.1:1/__orkestrator/invoke",
      ok: () => ok,
      json: async () => answer,
      request: () => request(Buffer.from(JSON.stringify(sent))),
    });
    const alone = { command: "get_config", args: {} };
    const batch = { batch: [{ command: "get_projects" }, alone] };
    expect(await invokeResultOf<string>(response(alone, { result: "config" }), "get_config")).toBe(
      "config",
    );
    expect(
      await invokeResultOf<string>(
        response(batch, { results: [{ result: "projects" }, { result: "config" }] }),
        "get_config",
      ),
    ).toBe("config");
    // Handed back to be sent alone, not carried at all, or refused.
    for (const other of [
      response(batch, { results: [{ result: "projects" }, { single: true }] }),
      response({ command: "get_projects" }, { result: "projects" }),
      response(alone, { error: "refused" }, false),
    ])
      expect(await invokeResultOf(other, "get_config")).toBeUndefined();
  });

  test("no spec or helper reads a command with postDataJSON, which a compressed body breaks", () => {
    // This helper names the call in its comments, and this test looks for it.
    const sources = readdirSync(import.meta.dirname).filter(
      (name) => name.endsWith(".ts") && !/^invoke-request(\.test)?\.ts$/.test(name),
    );
    expect(sources).toContain("agent-tab-requests-support.ts");
    expect(
      sources.filter((name) =>
        readFileSync(path.join(import.meta.dirname, name), "utf8").includes("postDataJSON("),
      ),
    ).toEqual([]);
  });
});
