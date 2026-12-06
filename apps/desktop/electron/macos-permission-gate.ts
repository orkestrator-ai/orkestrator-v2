import type { MacOsPermissionsStatus } from "@orkestrator/protocol/macos-permissions";

/**
 * How long the launch permission probe may run before the explanatory splash
 * is created. With every permission granted the probe reads ten directories in
 * a few milliseconds; a probe still running after this is almost always
 * waiting on a macOS privacy prompt, which is what the splash explains.
 */
export const PERMISSION_SPLASH_DELAY_MS = 300;

const PERMISSION_SPLASH_PAINT_TIMEOUT_MS = 2_000;
const PERMISSION_SPLASH_VISIBLE_MS = 300;

type Splash = { close(): void; isDestroyed(): boolean; firstPaint: Promise<boolean> };

export type MacOsPermissionGate = {
  /**
   * Settles once the probe has finished and any splash is closed. Rejects as
   * the probe does. The backend must not start before this settles.
   */
  readonly settled: Promise<void>;
  /** Startup is abandoned: close the splash (if any) and do not create one. */
  dispose(): void;
};

/**
 * Starts the macOS permission probe at once (efficiency plan item 3001,
 * finding D-3), so it runs alongside the toolchain check instead of after it,
 * and creates the splash only when it is useful: when the probe has not
 * settled within `delayMs` (a privacy prompt is open) or reports a missing
 * permission. With every permission granted no splash window is built.
 */
export function startMacOsPermissionGate(options: {
  probe(): Promise<MacOsPermissionsStatus>;
  createSplash(): Promise<Splash>;
  delayMs?: number;
  onSplashError?(error: unknown): void;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}): MacOsPermissionGate {
  const setTimer =
    options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer =
    options.clearTimer ??
    ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let splash: Promise<Splash | null> | null = null;
  let disposed = false;
  let cancelWait: (() => void) | undefined;
  const waitForSplash = (timeoutMs: number, paint?: Promise<boolean>) =>
    new Promise<boolean>((resolve) => {
      const finish = (painted: boolean) => {
        clearTimer(timer);
        cancelWait = undefined;
        resolve(painted);
      };
      const timer = setTimer(() => finish(false), timeoutMs);
      const cancel = () => finish(false);
      cancelWait = cancel;
      void paint?.then((painted) => {
        if (cancelWait === cancel) finish(painted);
      });
    });
  const closeSplash = async () => {
    const window = await splash;
    if (window && !window.isDestroyed()) window.close();
  };
  const showSplash = () => {
    if (splash || disposed) return splash;
    splash = options.createSplash().then(
      (window) => {
        // Disposed while it was loading: it is no longer wanted.
        if (disposed && !window.isDestroyed()) window.close();
        return window;
      },
      (error: unknown) => {
        options.onSplashError?.(error);
        return null;
      },
    );
    return splash;
  };
  const timer = setTimer(showSplash, options.delayMs ?? PERMISSION_SPLASH_DELAY_MS);
  const settled = (async () => {
    try {
      const status = await options.probe();
      if (status.missing.length > 0 && !disposed) {
        const window = await showSplash();
        if (
          window &&
          !disposed &&
          !window.isDestroyed() &&
          (await waitForSplash(PERMISSION_SPLASH_PAINT_TIMEOUT_MS, window.firstPaint)) &&
          !disposed &&
          !window.isDestroyed()
        ) {
          // Leave the explanation visible briefly after its first frame.
          await waitForSplash(PERMISSION_SPLASH_VISIBLE_MS);
        }
      }
    } finally {
      clearTimer(timer);
      await closeSplash();
    }
  })();
  // Startup awaits this only after the toolchain check; a probe that fails
  // first must not count as an unhandled rejection meanwhile.
  settled.catch(() => undefined);
  return {
    settled,
    dispose() {
      disposed = true;
      cancelWait?.();
      clearTimer(timer);
      void closeSplash();
    },
  };
}
