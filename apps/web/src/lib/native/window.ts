import type { KeepAwakeApi } from "@orkestrator/protocol/keep-awake";

/** The desktop app's host API; absent in a browser tab. */
const desktopApi = () => window.orkestrator;

export function getCurrentWindow() {
  return {
    startDragging(): Promise<void> {
      return desktopApi()?.window.startDragging() ?? Promise.resolve();
    },
    setZoomFactor(factor: number): Promise<boolean> {
      return desktopApi()?.window.setZoomFactor?.(factor) ?? Promise.resolve(false);
    },
  };
}

/**
 * Captures this desktop window as a base64 PNG (the same capture Report a
 * bug uses), or `null` in a client that cannot capture its own window, such
 * as a browser tab.
 */
export function windowCapture(): (() => Promise<string>) | null {
  const capturer = desktopApi()?.bugReport;
  return capturer ? () => capturer.captureWindow() : null;
}

/** The desktop app's attention calls; each is absent in a browser tab and in an older shell. */
export function windowAttention() {
  const host = desktopApi()?.window;
  return {
    report: host?.reportAttention,
    claimNotification: host?.claimNotification,
    shareDecisions: host?.shareAttentionDecisions,
    onDecisions: host?.onAttentionDecisions,
  };
}

/** The desktop app's keep-awake switch; absent in a browser tab, on a phone and in an older shell. */
export function windowKeepAwake(): KeepAwakeApi | undefined {
  return desktopApi()?.keepAwake;
}
