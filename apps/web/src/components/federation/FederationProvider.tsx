import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import {
  FALLBACK_MACHINE_COLOR,
  defaultMachineColor,
  type BackendProfile,
} from "@orkestrator/protocol/backend-profile";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { NodeSummary } from "@orkestrator/protocol/node-summaries";
import {
  getWorkspaceProfile,
  listenWorkspaceProfile,
  portalStore,
  type PortalState,
  type PortalStore,
} from "@/lib/portal/portal-store";

/**
 * The machine the window's workspace is on: the command node the client
 * connected to, or the node whose environment the user opened.
 */
export interface BoundMachine {
  /** Same as `backendId`: views key every machine by its node identity. */
  connectionId: string;
  backendId: BackendId;
  name: string;
  colorToken: string;
}

/**
 * What the provider supplies: the portal and the window's own machine. It
 * changes only when those do, never when a node's summary does; a consumer
 * of portal data selects the slice it shows ({@link usePortalState},
 * {@link usePortalNode}, {@link usePortalSelfId}), so a change to one node
 * re-renders only that node's readers (R-4 of the 2026-12-05 efficiency
 * review).
 */
export interface FederationScopeValue {
  /** The command node's view of its other nodes. */
  portal: PortalStore;
  bound: BoundMachine | null;
  /** This node commands at least one other node, so multi-machine views are shown. */
  enabled: boolean;
  /** This client can show other machines at all. */
  supported: boolean;
  kind: "desktop" | "browser" | "none";
  /** Name and colour of this window's own machine, for its rows' dots. */
  boundMachine: { name: string; colorToken: string } | null;
}

/**
 * The scope with the whole portal state. Reading it re-renders on every
 * change to any node; prefer {@link useFederationScope} and the selector hooks.
 */
export interface FederationContextValue extends FederationScopeValue {
  portalState: PortalState;
}

const FederationContext = createContext<FederationScopeValue | null>(null);

function clientKind(): FederationContextValue["kind"] {
  if (typeof window === "undefined") return "none";
  return window.orkestrator?.isolatedViewState ? "desktop" : "browser";
}

/**
 * Multi-machine views of the backend this client is connected to. That
 * backend is the command node: it keeps the registry, the connections and
 * the live read model. This provider only reads it, so web, iOS and the
 * desktop all see the same portal served by the same node.
 */
export function FederationProvider({ children }: { children: ReactNode }) {
  const [kind] = useState(clientKind);
  // Only what the scope is made of: a node's summary changing re-renders
  // its readers, not the provider.
  const boundId = useStore(portalStore.store, (state) => state.selfId);
  const hasNodes = useStore(portalStore.store, (state) => state.nodes.length > 0);
  const [profile, setProfile] = useState<BackendProfile | null>(null);

  useEffect(() => {
    if (kind === "none") return;
    return portalStore.start();
  }, [kind]);

  useEffect(() => {
    if (kind === "none") return;
    let active = true;
    let stop: (() => void) | null = null;
    void getWorkspaceProfile()
      .then((value) => {
        if (active) setProfile(value);
      })
      .catch(() => undefined);
    void listenWorkspaceProfile((next) => {
      setProfile((current) => (current && current.revision > next.revision ? current : next));
    }).then((unlisten) => {
      if (active) stop = unlisten;
      else unlisten();
    });
    return () => {
      active = false;
      stop?.();
    };
  }, [kind]);

  const value = useMemo<FederationScopeValue>(() => {
    const bound: BoundMachine | null = boundId
      ? {
          connectionId: boundId,
          backendId: boundId,
          name: profile?.displayName ?? "This machine",
          colorToken: profile?.colorToken ?? defaultMachineColor(boundId),
        }
      : null;
    return {
      portal: portalStore,
      bound,
      supported: kind !== "none",
      enabled: kind !== "none" && hasNodes,
      kind,
      boundMachine: bound
        ? { name: bound.name, colorToken: bound.colorToken ?? FALLBACK_MACHINE_COLOR }
        : null,
    };
  }, [boundId, hasNodes, kind, profile]);

  return <FederationContext.Provider value={value}>{children}</FederationContext.Provider>;
}

const INACTIVE_SCOPE: FederationScopeValue = {
  portal: portalStore,
  bound: null,
  enabled: false,
  supported: false,
  kind: "none",
  boundMachine: null,
};

/** The portal state outside a provider: what it held when the module loaded. */
const INACTIVE_STATE: PortalState = portalStore.getState();

/** The provider's scope: re-renders only when the window's machine or its portal changes. */
export function useFederationScope(): FederationScopeValue {
  return useContext(FederationContext) ?? INACTIVE_SCOPE;
}

/**
 * One slice of the portal state. The selector must return a held value
 * (a field, a node object) or a primitive, never a new object: a consumer
 * re-renders when the slice changes identity.
 */
export function usePortalState<T>(selector: (state: PortalState) => T): T {
  const active = useContext(FederationContext) !== null;
  const live = useStore(portalStore.store, selector);
  return active ? live : selector(INACTIVE_STATE);
}

/** The command node's identity, once known. */
export function usePortalSelfId(): BackendId | null {
  return usePortalState(selectSelfId);
}

/** Every other node's summary; changes whenever any node's does. */
export function usePortalNodes(): NodeSummary[] {
  return usePortalState(selectNodes);
}

/**
 * One node's summary. The store keeps a node's object while its content is
 * unchanged, so this re-renders only when that node changes.
 */
export function usePortalNode(nodeId: string | null | undefined): NodeSummary | null {
  return usePortalState((state) =>
    nodeId ? (state.nodes.find((node) => node.nodeId === nodeId) ?? null) : null,
  );
}

const selectSelfId = (state: PortalState) => state.selfId;
const selectNodes = (state: PortalState) => state.nodes;
const selectWhole = (state: PortalState) => state;

/**
 * The scope with the whole portal state, for a consumer that genuinely uses
 * all of it: it re-renders on every change to any node.
 */
export function useFederation(): FederationContextValue {
  const scope = useFederationScope();
  const portalState = usePortalState(selectWhole);
  return useMemo(() => ({ ...scope, portalState }), [scope, portalState]);
}
