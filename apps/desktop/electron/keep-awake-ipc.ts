/** The keep-awake switch's preload API and its handlers, kept together so they agree. */
import { KEEP_AWAKE_CHANNELS, type KeepAwakeApi } from "@orkestrator/protocol/keep-awake";
import type { KeepAwake } from "./keep-awake.js";
import type { IpcRendererLike } from "./preload-api.js";

export function createKeepAwakeApi(
  ipcRenderer: Pick<IpcRendererLike, "invoke" | "on">,
): KeepAwakeApi {
  const listeners = new Set<(enabled: boolean) => void>();
  ipcRenderer.on(KEEP_AWAKE_CHANNELS.changed, (_event, enabled: unknown) => {
    for (const listener of listeners) listener(enabled === true);
  });
  return {
    get: () => ipcRenderer.invoke(KEEP_AWAKE_CHANNELS.get),
    set: (enabled) => ipcRenderer.invoke(KEEP_AWAKE_CHANNELS.set, enabled),
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

type Handle = (
  channel: string,
  handler: (event: { sender?: { id: number } }, ...args: unknown[]) => unknown,
) => void;

export function registerKeepAwakeHandlers(
  handle: Handle,
  keepAwake: Pick<KeepAwake, "get" | "set">,
): void {
  handle(KEEP_AWAKE_CHANNELS.get, () => keepAwake.get());
  handle(KEEP_AWAKE_CHANNELS.set, (_event, enabled) => keepAwake.set(enabled));
}
