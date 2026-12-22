import { REMOTE_ACCESS_CONTROLLER_STDIN_ENV } from "@orkestrator/protocol/command-nodes";
import { createLogger } from "@orkestrator/protocol/logger";
import {
  isBridgeAuthorityKeyPair,
  type BridgeAuthorityKeyPair,
} from "@orkestrator/protocol/node/bridge-authority";
import type { Readable } from "node:stream";

const log = createLogger("backend");
const MAX_BYTES = 4_096;
const TIMEOUT_MS = 5_000;

/**
 * The controller key pair the desktop writes to stdin
 * (`apps/desktop/electron/remote-access-key.ts`), or undefined when it sent
 * none that works. The backend then makes its own, which the machines that
 * trusted the saved one do not accept until it is confirmed there.
 */
export async function readControllerKey(
  input: Readable,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<BridgeAuthorityKeyPair | undefined> {
  const env = options.env ?? process.env;
  const expected = env[REMOTE_ACCESS_CONTROLLER_STDIN_ENV] === "1";
  // Nothing this process starts has a key to read.
  delete env[REMOTE_ACCESS_CONTROLLER_STDIN_ENV];
  if (!expected) return undefined;
  const timer = setTimeout(
    () => input.destroy(new Error("No controller key arrived.")),
    options.timeoutMs ?? TIMEOUT_MS,
  );
  try {
    let text = "";
    for await (const chunk of input) {
      text += String(chunk);
      if (text.length > MAX_BYTES) break;
    }
    const pair: unknown = text.length > MAX_BYTES ? null : JSON.parse(text);
    if (isBridgeAuthorityKeyPair(pair)) return pair;
  } catch {
    // Fall through: the reason could quote what was sent.
  } finally {
    clearTimeout(timer);
    input.destroy();
  }
  log.warn("remote-access.controller-key-unusable");
  return undefined;
}
