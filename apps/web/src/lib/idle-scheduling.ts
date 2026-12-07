/**
 * Idle-time scheduling shared by work that should run after input and
 * rendering: `requestIdleCallback` where the browser has it, otherwise one
 * frame-sized pause per slice (WebKit has no idle callbacks).
 */
export interface IdleDeadlineLike {
  didTimeout: boolean;
  timeRemaining(): number;
}

export interface IdleScheduling {
  request(callback: (deadline: IdleDeadlineLike) => void, timeoutMs: number): unknown;
  cancel(handle: unknown): void;
}

export function defaultIdleScheduling(): IdleScheduling {
  const scope = globalThis as typeof globalThis & {
    requestIdleCallback?: (
      callback: (deadline: IdleDeadlineLike) => void,
      options?: { timeout: number },
    ) => number;
    cancelIdleCallback?: (handle: number) => void;
  };
  if (typeof scope.requestIdleCallback === "function") {
    return {
      request: (callback, timeoutMs) =>
        scope.requestIdleCallback!(callback, { timeout: timeoutMs }),
      cancel: (handle) => scope.cancelIdleCallback?.(handle as number),
    };
  }
  // WebKit has no idle callbacks: one slice per frame-sized pause instead.
  return {
    request: (callback) =>
      setTimeout(() => callback({ didTimeout: true, timeRemaining: () => 0 }), 16),
    cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}
