/**
 * `worker-admin` in the portable worker image: the in-container steps of
 * `ork-worker` and of the worker's own start. Output is a fixed vocabulary
 * that `ork-worker` parses; secrets, paths and error text never appear in it.
 *
 *   prepare                       every boot, before tailscaled and the backend
 *   discard-sign-in               tailscaled could not load the saved state
 *   identity                      signin=saved|needed|offline pairing=saved|needed
 *   forget                        `ork-worker reset`, with no worker running
 *   backend                       backend=<version>
 *   activate <id>                 with no worker running; backend=<version>
 *   restore <id>                  with no worker running; backend=<version>,
 *                                 or nothing on a volume without a release
 *   ssh <true|false>              with no worker running; the next boot's choice
 *   ready <seconds> [version]     exit 0 once that backend serves
 *   start-environments <id>...    failed=<count>
 */
import { existsSync } from "node:fs";
import path from "node:path";
import {
  clearAbandonedActivationLock,
  standaloneLayout,
} from "@orkestrator/protocol/node/standalone-service";
import { PORTABLE_RUNTIME } from "../core/portable-worker.js";
import { startEnvironments } from "./environments.js";
import { SEED } from "./helper.js";
import {
  discardSignIn,
  forgetIdentity,
  pairingSaved,
  PORTABLE_STATE,
  prepareIdentity,
  saveSshChoice,
  signInStatus,
  type SignInStatus,
} from "./identity.js";
import {
  activateBundled,
  activeRelease,
  readRuntimeToken,
  restoreActivation,
  waitForRelease,
  WORKER_GATEWAY,
} from "./release.js";

const SIGN_IN_WAIT_MS = 20_000;

const runtime = process.env.XDG_RUNTIME_DIR ?? PORTABLE_RUNTIME;
const dataDir = path.join(process.env.HOME ?? "/home/bun", "worker");
const layout = standaloneLayout(dataDir);
const identity = { state: PORTABLE_STATE, runtime };

const print = (line: string) => process.stdout.write(`${line}\n`);

function printBackend(version: string | null): number {
  if (!version) return 1;
  print(`backend=${version}`);
  return 0;
}

/**
 * A step killed inside the activation lock leaves it on the volume with a PID
 * of its own container, which can be this process's PID too. `ork-worker` runs
 * these steps in a container of their own, with every other user of the volume
 * gone, so such a lock is always abandoned. Only `start` creates the runtime
 * directory: where it exists, a backend may be the live holder.
 */
function dropAbandonedLock(): void {
  if (!existsSync(runtime)) clearAbandonedActivationLock(layout);
}

/** Null when the daemon does not answer. The answer itself goes nowhere. */
async function tailscaleStatus(): Promise<unknown> {
  const child = Bun.spawn(
    ["tailscale", `--socket=${path.join(runtime, "ts.sock")}`, "status", "--json"],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5_000 },
  );
  try {
    return JSON.parse(await new Response(child.stdout).text());
  } catch {
    return null;
  } finally {
    await child.exited;
  }
}

async function waitForSignIn(): Promise<SignInStatus> {
  const deadline = Date.now() + SIGN_IN_WAIT_MS;
  for (;;) {
    const status = await tailscaleStatus();
    const answer = signInStatus(status);
    if (answer) return answer;
    if (Date.now() >= deadline) {
      return (status as { HaveNodeKey?: unknown } | null)?.HaveNodeKey === true
        ? "offline"
        : "needed";
    }
    await Bun.sleep(500);
  }
}

async function run(command: string | undefined, args: string[]): Promise<number> {
  const id = args[0] ?? "";
  switch (command) {
    case "prepare": {
      const prepared = prepareIdentity(identity);
      for (const message of prepared.messages) process.stderr.write(`${message}\n`);
      print(`signin=${prepared.signIn}`);
      return 0;
    }
    case "discard-sign-in":
      return discardSignIn() ? 0 : 1;
    case "identity": {
      const signIn = await waitForSignIn();
      print(`signin=${signIn} pairing=${pairingSaved(identity) ? "saved" : "needed"}`);
      return 0;
    }
    case "forget":
      return forgetIdentity() ? 0 : 1;
    case "backend":
      return printBackend(activeRelease(layout));
    case "activate":
      if (!/^[a-zA-Z0-9]+$/.test(id)) return 2;
      dropAbandonedLock();
      return printBackend(await activateBundled(layout, SEED, id));
    case "restore":
      if (!/^[a-zA-Z0-9]+$/.test(id)) return 2;
      dropAbandonedLock();
      // A volume that no boot seeded yet has nothing to restore. That is done.
      printBackend(await restoreActivation(layout, id));
      return 0;
    case "ssh":
      if (id !== "true" && id !== "false") return 2;
      return saveSshChoice(id === "true") ? 0 : 1;
    case "ready": {
      const version = args[1] ?? activeRelease(layout);
      if (!version || !/^\d{1,5}$/.test(id)) return 2;
      const timeoutMs = Number(id) * 1_000;
      return (await waitForRelease({ layout, dataDir, runtime }, version, { timeoutMs })) ? 0 : 1;
    }
    case "start-environments": {
      const token = readRuntimeToken(runtime);
      const failed = token
        ? await startEnvironments(args, { gateway: WORKER_GATEWAY, token })
        : args;
      print(`failed=${failed.length}`);
      return failed.length === 0 ? 0 : 1;
    }
    default:
      return 2;
  }
}

try {
  process.exitCode = await run(process.argv[2], process.argv.slice(3));
} catch {
  // An error can name paths on the volume. The exit status is the answer.
  process.stderr.write("Worker administration step failed.\n");
  process.exitCode = 1;
}
