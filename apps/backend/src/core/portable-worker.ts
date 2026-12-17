// The supervisor, rather than any installed release, owns these files. An
// upgrade keeps them. A new container lifetime starts with empty private tmpfs.
import { createHash } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { NodeRoute } from "@orkestrator/protocol/command-nodes";

export const PORTABLE_RUNTIME = "/dev/shm/ork-worker";
export const PAIR_PATH = "/__orkestrator/portable-pair";
const PAIR = /^orkpair_[\w-]{43}$/;
const SESSION = /^orkworker_[\w-]{43}$/;

export function portableWorker(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ORKESTRATOR_PORTABLE_WORKER === "1";
}

export function workerSession(token: unknown): token is string {
  return typeof token === "string" && SESSION.test(token);
}

export function consumePairCode(code: string | null, directory = PORTABLE_RUNTIME): boolean {
  if (!code || !PAIR.test(code)) return false;
  // No await between the check and unlink. A concurrent redeemer has to
  // successfully unlink the same file before it can get a response.
  const file = path.join(directory, "pair");
  try {
    const pending = JSON.parse(readFileSync(file, "utf8"));
    const now = Date.now();
    if (
      !Number.isSafeInteger(pending.expires) ||
      pending.expires <= now ||
      pending.expires > now + 120_000 ||
      pending.digest !== createHash("sha256").update(code).digest("hex")
    )
      return false;
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

// The pairing secret must never become a saved route credential, even
// after a failed request. Pin the result to the portable credential format
// here on the trusted side. A hostile leaf cannot opt out of restrictions.
export async function exchangePairCode(
  code: string,
  routes: NodeRoute[],
  fetchImpl = fetch,
): Promise<string> {
  if (!PAIR.test(code)) throw new Error("Issue a fresh pairing code using worker-pair.");
  const url = workerOrigin(routes);
  return redeem(url, code, fetchImpl);
}

export function workerOrigin(routes: NodeRoute[]): URL {
  const route = routes[0];
  if (routes.length !== 1 || route?.kind !== "https" || !route.enabled)
    throw new Error("Pair a portable worker using one enabled Tailscale HTTPS address.");
  const url = new URL(route.origin);
  if (
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".ts.net") ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Pair a portable worker using its Tailscale HTTPS address.");
  return url;
}

async function redeem(url: URL, code: string, fetchImpl: typeof fetch): Promise<string> {
  try {
    const response = await fetchImpl(new URL(PAIR_PATH, url), {
      method: "POST",
      headers: { authorization: "Bearer " + code },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    // No response body or untrusted JSON to buffer, log or include in errors.
    const token = response.headers.get("x-orkestrator-worker");
    if (response.status === 204 && workerSession(token)) return token;
    await response.body?.cancel();
  } catch {
    // Even a transport error may have consumed the code.
  }
  throw new Error(
    "Worker pairing failed. Check the address and issue a fresh code with worker-pair.",
  );
}

export function assertHandoverTarget(token: string | undefined): void {
  if (workerSession(token)) throw new Error("A portable worker cannot become a command node.");
}

// Run before serialization on the controller. The ordinary approval card
// already carries the human's decision, request revision, expiry and use limit.
// Never turn that into a saved credential or an account transfer.
export function assertPortableDispatch(command: string, args: Record<string, unknown>): void {
  switch (command) {
    case "accept_command_handover":
    case "set_command_node_enabled":
    case "set_cursor_api_key":
    case "set_opencode_provider_api_key":
    case "set_opencode_zen_api_key":
    case "set_anthropic_api_key":
    case "set_github_token":
    case "create_credential_connection":
    case "replace_credential_connection_value":
      throw new Error(
        "Portable workers cannot receive administrative credentials or saved connections.",
      );
    case "approve_credential_request": {
      const source = args.source as Record<string, unknown> | null;
      if (source?.kind !== "value" || source.saveAs != null || typeof source.value !== "string")
        throw new Error(
          "Approve a temporary development credential without saving it on this worker.",
        );
      // Reject recognisable provider and private-key material, even when
      // pasted in the wrong card. Opaque credentials cannot be classified.
      if (
        /^\s*(?:sk-|xai-|tskey-|orkworker_|orkpair_|-----BEGIN .*PRIVATE KEY|[[{])/i.test(
          source.value,
        )
      )
        throw new Error(
          "Do not transfer provider logins, key files or infrastructure credentials to a worker.",
        );
      break;
    }
  }
}
