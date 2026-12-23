/**
 * The desktop app's keep-awake switch, as its windows see it
 * (docs/architecture/keep-awake.md). Types and channel names only: the preload
 * imports this, so it must stay free of Node APIs.
 */
export const KEEP_AWAKE_CHANNELS = {
  get: "orkestrator:keep-awake:get",
  set: "orkestrator:keep-awake:set",
  /** Main to every window: the switch changed. */
  changed: "orkestrator:keep-awake:changed",
} as const;

/**
 * Why the switch is off although it was asked to be on: the system refused, or
 * (Linux) this desktop runs no service that takes such a request, or whether
 * it runs one could not be found out.
 */
export type KeepAwakeFailure = "refused" | "no-service" | "unknown-service";

export interface KeepAwakeState {
  /** Whether this computer is being kept awake now. */
  enabled: boolean;
  /**
   * Set only in the answer to a request that could not be met: turning it on,
   * or (once, to the first window that asks) restoring it as the app started.
   */
  failure?: KeepAwakeFailure;
  /**
   * Set only in the answer to a request whose outcome could not be saved:
   * `enabled` holds now, but the next start uses the choice saved before it.
   */
  unsaved?: true;
}

/** `window.orkestrator.keepAwake`; absent outside the desktop app. */
export interface KeepAwakeApi {
  get(): Promise<KeepAwakeState>;
  set(enabled: boolean): Promise<KeepAwakeState>;
  /** Every change, whichever window made it. Returns its stop. */
  onChange(listener: (enabled: boolean) => void): () => void;
}
