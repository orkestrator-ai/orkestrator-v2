import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { invokeRequestBody } from "./invoke-request";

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

  test("no spec reads a command with postDataJSON, which a compressed body breaks", () => {
    const specs = readdirSync(import.meta.dirname).filter((name) => name.endsWith(".spec.ts"));
    expect(specs.length).toBeGreaterThan(0);
    expect(
      specs.filter((name) =>
        readFileSync(path.join(import.meta.dirname, name), "utf8").includes("postDataJSON("),
      ),
    ).toEqual([]);
  });
});
