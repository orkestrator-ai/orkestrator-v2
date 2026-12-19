import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ArgsOf, ResultOf } from "@orkestrator/protocol/contract/command";
import {
  readOrkestratorHomeCommand,
  systemClient,
} from "@orkestrator/protocol/contract/domains/system";
import { isBackendId } from "@orkestrator/protocol/federation";
import { linkDomainApi } from "../nodes/index.js";
import { openReadableHostFile } from "../path-safety.js";
import type { CommandContext } from "./context.js";
import { listDirectory } from "./pinned-directory-page.js";
import { attachedController } from "./registry-ticket-sync.js";

type Request = ArgsOf<typeof readOrkestratorHomeCommand>;
type Answer = ResultOf<typeof readOrkestratorHomeCommand>;
const PAGE_BYTES = 32 * 1024;
/**
 * Bound on a page's serialised tool result. JSON escaping can more than double
 * a text page, and the Pi and Cursor bridges cut a result at 50,000 characters
 * or UTF-8 bytes, which would drop content and the continuation offset. UTF-8
 * bytes never undercount UTF-16 characters, so one byte budget covers both.
 */
export const HOME_RESULT_BUDGET_BYTES = 45_000;
/** Room for the result's own fields around the content or entries. */
const RESULT_OVERHEAD_BYTES = 200;

/**
 * Well-known credential stores under ~. Refused like the data directory, both
 * at the conventional location and wherever that location resolves to.
 */
export const HOME_CREDENTIAL_PATHS = Object.freeze([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker/config.json",
  ".config/gh",
  ".config/hub",
  ".config/gcloud",
  ".config/op",
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".vault-token",
  ".password-store",
  ".terraform.d/credentials.tfrc.json",
  ".local/share/keyrings",
  "Library/Keychains",
  ".claude/.credentials.json",
  ".codex/auth.json",
  ".pi/agent/auth.json",
  ".grok/auth.json",
]);

const DENIED = "Home access denied. Choose an accessible file or folder under ~ on this machine.";

function inside(root: string, target: string) {
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

async function homeTarget(home: string, dataDir: string, input: string) {
  if (
    !input ||
    input.length > 4096 ||
    input.includes("\\") ||
    input.split("/").includes("..") ||
    (input.startsWith("~") && input !== "~" && !input.startsWith("~/"))
  )
    throw new Error(DENIED);
  const root = await realpath(home);
  if (root === path.parse(root).root) throw new Error(DENIED);
  const named = path.resolve(home, input.replace(/^~(?:\/|$)/, ""));
  if (!inside(home, named) && !inside(root, named)) throw new Error(DENIED);
  // Resolve in-home links once. The actual open walks the canonical path
  // without following any more links, even if a parent was swapped meanwhile.
  const target = await realpath(named);
  if (target.includes("\\") || !inside(root, target) || inside(await realpath(dataDir), target))
    throw new Error(DENIED);
  for (const relative of HOME_CREDENTIAL_PATHS) {
    const conventional = path.join(root, relative);
    if (inside(conventional, target)) throw new Error(DENIED);
    const resolved = await realpath(path.join(home, relative)).catch(() => null);
    if (resolved && inside(resolved, target)) throw new Error(DENIED);
  }
  return { root, target };
}

/** Bytes `text` occupies inside a JSON string, escapes included. */
function escapedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

/** The longest prefix whose escaped form fits `budget`, cut at a code point. */
function escapedPrefix(text: string, budget: number): string {
  let used = 0;
  let end = 0;
  for (const point of text) {
    const cost = escapedBytes(point);
    if (used + cost > budget) break;
    used += cost;
    end += point.length;
  }
  return text.slice(0, end);
}

async function readFilePage(root: string, target: string, offset: number): Promise<Answer> {
  // Walk from / so a replacement of the home directory itself cannot
  // redirect the trusted parent between validation and the open.
  const { handle, stats } = await openReadableHostFile(target, [
    { path: root, trustedParent: path.parse(root).root },
  ]);
  try {
    const buffer = Buffer.alloc(PAGE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    const bytes = buffer.subarray(0, bytesRead);
    const more = bytesRead > 0 && offset + bytesRead < stats.size;
    if (!bytes.includes(0)) {
      try {
        // Leave a partial final code point for the next page.
        const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, {
          stream: more,
        });
        // An escape-heavy page is shortened so the serialised result fits,
        // and continues at the first byte not delivered.
        const budget = HOME_RESULT_BUDGET_BYTES - RESULT_OVERHEAD_BYTES;
        const content = escapedBytes(decoded) > budget ? escapedPrefix(decoded, budget) : decoded;
        const delivered = Buffer.byteLength(content);
        const remains = more || delivered < bytes.length;
        return {
          content,
          encoding: "utf8",
          nextOffset: remains ? offset + delivered : null,
        };
      } catch {
        // Binary data is returned losslessly.
      }
    }
    return {
      content: bytes.toString("base64"),
      encoding: "base64",
      nextOffset: more ? offset + bytesRead : null,
    };
  } finally {
    await handle.close();
  }
}

/** Resolve the login home and policy only at the machine serving this page. */
export async function readOrkestratorHome(args: Request, context: CommandContext): Promise<Answer> {
  const { nodeId, controllerId, operation, path: input, offset = 0 } = args;
  if (!Number.isSafeInteger(offset) || offset < 0 || (operation !== "list" && operation !== "read"))
    throw new Error(DENIED);
  if (controllerId !== undefined) {
    attachedController(args, context);
    if (nodeId !== undefined) throw new Error(DENIED);
  } else {
    const nodes = context.nodes;
    if (nodes?.mode() === "leaf") throw new Error(DENIED);
    if (nodeId !== undefined) {
      if (!nodes || !isBackendId(nodeId)) throw new Error(DENIED);
      const self = await nodes.selfIdentity();
      if (nodeId !== self) {
        const link = nodes.mode() === "command" && nodes.link(nodeId);
        if (!link || !link.connected) throw new Error("That machine is not connected.");
        return linkDomainApi(link, systemClient).read_orkestrator_home({
          controllerId: self,
          operation,
          path: input,
          offset,
        });
      }
    }
  }
  if (!(await context.storage.orkestratorHomeAccessAllowed()))
    throw new Error("Home folder access is disabled on this machine in Coordinator settings.");
  try {
    const { root, target } = await homeTarget(os.homedir(), context.storage.getDataDir(), input);
    return operation === "list"
      ? await listDirectory(target, offset, HOME_RESULT_BUDGET_BYTES - RESULT_OVERHEAD_BYTES)
      : await readFilePage(root, target, offset);
  } catch {
    throw new Error(DENIED);
  }
}
