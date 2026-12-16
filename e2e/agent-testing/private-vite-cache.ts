import { existsSync } from "node:fs";
import path from "node:path";

/**
 * A Vite cache directory under a scenario's own temporary root, passed to the
 * renderer's dev server as `ORKESTRATOR_VITE_CACHE_DIR`. Another dev server in
 * `apps/web` can otherwise replace the shared optimized React runtime while
 * Electron loads it (flakes 0470 and 10160).
 */
export function privateViteCacheDir(root: string): string {
  return path.join(root, "vite-cache");
}

/**
 * Whether the scenario's Vite server committed its optimized dependencies to
 * its private cache. A healthy renderer also boots from the shared cache, so a
 * passing journey alone does not prove the override reached Vite.
 */
export function privateViteCacheCommitted(root: string): boolean {
  return existsSync(path.join(privateViteCacheDir(root), "deps", "_metadata.json"));
}

export const PRIVATE_VITE_CACHE_MESSAGE =
  "Vite committed optimized dependencies to this scenario's private cache";
