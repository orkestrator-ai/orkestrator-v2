/**
 * Which machine Settings acts on.
 *
 * Every machine keeps its own settings, agent logins and tools, and the
 * Settings window belongs to the command node. Its header lists the machines
 * (`SettingsMachineStrip`); the choice defaults to the machine on screen.
 * `null` is the command node itself, reached through the portal transport;
 * another machine is reached through it (`invoke_on_node`).
 */
import { createContext, useContext, useMemo } from "react";
import { create } from "zustand";
import { FALLBACK_MACHINE_COLOR } from "@orkestrator/protocol/backend-profile";
import {
  useFederationScope,
  usePortalSelfId,
  usePortalState,
  type BoundMachine,
} from "@/components/federation/FederationProvider";
import { inMachineOrder } from "@/lib/federation/sidebar-layout";
import { usePortalMachineOrder } from "@/lib/portal/portal-layout";
import { portalStore, type PortalState } from "@/lib/portal/portal-store";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";

interface AccountMachineState {
  /** A node chosen for this Settings visit; `undefined` follows the machine on screen. */
  chosen: string | null | undefined;
  explicitTarget: boolean;
  choose: (nodeId: string | null | undefined, explicitTarget?: boolean) => void;
}

export const useAccountMachineStore = create<AccountMachineState>()((set) => ({
  chosen: undefined,
  explicitTarget: false,
  choose: (chosen, explicitTarget = false) => set({ chosen, explicitTarget }),
}));

export interface AccountMachineValue {
  /** `null` is the command node; `undefined` follows the current view outside Settings. */
  machine: string | null | undefined;
  /** The machine's name, when this client can show more than one machine. */
  name: string | null;
}

const AccountMachineContext = createContext<AccountMachineValue>({
  machine: undefined,
  name: null,
});

/** Point the settings sections inside at one machine. */
export const AccountMachineProvider = AccountMachineContext.Provider;

export function useAccountMachine(): AccountMachineValue {
  return useContext(AccountMachineContext);
}

/** Whether `machine` is this window's own backend rather than another machine. */
export function isWindowMachine(machine: string | null | undefined): boolean {
  if (machine === undefined) return true;
  return machine === null || machine === portalStore.getState().selfId;
}

export interface AccountMachineOption {
  /** `null` is the command node. */
  nodeId: string | null;
  name: string;
  colorToken: string;
  connected: boolean;
}

/** Keep the picker snapshot stable when only a node's project or environment rows change. */
function machineOptionsSelector(bound: BoundMachine | null, enabled: boolean) {
  let lastNodes: PortalState["nodes"] | undefined;
  let lastSelfId: PortalState["selfId"] | undefined;
  let options: AccountMachineOption[] = [];
  return ({ selfId, nodes }: PortalState) => {
    if (!enabled || (nodes === lastNodes && selfId === lastSelfId)) return options;
    lastNodes = nodes;
    lastSelfId = selfId;
    const boundOption = bound && {
      nodeId: bound.backendId === selfId ? null : bound.backendId,
      name: bound.name,
      colorToken: bound.colorToken,
      connected: true,
    };
    const next = nodes.map(({ nodeId, view }) => {
      if (boundOption && nodeId === bound?.backendId) return boundOption;
      return {
        nodeId: nodeId === selfId ? null : nodeId,
        name: view.displayName,
        colorToken: view.colorToken ?? FALLBACK_MACHINE_COLOR,
        connected: view.connection.state === "connected" || view.connection.state === "degraded",
      };
    });
    if (boundOption && !nodes.some((node) => node.nodeId === bound?.backendId)) {
      next.push(boundOption);
    }
    // The stored order extends the registry order, which leads with self.
    const selfIndex = next.findIndex((option) => option.nodeId === null);
    if (selfIndex > 0) next.unshift(next.splice(selfIndex, 1)[0]!);
    if (
      next.length !== options.length ||
      next.some((option, index) => {
        const previous = options[index]!;
        return (
          option.nodeId !== previous.nodeId ||
          option.name !== previous.name ||
          option.colorToken !== previous.colorToken ||
          option.connected !== previous.connected
        );
      })
    ) {
      options = next;
    }
    return options;
  };
}

/** The machine Settings acts on, resolved against the machines the portal knows. */
export function useResolvedAccountMachine(): {
  /** `null` is the command node. */
  machine: string | null;
  name: string | null;
  /** Every machine, the command node first; empty while there is only one. */
  options: AccountMachineOption[];
} {
  const { bound, enabled } = useFederationScope();
  const commandNodeId = usePortalSelfId();
  const selectOptions = useMemo(() => machineOptionsSelector(bound, enabled), [bound, enabled]);
  const registryOptions = usePortalState(selectOptions);
  const machineOrder = usePortalMachineOrder();
  const options = useMemo(
    () =>
      inMachineOrder(
        registryOptions,
        (option) => option.nodeId ?? commandNodeId!,
        machineOrder,
        commandNodeId,
      ),
    [registryOptions, machineOrder, commandNodeId],
  );
  const chosen = useAccountMachineStore((state) => state.chosen);
  const explicitTarget = useAccountMachineStore((state) => state.explicitTarget);
  const onScreen = useRemoteWorkspaceStore((state) => state.active?.nodeId ?? null);
  return useMemo(() => {
    if (!enabled || options.length < 2) {
      return { machine: explicitTarget ? (chosen ?? null) : null, name: null, options: [] };
    }
    const wanted = chosen !== undefined ? chosen : onScreen === commandNodeId ? null : onScreen;
    const selected = options.find((option) => option.nodeId === wanted);
    return {
      machine: explicitTarget && chosen !== undefined ? chosen : (selected?.nodeId ?? null),
      name: selected?.name ?? null,
      options,
    };
  }, [chosen, commandNodeId, enabled, explicitTarget, options, onScreen]);
}
