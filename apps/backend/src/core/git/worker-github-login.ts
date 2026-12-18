import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beginAgentAccountLogin, type SpawnLike } from "../agent-accounts/index.js";
import type { CommandContext } from "../commands/index.js";
import { githubCredential, portableWorker } from "../portable-worker.js";

export async function workerLoginName(directory: string): Promise<string | undefined> {
  return (await readGhHost(directory).catch(() => undefined))?.user;
}

async function readGhHost(directory: string) {
  // gh can record the active login at the top level and in its account map.
  const maxBytes = 64 * 1024;
  const bytes = await Bun.file(path.join(directory, "hosts.yml"))
    .slice(0, maxBytes + 1)
    .arrayBuffer();
  if (bytes.byteLength > maxBytes) throw new Error("Unexpected GitHub configuration size.");
  const data = Bun.YAML.parse(new TextDecoder().decode(bytes)) as Record<
    string,
    { user?: unknown; oauth_token?: unknown; users?: Record<string, { oauth_token?: unknown }> }
  >;
  const host = data?.["github.com"];
  if (!host) return;
  const user = host.user;
  if (typeof user !== "string" || user === "x-access-token" || !/^[a-zA-Z0-9-]{1,39}$/.test(user))
    return;
  return { user, token: host.oauth_token ?? host.users?.[user]?.oauth_token };
}

/** A cancelled or superseded gh must never write to the live credential.
 * The worker has no keychain. Stage the device flow in a private temporary
 * directory and publish only the github.com login on confirmed success. */
export async function beginWorkerGitHubLogin(
  context: CommandContext,
  command: { command: string; args: string[]; env: NodeJS.ProcessEnv },
  options: { spawnImpl?: SpawnLike; totalTimeoutMs: number },
) {
  const directory = await mkdtemp(path.join(tmpdir(), "ork-device-"));
  const clean = () => rm(directory, { recursive: true, force: true });
  try {
    const handle = await beginAgentAccountLogin(
      "github",
      {
        ...command,
        args: [...command.args, "--git-protocol", "https", "--insecure-storage"],
        env: { ...command.env, GH_CONFIG_DIR: directory },
      },
      options,
    );
    let cancelled = false;
    return {
      ...handle,
      url: "https://github.com/login/device",
      cancel: () => {
        cancelled = true;
        handle.cancel();
      },
      completion: handle.completion
        .then(async () => {
          const host = await readGhHost(directory);
          const token = host?.token;
          if (!host || !githubCredential(token) || cancelled) throw new Error();
          await context.runtime.prMonitor.viewerPermissions.rotateScope("local-gh", () =>
            context.storage.setWorkerGitHub(token, undefined, host.user),
          );
        })
        .finally(clean)
        .catch(() => {
          throw new Error("GitHub sign-in did not complete. Try signing in again.");
        }),
    };
  } catch {
    await clean();
    throw new Error("Could not start GitHub sign-in on this worker.");
  }
}

export async function configureWorkerGitHub(context: CommandContext, action: string) {
  if (!portableWorker() || context.runtimeFlavor === "agent-test")
    throw new Error("This command requires a portable worker.");
  if (action === "sign-out") {
    context.runtime.localServers.gitHubCliLogin.cancel();
    await context.runtime.prMonitor.viewerPermissions.rotateScope("local-gh", () =>
      context.storage.setWorkerGitHub(null, false),
    );
  } else if (action === "share" || action === "unshare") {
    await context.storage.setWorkerGitHub(undefined, action === "share");
  } else throw new Error("Unknown GitHub setting.");
}
