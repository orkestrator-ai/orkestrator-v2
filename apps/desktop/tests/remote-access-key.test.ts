import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isBridgeAuthorityKeyPair } from "@orkestrator/protocol/node/bridge-authority";
import type { SecureStorage } from "../electron/connection-manager";
import { RemoteAccessControllerKey } from "../electron/remote-access-key";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true });
});
async function directory() {
  const created = await mkdtemp(path.join(os.tmpdir(), "ork-controller-key-"));
  directories.push(created);
  return created;
}
/** Reversible and visibly not the plain text; never the real credential store. */
function storage(overrides: Partial<SecureStorage> = {}): SecureStorage {
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value) => Buffer.from(`sealed:${btoa(value)}`),
    decryptStringAsync: async (value) => ({
      result: atob(value.toString().replace("sealed:", "")),
      shouldReEncrypt: false,
    }),
    ...overrides,
  };
}
const FILE = "remote-access-controller.key";

test("a restarted app has the key it saved, and the file holds only the sealed form", async () => {
  const dataDir = await directory();
  const app = () => new RemoteAccessControllerKey({ dataDir, secureStorage: storage() });
  const first = app();
  const pair = await first.load();
  expect(isBridgeAuthorityKeyPair(pair)).toBe(true);
  expect(await first.load()).toBe(pair);
  expect(await app().load()).toEqual(pair);
  expect(await readdir(dataDir)).toEqual([FILE]);
  expect(await readFile(path.join(dataDir, FILE), "utf8")).not.toContain(pair.privateKey);
  expect((await stat(path.join(dataDir, FILE))).mode & 0o777).toBe(0o600);
});

test("without a store that protects it the key stays in memory", async () => {
  for (const [secureStorage, platform] of [
    [null, "darwin"],
    [storage({ isAsyncEncryptionAvailable: async () => false }), "darwin"],
    [storage({ getSelectedStorageBackend: () => "basic_text" }), "linux"],
  ] as const) {
    const dataDir = await directory();
    const key = new RemoteAccessControllerKey({ dataDir, secureStorage, platform });
    const pair = await key.load();
    // The backend can restart under the app and keep it.
    expect(await key.load()).toBe(pair);
    expect(await readdir(dataDir)).toEqual([]);
  }
});

test("a saved key that cannot be read now is replaced for this run, never on disk", async () => {
  const dataDir = await directory();
  const saved = await new RemoteAccessControllerKey({ dataDir, secureStorage: storage() }).load();
  const load = (secureStorage: SecureStorage, timeoutMs?: number) =>
    new RemoteAccessControllerKey({ dataDir, secureStorage, timeoutMs }).load();
  const locked = storage({
    decryptStringAsync: async () => {
      throw new Error("locked");
    },
  });
  const silent = storage({ decryptStringAsync: () => new Promise(() => {}) });
  // Only the store that never answers gets a short wait. A busy machine can take
  // longer than that to read a good key, which then looks like an unreadable one.
  for (const pair of [await load(locked), await load(silent, 20)]) {
    expect(isBridgeAuthorityKeyPair(pair)).toBe(true);
    expect(pair).not.toEqual(saved);
  }
  expect(await load(storage())).toEqual(saved);
  await writeFile(path.join(dataDir, FILE), `sealed:${btoa('{"privateKey":"x"}')}`);
  expect(isBridgeAuthorityKeyPair(await load(storage()))).toBe(true);
});

test("a store that answers after the wait saves nothing", async () => {
  const dataDir = await directory();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const slow = storage({
    encryptStringAsync: async (value) => (await held, storage().encryptStringAsync(value)),
  });
  const options = { dataDir, secureStorage: slow, timeoutMs: 5 };
  const temporary = await new RemoteAccessControllerKey(options).load();
  release();
  // A late save would either be found here or replace this one.
  const load = () => new RemoteAccessControllerKey({ dataDir, secureStorage: storage() }).load();
  const next = await load();
  expect(next).not.toEqual(temporary);
  expect(await load()).toEqual(next);
  expect(await readdir(dataDir)).toEqual([FILE]);
});
