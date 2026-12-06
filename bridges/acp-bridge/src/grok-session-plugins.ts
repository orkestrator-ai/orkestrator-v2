import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CapabilitySessionPlugin } from "@orkestrator/protocol/capability-resources";
import {
  parseCapabilityPluginBindings,
  readVerifiedSessionPlugin,
} from "@orkestrator/protocol/node/capability-session-plugin";
import { HttpError, isObject } from "./acp-context.js";

export function grokSessionPluginBindings(
  value: unknown,
  provider: string,
): CapabilitySessionPlugin[] {
  if (value === undefined) return [];
  const bindings = parseCapabilityPluginBindings(value);
  if (!Array.isArray(value) || value.length !== bindings.length) {
    throw new HttpError(400, "Invalid session capability bindings");
  }
  if (bindings.length && provider !== "grok") {
    throw new HttpError(409, "Session plugins require native Grok ACP");
  }
  return bindings;
}

export function sameGrokSessionPlugins(
  expected: readonly CapabilitySessionPlugin[] = [],
  actual: readonly CapabilitySessionPlugin[] = [],
): boolean {
  return (
    expected.length === actual.length &&
    expected.every(
      (binding, index) =>
        binding.directory === actual[index]?.directory &&
        binding.treeDigest === actual[index]?.treeDigest,
    )
  );
}

/** The pinned binary advertises the namespaced capability in initialize. */
export function advertisesGrokSessionPlugins(initialized: Record<string, unknown>): boolean {
  return (
    isObject(initialized._meta) &&
    initialized._meta.grokShell === true &&
    initialized._meta["x.ai/pluginDirs"] === true
  );
}

/**
 * Give ACP a child-owned copy of the verified tree. Grok trusts these
 * directories on receipt, so it must never scan the mutable staged source.
 */
export async function copyGrokSessionPlugins(bindings: readonly CapabilitySessionPlugin[]) {
  const root = await mkdtemp(join(tmpdir(), "ork-grok-session-plugins-"));
  const dispose = () => rm(root, { recursive: true, force: true });
  try {
    const directories: string[] = [];
    for (const binding of bindings) {
      const { files } = await readVerifiedSessionPlugin(binding);
      const directory = join(root, String(directories.length));
      const manifest = join(directory, ".claude-plugin", "plugin.json");
      await mkdir(dirname(manifest), { recursive: true, mode: 0o700 });
      await writeFile(
        manifest,
        JSON.stringify({
          name: "orkestrator-session",
          version: "1.0.0",
        }),
        { mode: 0o600, flag: "wx" },
      );
      for (const file of files) {
        if (file.path === ".claude-plugin/plugin.json") continue;
        if (
          !/^skills\/[^/]+\/.+/.test(file.path) &&
          !/^(commands|agents)\/[^/]+\.md$/.test(file.path)
        ) {
          throw new Error("Unsupported session plugin file");
        }
        const destination = join(directory, file.path);
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(destination, file.content, {
          mode: file.executable ? 0o700 : 0o600,
          flag: "wx",
        });
      }
      directories.push(directory);
    }
    return { directories, dispose };
  } catch {
    await dispose();
    throw new HttpError(409, "Grok session capabilities could not be verified");
  }
}
