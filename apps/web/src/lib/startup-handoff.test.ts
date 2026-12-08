import { afterEach, describe, expect, test } from "bun:test";
import {
  clearStartupHandoff,
  primeStartupHandoff,
  startupConnectionList,
  startupMacOsPermissions,
} from "./startup-handoff";

const list = { activeConnectionId: "local", localAvailable: true, connections: [] };
const documents = {
  id: "documents" as const,
  label: "Documents folder",
  settingsPane: "files-and-folders" as const,
  required: true,
};

function source(api: Record<string, unknown> | undefined) {
  return { orkestrator: api } as unknown as Pick<Window, "orkestrator">;
}

describe("startup hand-off", () => {
  afterEach(() => clearStartupHandoff());

  test("keeps the connection list and a fully granted macOS result for the first mount", async () => {
    await primeStartupHandoff(
      source({
        connections: { list: async () => list },
        permissions: { getMacOsHandoff: async () => ({ supported: true, missing: [] }) },
      }),
    );
    expect(startupConnectionList()).toEqual(list);
    expect(startupMacOsPermissions()).toEqual({ supported: true, missing: [] });
    clearStartupHandoff();
    expect(startupConnectionList()).toBeNull();
    expect(startupMacOsPermissions()).toBeNull();
  });

  test("discards IPC replies that arrive after the first mount clears its seed", async () => {
    const connections = Promise.withResolvers<typeof list>();
    const grant = { supported: true, missing: [] };
    const permissions = Promise.withResolvers<typeof grant>();
    const prime = primeStartupHandoff(
      source({
        connections: { list: () => connections.promise },
        permissions: { getMacOsHandoff: () => permissions.promise },
      }),
    );
    // The renderer has committed after its budget elapsed.
    clearStartupHandoff();
    connections.resolve(list);
    permissions.resolve(grant);
    await prime;
    expect(startupConnectionList()).toBeNull();
    expect(startupMacOsPermissions()).toBeNull();
  });

  test("a missing permission or a probe error is never taken: the renderer walks", async () => {
    await primeStartupHandoff(
      source({
        permissions: {
          getMacOsHandoff: async () => ({ supported: true, missing: [documents] }),
        },
      }),
    );
    expect(startupMacOsPermissions()).toBeNull();
    await primeStartupHandoff(
      source({
        permissions: {
          getMacOsHandoff: async () => ({ supported: true, missing: [], error: "denied" }),
        },
      }),
    );
    expect(startupMacOsPermissions()).toBeNull();
  });

  test("an older main, a failed read or no desktop API leaves nothing and never rejects", async () => {
    await primeStartupHandoff(source(undefined));
    await primeStartupHandoff(source({ permissions: { getMacOsStatus: async () => null } }));
    await primeStartupHandoff(
      source({
        connections: { list: async () => Promise.reject(new Error("ipc")) },
        permissions: { getMacOsHandoff: async () => Promise.reject(new Error("no route")) },
      }),
    );
    expect(startupConnectionList()).toBeNull();
    expect(startupMacOsPermissions()).toBeNull();
  });
});
