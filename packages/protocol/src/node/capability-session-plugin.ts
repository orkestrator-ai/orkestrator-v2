import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

import {
  CAPABILITY_LIMITS,
  CAPABILITY_SESSION_PLUGINS_DIR_ENV,
  MAX_CAPABILITY_SESSION_PLUGINS,
  isSafeCapabilityRelativePath,
  type CapabilitySessionPlugin,
} from "../capability-resources.js";

export const CAPABILITY_PLUGIN_MARKER_FILE = ".orkestrator-capability.json";
export const CAPABILITY_PLUGIN_LOCATION_INDEX = ".orkestrator-capabilities.json";
export const SESSION_PLUGIN_LIMITS = { files: 2_000, bytes: 32 * 1024 * 1024 } as const;

export function isCapabilityMarker(path: string): boolean {
  const file = path.split("/").pop();
  return file === CAPABILITY_PLUGIN_MARKER_FILE || file === CAPABILITY_PLUGIN_LOCATION_INDEX;
}

interface TreeFile {
  path: string;
  executable: boolean;
  sha256: string;
}

export function capabilityTreeDigest(files: readonly TreeFile[]): string {
  const lines = files
    .filter((file) => !isCapabilityMarker(file.path))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((file) => `${file.path}\0${file.executable ? 1 : 0}\0${file.sha256}\n`);
  return `sha256:${createHash("sha256").update(lines.join("")).digest("hex")}`;
}

export function parseCapabilityPluginBindings(value: unknown): CapabilitySessionPlugin[] {
  if (!Array.isArray(value) || value.length > MAX_CAPABILITY_SESSION_PLUGINS) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { directory, treeDigest } = entry;
    return typeof directory === "string" &&
      directory.length <= 4_096 &&
      typeof treeDigest === "string" &&
      /^sha256:[0-9a-f]{64}$/.test(treeDigest)
      ? [{ directory, treeDigest }]
      : [];
  });
}

export async function canonicalSessionPluginDirectory(
  directory: string,
  root = process.env[CAPABILITY_SESSION_PLUGINS_DIR_ENV],
): Promise<string> {
  const name = basename(directory);
  if (!root || !isAbsolute(root) || !isAbsolute(directory) || !/^[0-9a-f]{16,64}$/.test(name)) {
    throw new Error("Invalid session capability directory");
  }
  const canonicalRoot = await realpath(root);
  const canonical = join(canonicalRoot, name);
  if (
    (await realpath(dirname(directory))) !== canonicalRoot ||
    !(await lstat(directory)).isDirectory() ||
    (await realpath(directory)) !== canonical
  ) {
    throw new Error("Invalid session capability directory");
  }
  return canonical;
}

/** The staged tree contains regular files only, unlike a source package. */
export async function readSessionPluginTree(
  path: string,
  root?: string,
): Promise<{ directory: string; files: Array<TreeFile & { content: Buffer }> }> {
  const directory = await canonicalSessionPluginDirectory(path, root);
  const files: Array<TreeFile & { content: Buffer }> = [];
  let remaining = SESSION_PLUGIN_LIMITS.bytes + 64 * 1024;
  let entries = 0;
  async function visit(folder: string, prefix: string, depth: number): Promise<void> {
    if (depth > CAPABILITY_LIMITS.maxPathDepth || (await realpath(folder)) !== folder) {
      throw new Error("Invalid session capability directory");
    }
    for await (const entry of await opendir(folder)) {
      const path = prefix + entry.name;
      if (++entries > SESSION_PLUGIN_LIMITS.files * 2 || !isSafeCapabilityRelativePath(path)) {
        throw new Error("Invalid session capability tree");
      }
      const absolute = join(folder, entry.name);
      if (entry.isDirectory()) {
        await visit(absolute, path + "/", depth + 1);
        continue;
      }
      if (
        !entry.isFile() ||
        isCapabilityMarker(path) ||
        files.length >= SESSION_PLUGIN_LIMITS.files + 1
      ) {
        throw new Error("Invalid session capability file");
      }
      const handle = await open(
        absolute,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > Math.min(remaining, CAPABILITY_LIMITS.maxFileBytes)) {
          throw new Error("Invalid session capability file");
        }
        // Request at most one extra byte so a concurrent grow is detectable.
        const buffer = Buffer.alloc(stat.size + 1);
        let read = 0;
        while (read < buffer.length) {
          const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
          if (bytesRead === 0) break;
          read += bytesRead;
        }
        if (read !== stat.size) throw new Error("Session capability file changed during read");
        const content = buffer.subarray(0, read);
        remaining -= content.length;
        files.push({
          path,
          executable: (stat.mode & 0o111) !== 0,
          sha256: createHash("sha256").update(content).digest("hex"),
          content,
        });
      } finally {
        await handle.close();
      }
    }
  }
  await visit(directory, "", 0);
  return { directory, files };
}

/** Check the very bytes the bridge will use, independently of staging. */
export async function readVerifiedSessionPlugin(binding: CapabilitySessionPlugin, root?: string) {
  const tree = await readSessionPluginTree(binding.directory, root);
  if (capabilityTreeDigest(tree.files) !== binding.treeDigest) {
    throw new Error("Session capability tree no longer matches its approved revision");
  }
  return { ...tree, treeDigest: binding.treeDigest };
}
