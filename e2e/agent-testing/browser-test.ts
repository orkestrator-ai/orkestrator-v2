import { spawnSync } from "node:child_process";
import { test as base, type BrowserContext, type Page, type Request } from "@playwright/test";
import { dismissDockerDialogs } from "./docker-startup-dialog";
import { observeCommandInvokes } from "./invoke-observer";

export * from "@playwright/test";

/**
 * The browser suite's `test`. On Linux, Chromium aborts in-flight requests,
 * loopback included, with `net::ERR_NETWORK_CHANGED` whenever a host network
 * interface appears or disappears, and other builds' Docker work does that every
 * few seconds (flake 2340). A page that loses a module renders partly or not at
 * all, and the next assertion fails for a reason that has nothing to do with
 * the case. So every page in the default context fetches its scripts and
 * styles outside Chromium's network stack, and a `goto` or `reload` that
 * Chromium aborted that way is tried again. Navigations, commands and event
 * streams still go through the browser.
 *
 * Every page also gets past the dialog the app opens when the host's session
 * cannot reach Docker (`docker-startup-dialog.ts`), so a spec needs no step of
 * its own for it. A spec must not look for "Continue without Docker" with
 * `isVisible()` and then click it without a timeout: the click dismisses the
 * dialog first and then waits for a button that is gone. Playwright runs the
 * dismissal only before its own actions and assertions, so a case that sends
 * raw `page.keyboard` or `page.mouse` input soon after a load opens the app
 * through `loadAppWithDevRetry`, which also waits for the app's Docker answer.
 *
 * `client-outage.spec.ts` keeps `@playwright/test` on purpose: it is about the
 * browser's own network path through outages. So does
 * `background-tab-reconnect-live.spec.ts`, whose hidden tab needs a browser
 * Playwright did not launch (it still fetches modules through this file), and
 * `environment-open-requests-live.spec.ts`, which slows Chromium's network path
 * and measures how the app adapts (its other contexts are routed through this
 * file), and `slow-link-live.spec.ts`, whose link the app's own files must
 * cross. `browser-gateway.spec.ts` has one case that sets
 * `modulesThroughChromium`, so a gateway fault that only a browser sees still
 * shows there.
 */
export const test = base.extend<{ modulesThroughChromium: boolean; cleanup: RegisterCleanup }>({
  /**
   * Leaves the default context's module loads on Chromium's own network path.
   * Only a case that is about that path sets it, and it must survive a load
   * lost to a network change itself (see {@link directLoadOutcome}).
   */
  modulesThroughChromium: [false, { option: true }],
  context: browserContextFixture,
  /**
   * Registers what undoes a step; it runs after the case, the latest first. Use
   * it in place of a `finally` in the case's body. When a case runs out of time,
   * a `finally` runs before the case ends, so Playwright reports the clean-up's
   * own call as what was waiting and drops the step that used up the time (flake
   * 10848). It depends on `page`, which is still open while it runs.
   */
  cleanup: async ({ page: _page }, use) => {
    const tasks: CleanupTask[] = [];
    await use((task) => void tasks.push(task));
    await runCleanup(tasks);
  },
});

export type CleanupTask = () => Promise<unknown>;
export type RegisterCleanup = (task: CleanupTask) => void;

/** Runs every task, the latest first. One that fails does not keep the others from running. */
export async function runCleanup(tasks: readonly CleanupTask[]): Promise<void> {
  const errors: unknown[] = [];
  for (const task of tasks.toReversed()) {
    try {
      await task();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, errors.map(String).join("\n"));
}

export async function browserContextFixture(
  { context, modulesThroughChromium }: { context: BrowserContext; modulesThroughChromium: boolean },
  use: (context: BrowserContext) => Promise<void>,
): Promise<void> {
  dismissDockerDialogs(context);
  // The fixture derives the context timeout from actionTimeout. Let slow
  // Vite modules finish independently of that action deadline (flake 10142).
  if (!modulesThroughChromium) await fetchModulesOutsideChromium(context, { timeout: 0 });
  // Opt-in (plan item 2010): which path each invoke and listen took.
  await observeCommandInvokes(context);
  await use(context);
}

/** The error Chromium gives a request it aborted because a host interface changed. */
export const NETWORK_CHANGED = "net::ERR_NETWORK_CHANGED";

/**
 * What was wrong with a module load Chromium answered, if anything. Chromium
 * keeps its own HTTP cache on its own network path, so a reload revalidates
 * and a 304 is as good as a 200.
 */
export function moduleStatusFailure(status: number): string | undefined {
  return status === 200 || status === 304 ? undefined : `HTTP ${status}`;
}

/** A module load that went wrong: Chromium's error text, or the HTTP status it was answered with. */
export interface ModuleLoadFailure {
  url: string;
  reason: string;
}

/**
 * How one page load went for a case that loads its modules through Chromium.
 * `failures` holds the {@link ModuleLoadFailure.reason} of each lost module. A load that lost modules
 * only to host network changes says nothing about the gateway and is worth
 * loading again; anything else is a real failure.
 */
export function directLoadOutcome(
  failures: readonly string[],
  rendered: boolean,
): "loaded" | "network-changed" | "failed" {
  if (failures.some((failure) => failure !== NETWORK_CHANGED)) return "failed";
  if (failures.length > 0) return "network-changed";
  return rendered ? "loaded" : "failed";
}

/** A loopback origin: the profile's gateway, its renderer, or a fixture server. */
export const LOOPBACK_URL = /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?\//;

/**
 * The URLs the module route intercepts: loopback origins, minus the gateway's
 * own API (`/__orkestrator/…`: commands, event streams, terminal channels,
 * metrics), which answers JSON and streams and never a module. A regular
 * expression, not a function, so Playwright matches it in its own server and
 * lets every other request continue without calling this process's handler.
 * A handled request waits for this process to answer it, and each answer
 * (`route.fallback()` included) is a Playwright API call whose cost grows
 * with the steps a case has recorded, because Playwright walks the whole step
 * tree on each call. Routed, a terminal keystroke's command request waited
 * 4 ms in round one and 9 ms by round three of the terminal echo spec
 * (to-do 8312 task 4).
 */
export const MODULE_ROUTE_URL =
  /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?\/(?!__orkestrator\/)/;

const MODULE_RESOURCE_TYPES = new Set(["script", "stylesheet"]);

/** Whether a request is a module or stylesheet load this suite fetches itself. */
export function isModuleLoad(request: Pick<Request, "method" | "resourceType">): boolean {
  return request.method() === "GET" && MODULE_RESOURCE_TYPES.has(request.resourceType());
}

/** A module response as the route handler fulfils it. */
export type CachedModule = { status: number; headers: Record<string, string>; body: Buffer };

/**
 * One context's module responses, so a reload is served from memory. Routing
 * turns Chromium's HTTP cache off, and fetching every module through the test
 * process again on each reload took 15–20 s on a loaded host, long enough for a
 * reloaded page to miss its own assertions. Only complete 200 responses are
 * kept, within a byte budget; the renderer's sources do not change during a
 * case, and a module Vite rebuilds gets a new `?t=` URL.
 */
export class ModuleCache {
  private readonly entries = new Map<string, CachedModule>();
  private bytes = 0;

  constructor(private readonly maxBytes = 256 * 1024 * 1024) {}

  get(url: string): CachedModule | undefined {
    return this.entries.get(url);
  }

  set(url: string, module: CachedModule): void {
    if (module.status !== 200 || this.entries.has(url)) return;
    if (this.bytes + module.body.byteLength > this.maxBytes) return;
    this.entries.set(url, module);
    this.bytes += module.body.byteLength;
  }

  get size(): number {
    return this.entries.size;
  }
}

/** `body()` is already decoded, so drop what described the bytes on the wire. */
export function decodedBodyHeaders(headers: Record<string, string>): Record<string, string> {
  const { "content-encoding": _encoding, "content-length": _length, ...rest } = headers;
  return rest;
}

/** Whether a navigation failed only because Chromium saw a host interface change. */
export function isNetworkChangedNavigation(error: unknown): boolean {
  return error instanceof Error && error.message.includes(NETWORK_CHANGED);
}

/** Mint again after an ambiguous login navigation: the original code may be spent. */
function freshLoginUrl(previousUrl: string): string {
  const command = spawnSync(
    "mise",
    [
      "run",
      "dev:login",
      "--profile",
      process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa",
      "--json",
    ],
    {
      cwd: import.meta.dirname + "/../..",
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  if (command.status !== 0) throw new Error("dev:login failed while renewing a login link");
  const login = JSON.parse(command.stdout) as { loginUrl?: unknown };
  if (typeof login.loginUrl !== "string") throw new Error("dev:login returned no login URL");
  if (new URL(login.loginUrl).origin !== new URL(previousUrl).origin)
    throw new Error("Renewed login link belongs to a different test profile");
  return login.loginUrl;
}

/** Retry network-change aborts; one-shot login GETs need a fresh code each time. */
export function retryNavigationsOnNetworkChange(
  page: Page,
  attempts = 3,
  renewLoginUrl: (previousUrl: string) => string = freshLoginUrl,
): void {
  for (const method of ["goto", "reload"] as const) {
    const navigate = page[method].bind(page) as (...args: unknown[]) => Promise<unknown>;
    (page as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
      const login =
        method === "goto" &&
        typeof args[0] === "string" &&
        URL.canParse(args[0]) &&
        new URL(args[0]).pathname === "/__orkestrator/agent-test/login";
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await navigate(...args);
        } catch (error) {
          if (attempt >= attempts || !isNetworkChangedNavigation(error)) throw error;
          if (login) args[0] = renewLoginUrl(args[0] as string);
        }
      }
    };
  }
}

export const DIRECT_LOAD_ATTEMPTS = 4;
export const DIRECT_LOAD_WAIT_MS = 30_000;
// Preserve Playwright's usual 30-second navigation allowance on a loaded host.
export const DIRECT_LOAD_NAVIGATION_MS = 30_000;
// Two navigations per load, each with three attempts, plus UI wait, setup and
// 30 seconds of headroom for listener cleanup and final outcome classification.
export const DIRECT_LOAD_TIMEOUT_MS =
  150_000 + DIRECT_LOAD_ATTEMPTS * (2 * 3 * DIRECT_LOAD_NAVIGATION_MS + DIRECT_LOAD_WAIT_MS);

const NAMED_MODULE_FAILURES = 10;

/** Names the modules a network change does not explain, by path: a query adds only a version. */
function describeModuleFailures(failures: readonly ModuleLoadFailure[]): string {
  const named = [
    ...new Set(
      failures
        .filter(({ reason }) => reason !== NETWORK_CHANGED)
        .map(({ url, reason }) => `${new URL(url).pathname} (${reason})`),
    ),
  ];
  const more = named.length - NAMED_MODULE_FAILURES;
  return named.slice(0, NAMED_MODULE_FAILURES).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

/** Keep exhausted churn distinct from real module failures and runner timeouts. */
export async function runDirectLoads(
  load: () => Promise<{ failures: ModuleLoadFailure[]; rendered: boolean }>,
): Promise<void> {
  for (let attempt = 1; attempt <= DIRECT_LOAD_ATTEMPTS; attempt += 1) {
    const { failures, rendered } = await load();
    const outcome = directLoadOutcome(
      failures.map(({ reason }) => reason),
      rendered,
    );
    if (outcome === "loaded") return;
    if (outcome !== "network-changed")
      throw new Error(
        failures.length
          ? `module loads failed: ${describeModuleFailures(failures)}`
          : "the renderer did not load, and no module load failed",
      );
  }
  throw new Error(
    `All ${DIRECT_LOAD_ATTEMPTS} loads lost module requests to ${NETWORK_CHANGED}: host network interfaces kept changing (flake 2340)`,
  );
}

/** What a module fetch needs from the outside; tests pass their own `fetch`. */
export interface ModuleFetchOptions {
  /** How long one fetch may take; 0 is no limit. */
  timeout?: number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const MODULE_FETCH_TIMEOUT_MS = 30_000;
const MODULE_FETCH_ATTEMPTS = 3;

/**
 * Fetches modules with this process's own `fetch`, which no host network change
 * aborts. Not with `route.fetch()`: opening the graph designer loads over 600
 * modules, and that call, reading its body and `route.fulfill()` are three
 * recorded Playwright steps for each. That bookkeeping kept the one test process
 * busy for most of a load, so on a busy host a view that Chromium loads in 3 s
 * took 12 to 16 s, and in one run more than 30 s (flake 10725).
 */
export function moduleFetcher(
  context: Pick<BrowserContext, "cookies">,
  { timeout = MODULE_FETCH_TIMEOUT_MS, fetch: send = fetch }: ModuleFetchOptions = {},
): (request: Pick<Request, "url" | "headers">) => Promise<CachedModule> {
  // The gateway serves modules only to a signed-in browser, and Playwright leaves
  // the cookie out of `request.headers()`. It is read once for each origin, and
  // again when a module is refused: a case can sign in again.
  const cookies = new Map<string, Promise<string>>();
  const cookieFor = (url: string, renew: boolean): Promise<string> => {
    const { origin } = new URL(url);
    let cookie = renew ? undefined : cookies.get(origin);
    if (!cookie) {
      cookie = context
        .cookies(url)
        .then((list) => list.map(({ name, value }) => `${name}=${value}`).join("; "));
      cookies.set(origin, cookie);
    }
    return cookie;
  };
  const load = async (request: Pick<Request, "url" | "headers">, renew: boolean) => {
    const cookie = await cookieFor(request.url(), renew);
    for (let attempt = 1; ; attempt += 1) {
      const signal = timeout > 0 ? AbortSignal.timeout(timeout) : undefined;
      try {
        const response = await send(request.url(), {
          headers: { ...request.headers(), ...(cookie ? { cookie } : {}) },
          ...(signal ? { signal } : {}),
        });
        return {
          status: response.status,
          headers: decodedBodyHeaders(Object.fromEntries(response.headers)),
          body: Buffer.from(await response.arrayBuffer()),
        };
      } catch (error) {
        // A kept-alive connection the server has just closed.
        if (attempt >= MODULE_FETCH_ATTEMPTS || signal?.aborted) throw error;
      }
    }
  };
  return async (request) => {
    const module = await load(request, false);
    return module.status === 401 ? load(request, true) : module;
  };
}

/**
 * Routes a context's loopback scripts and styles through {@link moduleFetcher},
 * retries its pages' navigations that a network change aborted, and dismisses
 * the Docker startup dialog on its pages. The default context already has this;
 * call it for every context a case creates for a second client. One fetch may
 * take 30 seconds unless the caller supplies another limit.
 */
export async function fetchModulesOutsideChromium(
  context: BrowserContext,
  options: ModuleFetchOptions = {},
): Promise<void> {
  dismissDockerDialogs(context);
  await observeCommandInvokes(context);
  context.on("page", (page) => retryNavigationsOnNetworkChange(page));
  const cache = new ModuleCache();
  const fetchModule = moduleFetcher(context, options);
  await context.route(MODULE_ROUTE_URL, async (route) => {
    const request = route.request();
    if (!isModuleLoad(request)) return route.fallback();
    try {
      let module = cache.get(request.url());
      if (!module) {
        module = await fetchModule(request);
        cache.set(request.url(), module);
      }
      await route.fulfill(module);
    } catch {
      // The page navigated away or closed while this module was on its way.
      await route.abort().catch(() => undefined);
    }
  });
}
