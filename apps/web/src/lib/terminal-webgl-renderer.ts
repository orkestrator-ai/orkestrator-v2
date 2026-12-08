/**
 * The WebGL renderer experiment (ui-performance 3004, IN-3).
 *
 * xterm.js draws with its DOM renderer. With the local-storage key
 * {@link TERMINAL_RENDERER_STORAGE_KEY} set to `webgl` before a terminal
 * mounts, the visible, focused terminal draws with `@xterm/addon-webgl`
 * instead, and every other terminal keeps the DOM renderer. At most one WebGL
 * context exists in the page: a new owner releases the previous one first.
 *
 * The renderer is presentation only. The buffer, the parser, selection, links
 * and the serialize add-on live in xterm's core, so switching renderers never
 * touches terminal output or snapshot recovery. A lost context disposes the
 * add-on, which restores the DOM renderer and redraws from the same buffer;
 * that terminal tries WebGL again only after it is released and claimed again
 * (the next focus change), so a broken GPU cannot cause a loop. A browser
 * that cannot create a WebGL2 context, or a failed chunk load, turns the
 * experiment off for the page.
 */
import { createLogger, formatLogError } from "@/lib/logger";

const log = createLogger("terminal");

export const TERMINAL_RENDERER_STORAGE_KEY = "orkestrator-terminal-renderer";

/** Whether the WebGL renderer was asked for (read when a terminal mounts). */
export function terminalWebglRequested(): boolean {
  try {
    return globalThis.localStorage?.getItem(TERMINAL_RENDERER_STORAGE_KEY) === "webgl";
  } catch {
    return false;
  }
}

interface DisposableLike {
  dispose(): void;
}

/** The part of `WebglAddon` this module uses. */
export interface WebglAddonLike extends DisposableLike {
  onContextLoss(listener: () => void): DisposableLike;
}

/** The part of xterm's `Terminal` this module uses. */
export interface WebglTerminalLike {
  readonly element: HTMLElement | undefined;
  readonly rows: number;
  loadAddon(addon: WebglAddonLike): void;
  refresh(start: number, end: number): void;
}

export type LoadWebglAddon = () => Promise<new () => WebglAddonLike>;

export interface TerminalWebglRendererMetrics {
  /** Add-ons attached since the page loaded. */
  attached: number;
  /** Add-ons released because their terminal lost focus or visibility. */
  released: number;
  /** Contexts the browser took away. */
  contextLosses: number;
  /** 1 while a terminal draws with WebGL, otherwise 0. */
  active: number;
  /** Set once WebGL could not be used at all in this page. */
  unavailable: boolean;
}

export interface TerminalWebglRenderer {
  /**
   * Draws `terminal` with WebGL until the returned release is called, after
   * releasing any other terminal's context.
   */
  claim(terminal: WebglTerminalLike): () => void;
  readonly metrics: TerminalWebglRendererMetrics;
  dispose(): void;
}

const loadXtermWebglAddon: LoadWebglAddon = async () => {
  const module = await import("@xterm/addon-webgl");
  return module.WebglAddon as unknown as new () => WebglAddonLike;
};

function redraw(terminal: WebglTerminalLike): void {
  try {
    terminal.refresh(0, Math.max(0, terminal.rows - 1));
  } catch {
    // A terminal disposed in the meantime has nothing to redraw.
  }
}

export function createTerminalWebglRenderer(
  loadAddon: LoadWebglAddon = loadXtermWebglAddon,
): TerminalWebglRenderer {
  const metrics: TerminalWebglRendererMetrics = {
    attached: 0,
    released: 0,
    contextLosses: 0,
    active: 0,
    unavailable: false,
  };
  let addonClass: Promise<(new () => WebglAddonLike) | null> | null = null;
  let current: {
    terminal: WebglTerminalLike;
    addon: WebglAddonLike | null;
    lossListener: DisposableLike | null;
  } | null = null;
  let disposed = false;

  const loadClass = () => {
    addonClass ??= loadAddon().catch((error: unknown) => {
      metrics.unavailable = true;
      log.warn("renderer.webgl-unavailable", { reason: "load", error: formatLogError(error) });
      return null;
    });
    return addonClass;
  };

  /** Drops the current owner's context; xterm falls back to its DOM renderer. */
  const detach = (reason: "released" | "lost") => {
    const owner = current;
    current = null;
    if (!owner?.addon) return;
    owner.lossListener?.dispose();
    metrics.active = 0;
    if (reason === "lost") metrics.contextLosses += 1;
    else metrics.released += 1;
    try {
      owner.addon.dispose();
    } catch (error) {
      log.warn("renderer.webgl-dispose-failed", { error: formatLogError(error) });
    }
    redraw(owner.terminal);
  };

  const attach = (owner: NonNullable<typeof current>, Addon: new () => WebglAddonLike) => {
    if (disposed || current !== owner || !owner.terminal.element) return;
    let addon: WebglAddonLike | null = null;
    try {
      addon = new Addon();
      owner.lossListener = addon.onContextLoss(() => {
        if (current !== owner) return;
        log.warn("renderer.webgl-context-lost", {});
        detach("lost");
      });
      owner.terminal.loadAddon(addon);
    } catch (error) {
      // No WebGL2 context: keep the DOM renderer for the rest of the page.
      owner.lossListener?.dispose();
      owner.lossListener = null;
      try {
        addon?.dispose();
      } catch {
        // Nothing was attached.
      }
      metrics.unavailable = true;
      current = null;
      log.warn("renderer.webgl-unavailable", { reason: "context", error: formatLogError(error) });
      redraw(owner.terminal);
      return;
    }
    owner.addon = addon;
    metrics.attached += 1;
    metrics.active = 1;
  };

  return {
    metrics,
    claim(terminal) {
      if (disposed || metrics.unavailable) return () => {};
      if (current?.terminal === terminal) {
        // Already the owner (a re-render); the earlier claim's release is stale.
        const owner = current;
        return () => {
          if (current === owner) detach("released");
        };
      }
      detach("released");
      const owner: NonNullable<typeof current> = { terminal, addon: null, lossListener: null };
      current = owner;
      void loadClass().then((Addon) => {
        if (Addon) attach(owner, Addon);
        else if (current === owner) current = null;
      });
      return () => {
        if (current === owner) detach("released");
      };
    },
    dispose() {
      detach("released");
      disposed = true;
    },
  };
}

let pageRenderer: TerminalWebglRenderer | null = null;

/** The page's renderer switch: one WebGL context for the whole page. */
export function terminalWebglRenderer(): TerminalWebglRenderer {
  pageRenderer ??= createTerminalWebglRenderer();
  return pageRenderer;
}

export function disposeTerminalWebglRenderer(): void {
  pageRenderer?.dispose();
  pageRenderer = null;
}
