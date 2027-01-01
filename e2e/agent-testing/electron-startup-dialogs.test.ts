import { expect, test } from "bun:test";
import type { ElectronApplication, Page } from "playwright";
import { dismissStartupDialogs, waitForGitHubCliDialog } from "./electron-startup-dialogs";

type Handler = (locator: unknown) => Promise<unknown>;

/** A page that records its locator handlers by the button name they match. */
function fakeApp() {
  const handlers = new Map<string, Handler>();
  const loads: Array<() => void> = [];
  const waits: unknown[] = [];
  const page = {
    on: (event: string, listener: () => void) => {
      if (event === "domcontentloaded") loads.push(listener);
    },
    waitForFunction: async (_fn: unknown, name: unknown) => {
      waits.push(name);
      throw new Error("page.waitForFunction: Timeout exceeded");
    },
    getByRole: (_role: string, { name }: { name: string }) => ({ name }),
    addLocatorHandler: async (locator: { name: string }, handler: Handler) => {
      handlers.set(locator.name, handler);
    },
  };
  const app = { windows: () => [page], on: () => undefined };
  return {
    app: app as unknown as ElectronApplication,
    page: page as unknown as Page,
    handlers,
    waits,
    load: () => {
      for (const listener of loads) listener();
    },
  };
}

test("a startup button that leaves the page under the click does not fail the action that found it", async () => {
  const { app, handlers } = fakeApp();
  dismissStartupDialogs(app);
  const handler = handlers.get("Continue without GitHub CLI")!;
  expect(handler).toBeDefined();
  const timeouts: Array<number | undefined> = [];
  // As Playwright's click does when its target is gone: it waits out its timeout and throws.
  const gone = async (options?: { timeout?: number }) => {
    timeouts.push(options?.timeout);
    throw new Error("locator: Timeout exceeded");
  };
  const vanished = {
    click: gone,
    dispatchEvent: (_type: string, _init: unknown, options?: { timeout?: number }) => gone(options),
  };
  await expect(handler(vanished)).resolves.toBeUndefined();
  expect(timeouts).toEqual([5_000, 1_000]);
});

test("a startup button another modal covers is dismissed without the pointer", async () => {
  const { app, handlers } = fakeApp();
  dismissStartupDialogs(app);
  const events: string[] = [];
  await handlers.get("Continue without GitHub CLI")!({
    click: async () => {
      throw new Error("locator.click: another element intercepts pointer events");
    },
    dispatchEvent: async (type: string) => {
      events.push(type);
    },
  });
  expect(events).toEqual(["click"]);
});

test("a startup button that is still there is clicked", async () => {
  const { app, handlers } = fakeApp();
  dismissStartupDialogs(app);
  let clicks = 0;
  await handlers.get("Continue without Docker")!({
    click: async () => {
      clicks += 1;
    },
  });
  expect(clicks).toBe(1);
});

test("reachability warning closes through its own Close button", async () => {
  const { app, handlers } = fakeApp();
  dismissStartupDialogs(app);
  const handler = handlers.get("Docker containers can't reach Orkestrator");
  expect(handler).toBeDefined();
  const actions: string[] = [];
  await handler!({
    getByRole: (role: string, options: { name: string; exact: boolean }) => {
      actions.push(`${role}:${options.name}:${options.exact}`);
      return {
        last: () => ({
          click: async () => {
            actions.push("click");
          },
        }),
      };
    },
  });
  expect(actions).toEqual(["button:Close:true", "click"]);
});

test("the GitHub CLI dialog is waited for once per page load", async () => {
  const { app, page, handlers, waits, load } = fakeApp();
  dismissStartupDialogs(app);
  const button = "Continue without GitHub CLI";
  // A dialog that never opens ends the wait without failing the spec.
  await waitForGitHubCliDialog(page);
  expect(waits).toEqual([button]);
  await handlers.get(button)!({ click: async () => undefined });
  await waitForGitHubCliDialog(page);
  expect(waits).toEqual([button]);
  load();
  await waitForGitHubCliDialog(page);
  expect(waits).toEqual([button, button]);
});

test("a click that did not land leaves the GitHub CLI dialog to be waited for", async () => {
  const { app, page, handlers, waits } = fakeApp();
  dismissStartupDialogs(app);
  const gone = async () => {
    throw new Error("locator: Timeout exceeded");
  };
  await handlers.get("Continue without GitHub CLI")!({ click: gone, dispatchEvent: gone });
  await waitForGitHubCliDialog(page);
  expect(waits).toHaveLength(1);
});
