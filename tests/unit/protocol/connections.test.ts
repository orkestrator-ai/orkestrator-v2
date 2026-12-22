import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  connectionDisplayName,
  parseConnectionList,
  parseStoredDesktopConnections,
} from "../../../packages/protocol/src/connections";

describe("connection protocol validation", () => {
  test("parses and clones stored desktop connections", () => {
    const input = {
      activeConnectionId: "remote-1",
      connections: [
        {
          id: "remote-1",
          name: "desk.example",
          address: "https://desk.example",
          encryptedToken: "encrypted",
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    };
    const parsed = parseStoredDesktopConnections(input);
    expect(parsed).toEqual(input);
    expect(parsed).not.toBe(input);
    expect(parsed.connections[0]).not.toBe(input.connections[0]);
  });

  test("a nickname stored by an earlier version is dropped, whatever its shape", () => {
    for (const nickname of ["Desk", "", 7]) {
      const stored = parseStoredDesktopConnections({
        activeConnectionId: "local",
        connections: [
          {
            id: "remote-1",
            name: "desk.example",
            nickname,
            address: "https://desk.example",
            encryptedToken: "",
            lastConnectedAt: "2026-07-14T00:00:00.000Z",
          },
        ],
      });
      expect(stored.connections[0]).not.toHaveProperty("nickname");
    }
  });

  test("a machine shows its own name, then its hostname, and never a device nickname", () => {
    const address = "https://desk.example";
    const profile = { displayName: "Studio", colorToken: "teal", revision: 1, cached: true };
    expect(connectionDisplayName({ name: "desk.example", address, profile })).toBe("Studio");
    expect(connectionDisplayName({ name: "Desk", nickname: "Desk", address, profile })).toBe(
      "Studio",
    );
    // An iOS app may still hold a nickname, which its `name` repeats.
    expect(connectionDisplayName({ name: "Desk", nickname: "Desk", address })).toBe("desk.example");
    expect(connectionDisplayName({ name: "desk.example", address })).toBe("desk.example");
    expect(connectionDisplayName({ name: "Local", address: null })).toBe("Local");
  });

  test.each([{}, { displayName: 7 }, { displayName: null }, { displayName: "  " }])(
    "falls back to the reported name for the malformed saved profile %j",
    (profile) => {
      expect(
        connectionDisplayName({
          name: "desk.example",
          address: "https://desk.example",
          profile: profile as never,
        }),
      ).toBe("desk.example");
    },
  );

  test("treats null nicknames as absent on stored records and summaries", () => {
    const record = {
      id: "remote-1",
      name: "desk.example",
      nickname: null,
      address: "https://desk.example",
      encryptedToken: "",
      lastConnectedAt: "2026-07-14T00:00:00.000Z",
    };
    const stored = parseStoredDesktopConnections({
      activeConnectionId: "local",
      connections: [record],
    });
    expect(stored.connections[0]).not.toHaveProperty("nickname");
    const list = parseConnectionList({
      activeConnectionId: "remote-1",
      connections: [{ ...record, kind: "remote", active: true, requiresToken: false }],
    });
    expect(list.connections[0]).not.toHaveProperty("nickname");
    expect(list.connections[0]?.name).toBe("desk.example");
  });

  test("publishes the connection contract from the protocol package", () => {
    const packageJson = JSON.parse(
      readFileSync(new URL("../../../packages/protocol/package.json", import.meta.url), "utf8"),
    ) as {
      exports?: Record<string, string>;
    };
    expect(packageJson.exports?.["./connections"]).toBe("./src/connections.ts");
  });

  test("rejects malformed stored records and malformed renderer summaries", () => {
    expect(() => parseStoredDesktopConnections(null)).toThrow("desktop connections");
    expect(() => parseStoredDesktopConnections({ activeConnectionId: "local" })).toThrow(
      "connections",
    );
    expect(() =>
      parseStoredDesktopConnections({ activeConnectionId: "local", connections: [{}] }),
    ).toThrow("connections[0].id");
    expect(() =>
      parseConnectionList({
        activeConnectionId: "local",
        connections: [
          {
            id: "local",
            name: "Local",
            address: null,
            kind: "unknown",
            active: true,
            requiresToken: false,
          },
        ],
      }),
    ).toThrow("kind");
    expect(() =>
      parseConnectionList({
        activeConnectionId: "local",
        connections: [],
        credentialStorage: "disk",
      }),
    ).toThrow("credentialStorage");
    expect(() =>
      parseConnectionList({
        activeConnectionId: "local",
        connections: [],
        localAvailable: "yes",
      }),
    ).toThrow("localAvailable");
  });

  test("accepts local and remote connection summaries", () => {
    expect(
      parseConnectionList({
        activeConnectionId: "remote-1",
        credentialStorage: "secure",
        localAvailable: false,
        connections: [
          {
            id: "local",
            name: "Local",
            address: null,
            kind: "local",
            active: false,
            requiresToken: false,
          },
          {
            id: "remote-1",
            name: "Desk",
            address: "https://desk.example",
            kind: "remote",
            active: true,
            requiresToken: false,
          },
        ],
      }),
    ).toMatchObject({
      activeConnectionId: "remote-1",
      credentialStorage: "secure",
      localAvailable: false,
    });
  });
});
