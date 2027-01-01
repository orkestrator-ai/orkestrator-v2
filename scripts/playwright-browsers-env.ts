/**
 * Decides which `PLAYWRIGHT_BROWSERS_PATH` a WebKit browser run needs, so
 * `mise run test:browser:files` starts WebKit on a Linux distribution
 * Playwright does not support (Arch) without a prefix:
 *
 *   eval "$(bun scripts/playwright-browsers-env.ts)" && bunx playwright test ...
 *
 * It prints `export PLAYWRIGHT_BROWSERS_PATH=<directory>` for the shell that
 * evals it, or nothing. It prints the export only when all of these hold:
 *
 * - `ORKESTRATOR_E2E_BROWSER=webkit`, on Linux x64, outside CI;
 * - the caller has not set `PLAYWRIGHT_BROWSERS_PATH` (a caller's path stays in
 *   force, as it does after `mise run test:preview:webkit-libs`);
 * - WebKit is installed and `ldd` finds libraries missing from the machine,
 *   which is what makes Playwright refuse to launch it.
 *
 * In every other case (Chromium, macOS, CI, another processor, WebKit not
 * installed, WebKit able to start) it prints nothing and the run is unchanged.
 * The private copy comes from `scripts/playwright-webkit-host-libs.ts`, as for
 * the transcript-artifact engine tests; nothing is installed system-wide. When
 * the copy cannot be made, the script exits 1 and names the missing libraries
 * and the helper's command. It runs before the loopback namespace because
 * preparing the copy downloads about 25 MB the first time.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import {
  prepareWebkitLibraries,
  WEBKIT_LIBRARIES_COMMAND,
} from "../apps/backend/src/core/transcript-artifacts/webkit-host-libraries-test-support";
import {
  missingWebkitLibraries,
  playwrightWebkitRevision,
  sharedBrowsersDirectory,
} from "./playwright-webkit-host-libs";

export type BrowsersPathDecision =
  | { kind: "not-needed"; reason: string }
  | { kind: "already-set"; path: string }
  | { kind: "private-copy"; path: string; missing: string[] };

export interface BrowsersPathDependencies {
  env: Record<string, string | undefined>;
  platform: string;
  arch: string;
  /** The installed `webkit-<revision>` directory, or null when WebKit is not installed. */
  installedWebkit: () => Promise<string | null>;
  missing: (webkitDirectory: string) => Promise<string[]>;
  /** Makes the private copy and returns its browsers directory; rejects when it cannot. */
  prepare: () => Promise<string>;
  log?: (message: string) => void;
}

/** Names what a failed preparation leaves the caller with. */
export class WebkitLibrariesUnavailableError extends Error {
  constructor(missing: readonly string[], reason: unknown) {
    super(
      `WebKit is installed but cannot start: this machine lacks ${
        missing.join(", ") || "libraries it needs"
      }.\n` +
        `A private copy with those libraries could not be made: ${
          reason instanceof Error ? reason.message : String(reason)
        }\n` +
        `To supply them yourself, run \`${WEBKIT_LIBRARIES_COMMAND}\` (Linux x64, changes nothing system-wide) ` +
        "and run this again with the PLAYWRIGHT_BROWSERS_PATH it prints. " +
        "On Ubuntu or Debian, `bunx playwright install-deps webkit` installs them instead.",
      { cause: reason },
    );
    this.name = "WebkitLibrariesUnavailableError";
  }
}

export async function chooseBrowsersPath(
  dependencies: BrowsersPathDependencies,
): Promise<BrowsersPathDecision> {
  const { env } = dependencies;
  if (env.ORKESTRATOR_E2E_BROWSER !== "webkit") {
    return { kind: "not-needed", reason: "the run does not use WebKit" };
  }
  if (env.PLAYWRIGHT_BROWSERS_PATH) {
    return { kind: "already-set", path: env.PLAYWRIGHT_BROWSERS_PATH };
  }
  if (dependencies.platform !== "linux" || dependencies.arch !== "x64") {
    return { kind: "not-needed", reason: "only Linux x64 needs the Ubuntu libraries" };
  }
  if (env.CI) return { kind: "not-needed", reason: "CI installs WebKit's libraries itself" };
  const webkit = await dependencies.installedWebkit();
  if (!webkit) return { kind: "not-needed", reason: "WebKit is not installed" };
  const missing = await dependencies.missing(webkit);
  if (missing.length === 0) return { kind: "not-needed", reason: "WebKit can start here" };
  dependencies.log?.(
    `WebKit cannot start here (missing ${missing.join(", ")}); using a private copy that has them (\`${WEBKIT_LIBRARIES_COMMAND}\`)`,
  );
  try {
    return { kind: "private-copy", path: await dependencies.prepare(), missing };
  } catch (reason) {
    throw new WebkitLibrariesUnavailableError(missing, reason);
  }
}

/** A shell word that evals back to exactly `value`. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** What the calling shell evals: an export, or nothing. */
export function exportLine(decision: BrowsersPathDecision): string {
  return decision.kind === "private-copy"
    ? `export PLAYWRIGHT_BROWSERS_PATH=${shellQuote(decision.path)}`
    : "";
}

async function installedWebkitDirectory(): Promise<string | null> {
  const directory = path.join(
    sharedBrowsersDirectory(),
    `webkit-${await playwrightWebkitRevision()}`,
  );
  return existsSync(directory) ? directory : null;
}

if (import.meta.main) {
  const log = (message: string) => console.error(`[playwright-browsers-env] ${message}`);
  try {
    const decision = await chooseBrowsersPath({
      env: process.env,
      platform: process.platform,
      arch: process.arch,
      installedWebkit: installedWebkitDirectory,
      missing: (directory) => missingWebkitLibraries(directory),
      prepare: () => prepareWebkitLibraries(),
      log,
    });
    const line = exportLine(decision);
    if (line) console.log(line);
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
