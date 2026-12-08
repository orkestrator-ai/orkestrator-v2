import { describe, expect, test } from "bun:test";
import {
  createTerminalWebglRenderer,
  TERMINAL_RENDERER_STORAGE_KEY,
  terminalWebglRequested,
  type WebglAddonLike,
  type WebglTerminalLike,
} from "./terminal-webgl-renderer";

/** A fake add-on class that records its instances and can lose its context. */
function fakeAddons(options: { failOnLoad?: boolean } = {}) {
  const instances: FakeAddon[] = [];
  class FakeAddon implements WebglAddonLike {
    disposed = false;
    loss: (() => void) | null = null;
    constructor() {
      instances.push(this);
    }
    onContextLoss(listener: () => void) {
      this.loss = listener;
      return { dispose: () => (this.loss = null) };
    }
    dispose() {
      this.disposed = true;
    }
    loseContext() {
      this.loss?.();
    }
  }
  const terminal = (name: string) => {
    const loaded: WebglAddonLike[] = [];
    const refreshed: Array<[number, number]> = [];
    const value: WebglTerminalLike & { name: string } = {
      name,
      element: {} as HTMLElement,
      rows: 24,
      loadAddon(addon) {
        if (options.failOnLoad) throw new Error("WebGL2 not supported");
        loaded.push(addon);
      },
      refresh(start, end) {
        refreshed.push([start, end]);
      },
    };
    return { terminal: value, loaded, refreshed };
  };
  return { FakeAddon, instances, terminal };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createTerminalWebglRenderer", () => {
  test("the claimed terminal draws with WebGL until it is released", async () => {
    const { FakeAddon, instances, terminal } = fakeAddons();
    const renderer = createTerminalWebglRenderer(async () => FakeAddon);
    const first = terminal("first");
    const release = renderer.claim(first.terminal);
    await settle();
    expect(first.loaded).toHaveLength(1);
    expect(renderer.metrics).toMatchObject({ attached: 1, active: 1 });
    release();
    expect(instances[0]!.disposed).toBe(true);
    // Disposing the add-on restores xterm's DOM renderer; the rows are redrawn.
    expect(first.refreshed).toEqual([[0, 23]]);
    expect(renderer.metrics).toMatchObject({ released: 1, active: 0 });
  });

  test("only one terminal in the page holds a context", async () => {
    const { FakeAddon, instances, terminal } = fakeAddons();
    const renderer = createTerminalWebglRenderer(async () => FakeAddon);
    const first = terminal("first");
    const second = terminal("second");
    const releaseFirst = renderer.claim(first.terminal);
    await settle();
    renderer.claim(second.terminal);
    // The previous owner lets go before the next context is created.
    expect(instances[0]!.disposed).toBe(true);
    await settle();
    expect(second.loaded).toHaveLength(1);
    expect(instances.filter((addon) => !addon.disposed)).toHaveLength(1);
    expect(renderer.metrics.active).toBe(1);
    // A stale release from the earlier owner does not touch the new one.
    releaseFirst();
    expect(instances[1]!.disposed).toBe(false);
  });

  test("a lost context falls back to the DOM renderer and redraws the same buffer", async () => {
    const { FakeAddon, instances, terminal } = fakeAddons();
    const renderer = createTerminalWebglRenderer(async () => FakeAddon);
    const shown = terminal("shown");
    const release = renderer.claim(shown.terminal);
    await settle();
    instances[0]!.loseContext();
    expect(instances[0]!.disposed).toBe(true);
    expect(shown.refreshed).toEqual([[0, 23]]);
    expect(renderer.metrics).toMatchObject({ contextLosses: 1, active: 0, unavailable: false });
    // No retry until the terminal is released and claimed again.
    release();
    expect(instances).toHaveLength(1);
    renderer.claim(shown.terminal);
    await settle();
    expect(instances).toHaveLength(2);
    expect(renderer.metrics.active).toBe(1);
  });

  test("a browser without WebGL2 keeps the DOM renderer for the rest of the page", async () => {
    const { FakeAddon, instances, terminal } = fakeAddons({ failOnLoad: true });
    const renderer = createTerminalWebglRenderer(async () => FakeAddon);
    const shown = terminal("shown");
    renderer.claim(shown.terminal);
    await settle();
    expect(instances[0]!.disposed).toBe(true);
    expect(renderer.metrics).toMatchObject({ unavailable: true, active: 0, attached: 0 });
    renderer.claim(terminal("other").terminal);
    await settle();
    expect(instances).toHaveLength(1);
  });

  test("a failed chunk load turns the experiment off without throwing", async () => {
    const { terminal } = fakeAddons();
    const renderer = createTerminalWebglRenderer(async () => {
      throw new Error("chunk failed");
    });
    renderer.claim(terminal("shown").terminal);
    await settle();
    expect(renderer.metrics).toMatchObject({ unavailable: true, active: 0 });
  });

  test("a release before the add-on loads never attaches it", async () => {
    const { FakeAddon, instances, terminal } = fakeAddons();
    const renderer = createTerminalWebglRenderer(async () => FakeAddon);
    const shown = terminal("shown");
    const release = renderer.claim(shown.terminal);
    release();
    await settle();
    expect(instances).toHaveLength(0);
    expect(shown.loaded).toHaveLength(0);
    expect(renderer.metrics.active).toBe(0);
  });

  test("a terminal that is not opened yet is left alone", async () => {
    const { FakeAddon, instances, terminal } = fakeAddons();
    const renderer = createTerminalWebglRenderer(async () => FakeAddon);
    const unopened = terminal("unopened");
    Object.assign(unopened.terminal, { element: undefined });
    renderer.claim(unopened.terminal);
    await settle();
    expect(instances).toHaveLength(0);
  });

  test("dispose releases the context and refuses later claims", async () => {
    const { FakeAddon, instances, terminal } = fakeAddons();
    const renderer = createTerminalWebglRenderer(async () => FakeAddon);
    renderer.claim(terminal("shown").terminal);
    await settle();
    renderer.dispose();
    expect(instances[0]!.disposed).toBe(true);
    renderer.claim(terminal("later").terminal);
    await settle();
    expect(instances).toHaveLength(1);
  });
});

describe("terminalWebglRequested", () => {
  test("is on only when the switch says webgl", () => {
    try {
      expect(terminalWebglRequested()).toBe(false);
      localStorage.setItem(TERMINAL_RENDERER_STORAGE_KEY, "webgl");
      expect(terminalWebglRequested()).toBe(true);
      localStorage.setItem(TERMINAL_RENDERER_STORAGE_KEY, "dom");
      expect(terminalWebglRequested()).toBe(false);
    } finally {
      localStorage.removeItem(TERMINAL_RENDERER_STORAGE_KEY);
    }
  });
});
