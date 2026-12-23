import type { KeepAwakeApi } from "@orkestrator/protocol/keep-awake";

/** The desktop app's keep-awake switch; absent in a browser tab, on a phone and in an older shell. */
export function keepAwakeApi(): KeepAwakeApi | undefined {
  return window.orkestrator?.keepAwake;
}
