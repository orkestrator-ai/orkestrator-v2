import { describe, expect, test } from "bun:test";

import { isLocalNetworkHost, relayedInvokeCommand } from "./node-relay.js";

const body = (text: string) => Buffer.from(text, "utf8");

describe("relayedInvokeCommand (G-6)", () => {
  test("reads the command from a client-shaped body without parsing it", () => {
    const args = { text: "x".repeat(4096), nested: { list: [1, 2, 3] } };
    expect(relayedInvokeCommand(body(JSON.stringify({ command: "get_projects", args })))).toBe(
      "get_projects",
    );
    expect(relayedInvokeCommand(body('{"command":"get_projects"}'))).toBe("get_projects");
  });

  test("always agrees with the command JSON.parse sees, which is what the leaf runs", () => {
    const bodies = [
      // A second key named command: JSON.parse keeps the last one.
      '{"command":"get_projects","args":{},"command":"create_client_grant"}',
      // The same, spelled with a unicode escape.
      '{"command":"get_projects","args":{},"comm\\u0061nd":"create_client_grant"}',
      // A nested key named command forces the slow path but changes nothing.
      '{"command":"get_projects","args":{"command":"x"}}',
      // Whitespace and other key orders take the slow path.
      '{ "command": "get_projects" }',
      '{"args":{},"command":"get_projects"}',
      '{"command":"get_projects","args":{"text":"\\u00e9"}}',
    ];
    for (const text of bodies) {
      const expected = (JSON.parse(text) as { command: string }).command;
      expect(relayedInvokeCommand(body(text))).toBe(expected);
    }
  });

  test("a body that is not a JSON object with a string command has none", () => {
    for (const text of [
      "",
      "not json",
      '{"command":"get_projects"',
      '{"command":"get_projects",',
      '{"command":42}',
      "[]",
      "null",
      '{"args":{}}',
    ]) {
      expect(relayedInvokeCommand(body(text))).toBeUndefined();
    }
  });

  test("a truncated body never takes the prefix path", () => {
    // Prefix and name are well formed, but the document does not close.
    expect(relayedInvokeCommand(body('{"command":"get_projects","args":{"a":1'))).toBeUndefined();
  });
});

describe("isLocalNetworkHost (G-1 leaf hop)", () => {
  test("LAN, loopback and tailnet hosts are local", () => {
    for (const host of [
      "127.0.0.1",
      "localhost",
      "10.1.2.3",
      "172.16.0.9",
      "172.31.255.1",
      "192.168.1.20",
      "169.254.3.4",
      "100.101.102.103",
      "[::1]",
      "fd7a:115c:a1e0::1",
      "fe80::1",
      "machine.tailnet-name.ts.net",
      "beelink.local",
      "nas.home.arpa",
    ]) {
      expect([host, isLocalNetworkHost(host)]).toEqual([host, true]);
    }
  });

  test("anything else is a WAN hop", () => {
    for (const host of [
      "8.8.8.8",
      "172.32.0.1",
      "100.128.0.1",
      "192.169.0.1",
      "2001:db8::1",
      "example.com",
      "ts.net.example.com",
    ]) {
      expect([host, isLocalNetworkHost(host)]).toEqual([host, false]);
    }
  });
});
