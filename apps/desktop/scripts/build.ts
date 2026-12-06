import { rmSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { bundleElectron, formatBuildLogs } from "./electron-bundle.js";

if (process.platform === "win32") {
  throw new Error("Orkestrator desktop builds support macOS and Linux only.");
}

const packageRoot = path.resolve(import.meta.dir, "..");
const output = path.join(packageRoot, "dist");

/**
 * Bundles the Electron main process and preloads. It does not typecheck: the
 * package's Turbo `build` task depends on its cached `typecheck` task
 * (apps/desktop/turbo.json), which checks these sources and more, so a type
 * error still fails `mise run build` without a second `bun check`.
 */
export async function buildDesktop(
  dependencies: {
    removeOutput?: () => void;
    bundle?: typeof bundleElectron;
    reportError?: (message: string) => void;
    reportArtifact?: (message: string) => void;
  } = {},
): Promise<number> {
  (dependencies.removeOutput ?? (() => rmSync(output, { recursive: true, force: true })))();

  const result = await (dependencies.bundle ?? bundleElectron)(
    packageRoot,
    path.join(output, "electron"),
  );
  if (!result.success) {
    (dependencies.reportError ?? console.error)(formatBuildLogs(result));
    return 1;
  }

  for (const artifact of result.outputs) {
    (dependencies.reportArtifact ?? console.log)(
      `${path.relative(packageRoot, artifact.path)} ${artifact.size} bytes`,
    );
  }
  return 0;
}

if (import.meta.main) process.exitCode = await buildDesktop();
