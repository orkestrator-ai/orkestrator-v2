export interface FocusedVisitRead {
  command:
    | "open_environment"
    | "get_native_agent_transcript_update"
    | "get_native_agent_session_state_update"
    | "get_native_agent_live_update";
  startedAt: number;
  establishedAt?: number;
}

/** Opt-in browser timing probe. The harness installs it for one fixture tab only. */
export type FocusedVisitEvent =
  | { kind: "layout"; source: "prefetch" | "direct"; startedAt: number; answeredAt: number }
  | { kind: "ensure" | "adopt"; startedAt: number; answeredAt: number }
  | (FocusedVisitRead & { kind: "state"; projectionAt?: number })
  | (FocusedVisitRead & { kind: "projection"; acceptedAt: number })
  /** `failed`: the pane shows its connection failure, which also has a composer. */
  | { kind: "connection"; connected: boolean; failed: boolean };

declare global {
  interface Window {
    __focusedVisitTrace?: {
      environmentId: string;
      tabId: string;
      record: (event: FocusedVisitEvent) => void;
      // Used only for joining the renderer's cached projection. The id is never recorded.
      projection?: { sessionId: string; acceptedAt: number };
      layoutReads: WeakMap<object, { startedAt: number; answeredAt: number }>;
    };
  }
}

export function focusedVisitTrace(environmentId: string, tabId?: string) {
  const trace = globalThis.window?.__focusedVisitTrace;
  if (trace?.environmentId === environmentId && (tabId === undefined || tabId === trace.tabId)) {
    return trace;
  }
}
