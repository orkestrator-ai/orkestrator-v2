import { expect, test } from "bun:test";
import { PassThrough, Readable } from "node:stream";
import { REMOTE_ACCESS_CONTROLLER_STDIN_ENV } from "@orkestrator/protocol/command-nodes";
import { mintBridgeAuthorityKeyPair } from "@orkestrator/protocol/node/bridge-authority";
import { readControllerKey } from "./controller-key-input.js";

const env = () => ({ [REMOTE_ACCESS_CONTROLLER_STDIN_ENV]: "1" }) as NodeJS.ProcessEnv;

test("the desktop's key pair is read once, and its marker leaves the environment", async () => {
  const pair = mintBridgeAuthorityKeyPair();
  const variables = env();
  const text = JSON.stringify(pair);
  const input = Readable.from([text.slice(0, 20), text.slice(20)]);
  expect(await readControllerKey(input, { env: variables })).toEqual(pair);
  expect(variables).toEqual({});
});

test("an unannounced, broken, oversized or missing key is not used", async () => {
  const [one, other] = [mintBridgeAuthorityKeyPair(), mintBridgeAuthorityKeyPair()];
  // A terminal's stdin is left alone when nobody announced a key.
  const untouched = new PassThrough();
  expect(await readControllerKey(untouched, { env: {} })).toBeUndefined();
  expect(untouched.destroyed).toBe(false);
  for (const text of [
    "",
    "{",
    JSON.stringify({ ...one, publicKey: other.publicKey }),
    " ".repeat(5_000) + JSON.stringify(one),
  ])
    expect(await readControllerKey(Readable.from([text]), { env: env() })).toBeUndefined();
  const silent = new PassThrough();
  expect(await readControllerKey(silent, { env: env(), timeoutMs: 5 })).toBeUndefined();
  expect(silent.destroyed).toBe(true);
});
