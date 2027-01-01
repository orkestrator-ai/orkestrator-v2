import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { runnerFolder } from "../../tests/playwright-run-output";

/** `<runner pid>:<folder>`, set by the runner and inherited by its workers. */
export const PUBLIC_SITE_DIST_ENV = "ORKESTRATOR_PUBLIC_SITE_DIST";

/**
 * Where this run of the public-site suite builds the hosted client. Each run
 * has a folder of its own, because the build empties it first: with one shared
 * folder, a second run in the same checkout deleted the site the first was
 * serving. It is outside apps/web-public/dist, which the aggregate suite's
 * Turbo build writes while review validation runs the two concurrently.
 *
 * The Playwright config builds and serves it, and the specs inspect the built
 * output. Call it after `enterPrivateTestTmpdir`, so that the folder lands in
 * the runner's private temporary directory and is removed with it.
 */
export function publicSiteDistDirectory(
  env: NodeJS.ProcessEnv = process.env,
  pid: number = process.pid,
  ppid: number = process.ppid,
): string {
  const chosen = runnerFolder(env[PUBLIC_SITE_DIST_ENV], pid, ppid);
  if (chosen) return chosen;
  const directory = path.join(tmpdir(), `public-site-dist-${randomUUID()}`);
  env[PUBLIC_SITE_DIST_ENV] = `${pid}:${directory}`;
  return directory;
}
