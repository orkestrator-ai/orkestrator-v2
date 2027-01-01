import { expect, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ContainerLifecycleSnapshot } from "@orkestrator/protocol/container-lifecycle";
import { loadAppWithDevRetry } from "./dev-startup-retry";
import { expandProjectUntilVisible } from "./sidebar-project";

/**
 * Shared helpers for the container app wiring specs (todo 0048, task 4). They
 * drive a profile started with `--fixture-environments local,container`:
 * backend commands through the owner token, and changes written straight
 * into the container or worktree, never through a provider turn.
 */

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
export const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";
export const containerName =
  process.env.ORKESTRATOR_AGENT_TEST_CONTAINER_ENV ?? "fixture-container";
export const localName = process.env.ORKESTRATOR_AGENT_TEST_LOCAL_ENV ?? "fixture-local";
/** The Files panel poll (5 s), a read, and margin for a loaded host. */
export const POLL_BUDGET_MS = 20_000;

type Status = { browserUrl?: string; authFile?: string; dataDir?: string; testProject?: string };
export type Environment = {
  id: string;
  name: string;
  projectId: string;
  environmentType: string;
  status?: string;
  containerId?: string | null;
  worktreePath?: string | null;
};

/** With `timeoutMs`, a `dev:status` that takes longer is ended and this throws. */
export function profileStatus(timeoutMs?: number): Status {
  const command = spawnSync("mise", ["run", "dev:status", "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
    // SIGKILL, because spawnSync waits on for a child that handles SIGTERM.
    ...(timeoutMs === undefined ? {} : { timeout: timeoutMs, killSignal: "SIGKILL" as const }),
  });
  if (command.error) throw new Error(`dev:status failed: ${command.error.message}`);
  if (!command.stdout.trim()) throw new Error(command.stderr || "dev:status returned no manifest");
  return JSON.parse(command.stdout) as Status;
}

/**
 * Calls a backend command with the owner token; keep traces off in callers.
 * `timeoutMs` bounds finding the profile and the request together.
 */
export async function invoke<T>(
  command: string,
  args: Record<string, unknown> = {},
  { timeoutMs }: { timeoutMs?: number } = {},
): Promise<T> {
  const startedAt = Date.now();
  const status = profileStatus(timeoutMs);
  const token = (JSON.parse(readFileSync(status.authFile!, "utf8")) as { token: string }).token;
  const response = await fetch(new URL("/__orkestrator/invoke", status.browserUrl!), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ command, args }),
    ...(timeoutMs === undefined
      ? {}
      : { signal: AbortSignal.timeout(Math.max(1, timeoutMs - (Date.now() - startedAt))) }),
  });
  const payload = (await response.json()) as { result?: T; error?: string };
  if (!response.ok || payload.error) throw new Error(payload.error ?? `${command} failed`);
  return payload.result as T;
}

/**
 * Stores one finished build pipeline in the profile's database, the way a
 * second backend process would (`seedBuildPipeline` through
 * `backend-store.ts`, under Bun). The running backend reads it on its next
 * read; nothing schedules a turn for it. Returns the stored id.
 */
export function seedBuildPipeline(snapshot: Record<string, unknown>): string {
  const { dataDir } = profileStatus();
  if (!dataDir) throw new Error("dev:status returned no dataDir");
  const result = spawnSync(
    "bun",
    [
      path.join(import.meta.dirname, "backend-store.ts"),
      dataDir,
      "build-pipelines.json",
      "seed-pipeline",
    ],
    { cwd: repositoryRoot, encoding: "utf8", input: JSON.stringify(snapshot) },
  );
  if (result.status !== 0) throw new Error(result.stderr || "backend-store seed-pipeline failed");
  return (JSON.parse(result.stdout) as { id: string }).id;
}

/** `environmentChangeResourceKey` in `@orkestrator/protocol/change-resources`. */
export function environmentChangeKey(environmentId: string): string {
  return `environment-net/environment/${encodeURIComponent(environmentId)}/live`;
}

type ChangeView = {
  kind: string;
  projection?: {
    filePage?: { rows: Array<{ newPathDisplay: string | null; oldPathDisplay: string | null }> };
  };
};

/**
 * The paths in the backend's change projection for an environment: the same
 * view the Files panel's Changes tab shows, read with the owner token from
 * the test process. It is not a page request, so it never counts as a Files
 * panel poll, and the read does not scan: the projection only moves when the
 * backend's own scan does.
 */
export async function backendChangedPaths(environmentId: string): Promise<string[]> {
  const view = await invoke<ChangeView>("changes_get_view", {
    resourceKey: environmentChangeKey(environmentId),
    pageSize: 200,
  });
  if (view.kind !== "projection" && view.kind !== "reset") return [];
  return (view.projection?.filePage?.rows ?? []).flatMap((row) =>
    [row.newPathDisplay, row.oldPathDisplay].filter((value): value is string => Boolean(value)),
  );
}

export async function fixtureEnvironment(name: string): Promise<Environment> {
  const projects = await invoke<Array<{ id: string }>>("get_projects");
  for (const project of projects) {
    const environments = await invoke<Environment[]>("get_environments", {
      projectId: project.id,
    });
    const match = environments.find((environment) => environment.name === name);
    if (match) return match;
  }
  throw new Error(`No fixture environment named ${name}`);
}

/**
 * Waits until the environment's container lifecycle record holds no
 * operation. A rebuild's recovery copy and its re-enabled button appear before
 * the operation has finished, and while it runs the backend refuses another
 * one ("Another container operation is running"): a spec that starts a
 * container operation, or needs a quiet environment for its own, waits here
 * (flake cases 0506 and 0953).
 */
export async function waitForContainerOperationToSettle(
  environmentId: string,
  timeoutMs: number,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const { operation } = await invoke<ContainerLifecycleSnapshot>(
          "get_container_lifecycle_snapshot",
          { environmentId },
        );
        if (operation?.status === "needs-attention") {
          throw new Error(
            `Container operation ${operation.kind} needs attention (failure code: ${operation.failureCode ?? "unknown"})`,
          );
        }
        return operation;
      },
      { timeout: timeoutMs, intervals: [500, 1_000, 2_000] },
    )
    .toBeNull();
}

/**
 * Runs a shell script in the container's workspace, as the container user
 * unless `user` says otherwise. `input` is written to the script's stdin.
 */
export function inContainer(
  containerId: string,
  script: string,
  options: { user?: string; input?: string } = {},
): string {
  const result = spawnSync(
    "docker",
    [
      "exec",
      ...(options.input === undefined ? [] : ["-i"]),
      "-u",
      options.user ?? "node",
      "-w",
      "/workspace",
      containerId,
      "sh",
      "-c",
      script,
    ],
    { encoding: "utf8", input: options.input },
  );
  if (result.status !== 0) throw new Error(result.stderr || `docker exec failed: ${script}`);
  return result.stdout;
}

/** This host diagnostic can cover the app; acknowledge it without touching the firewall. */
export async function acknowledgeConnectivityWarning(page: Page, testInfo: TestInfo) {
  await page.addLocatorHandler(
    page.getByRole("dialog", { name: "Docker containers can't reach Orkestrator", exact: true }),
    async (dialog) => {
      testInfo.annotations.push({
        type: "environment",
        description: "Acknowledged container-to-host connectivity warning.",
      });
      await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
    },
  );
}

export async function login(page: Page, testInfo: TestInfo) {
  await acknowledgeConnectivityWarning(page, testInfo);
  // The one-shot login URL is parsed in memory and never copied into output.
  const command = spawnSync("mise", ["run", "dev:login", "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  if (command.status !== 0) throw new Error(command.stderr || "dev:login failed");
  const { loginUrl } = JSON.parse(command.stdout) as { loginUrl?: unknown };
  if (typeof loginUrl !== "string") throw new Error("dev:login returned no login URL");
  await loadAppWithDevRetry(page, testInfo, () =>
    page.goto(loginUrl, { waitUntil: "domcontentloaded" }),
  );
}

/** A second window in the same signed-in browser context. */
export async function openSecondWindow(context: BrowserContext, testInfo: TestInfo) {
  const second = await context.newPage();
  await second.setViewportSize({ width: 1400, height: 900 });
  await acknowledgeConnectivityWarning(second, testInfo);
  await loadAppWithDevRetry(second, testInfo, () =>
    second.goto(profileStatus().browserUrl!, { waitUntil: "domcontentloaded" }),
  );
  return second;
}

/** A reload, retried once for the dev server's flake 0167 like the first load. */
export async function reloadApp(page: Page, testInfo: TestInfo) {
  await loadAppWithDevRetry(page, testInfo, () => page.reload({ waitUntil: "domcontentloaded" }));
}

export async function selectEnvironment(page: Page, name: string) {
  const expand = page.getByRole("button", { name: /^Expand project / }).first();
  const collapse = page.getByRole("button", { name: /^Collapse project / }).first();
  await expect(expand.or(collapse)).toBeVisible({ timeout: 30_000 });
  await expandProjectUntilVisible(expand, collapse, { timeout: 30_000 });
  const item = page.getByText(name, { exact: true }).first();
  await expect(item).toBeVisible({ timeout: 15_000 });
  await item.click();
}

/**
 * Makes the read coordinator see a hidden (or visible again) document. A real
 * hidden tab also throttles timers; the coordinator decides from
 * `visibilityState` and the `visibilitychange` event, which this drives.
 */
export async function setDocumentHidden(page: Page, hidden: boolean) {
  await page.evaluate((next) => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (next ? "hidden" : "visible"),
    });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => next });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}
