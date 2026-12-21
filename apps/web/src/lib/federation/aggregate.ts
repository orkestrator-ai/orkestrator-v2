/**
 * Presentation projections over several machines' summaries.
 *
 * Everything here is a view: filtering and sorting never merge records,
 * change ownership or touch workflow state. Projects with the same name on
 * two machines stay two project instances (`sidebar-layout.ts` orders the
 * merged lists). Global activity order is a presentation sort over
 * backend-reported timestamps from different clocks, with backend and
 * resource IDs as the final tie-breakers.
 */

import type { ConnectionTransportState } from "@orkestrator/protocol/connections";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { AgentActivityState } from "@orkestrator/protocol/agent-activity";
import type { MachineRelease } from "@orkestrator/protocol/fleet-currency";
import type { ActivitySortOrder } from "@/stores/uiStore";
import { compareActivity, type ActivitySortKey } from "@/lib/activity-order";
import type { FederatedEnvironment, FederatedProject, SummaryFreshness } from "./summaries";

import { shownMachineIds } from "@orkestrator/protocol/portal-layout";
export { shownMachineIds };

export interface MachineView {
  connectionId: string;
  backendId: BackendId;
  name: string;
  /** Canonical backend profile colour token (or a labelled fallback). */
  colorToken: string;
  /** This window's own machine (its full workspace lives in the window's command scope). */
  bound: boolean;
  freshness: SummaryFreshness;
  transport: ConnectionTransportState;
  transportDetail?: string;
  projects: readonly FederatedProject[];
  environmentsByProject: ReadonlyMap<string, readonly FederatedEnvironment[]>;
  truncated: boolean;
  /** The bound scope has authoritative environment lists for all its projects. */
  boundEnvironmentsComplete?: boolean;
  loadedAt: number | null;
  /**
   * The version and hello domains of its current connection, as the command
   * node reports them (plan item 5006); absent when unknown. The machine
   * header compares it with the command node's.
   */
  release?: MachineRelease;
}

/**
 * What the sidebar lists: the repository list (EL01: each repository with its
 * environments across machines), the activity list, or compact.
 */
export type SidebarGrouping = "repository" | "activity" | "compact";
export const ALL_MACHINES = "all";

export interface ActivityRow {
  machine: MachineView;
  project: FederatedProject | null;
  environment: FederatedEnvironment;
}

/** A machine can accept writes only while its live connection is up. */
export function isMachineWritable(machine: MachineView): boolean {
  return machine.bound || machine.transport === "connected";
}

function countLabel(count: number, noun: string, atLeast = false): string {
  return atLeast ? `${count}+ ${noun}s` : `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function machineEnvironmentSubtitle(machines: number, environments: number | null): string {
  const label = countLabel(machines, "machine");
  return environments === null ? label : `${label} · ${countLabel(environments, "environment")}`;
}

export interface OrkestratorTotalsInput {
  /** Every machine view, whatever the machine filter shows. */
  machines: readonly MachineView[];
  /** This window's own non-home environments listed so far. */
  localCount: number;
  /** False while the local list can still grow: its first read is pending or failed. */
  localComplete: boolean;
  /**
   * The machine roster has been read. Until then other machines may exist,
   * so neither total is final. True for a client or backend without the portal.
   */
  rosterKnown: boolean;
}

/**
 * The Orkestrator row's totals. The local list exists even before this
 * window's machine has an identity, so it is counted once; every other
 * machine adds its known rows, regardless of filters, without project homes.
 *
 * A total is stated exactly only when every source is complete. A machine
 * never read (whatever its transport), one whose summary was capped, a local
 * list still loading or an unread roster make the environment total a lower
 * bound ("5+ environments"), and drop it while nothing is known. An unread
 * roster drops the machine count, which could only say "1+". Cached rows of
 * an offline machine that was read before count as its last known list.
 */
export function orkestratorSubtitle({
  machines,
  localCount,
  localComplete,
  rosterKnown,
}: OrkestratorTotalsInput): string | undefined {
  let machineCount = 1;
  let environmentCount = localCount;
  let complete = localComplete && rosterKnown;
  for (const machine of machines) {
    if (machine.bound) continue;
    machineCount++;
    if (machine.loadedAt === null || machine.truncated) complete = false;
    for (const rows of machine.environmentsByProject.values()) {
      for (const row of rows) {
        if (!row.isProjectHome) environmentCount++;
      }
    }
  }
  const parts: string[] = [];
  if (rosterKnown) parts.push(countLabel(machineCount, "machine"));
  if (complete || environmentCount > 0) {
    parts.push(countLabel(environmentCount, "environment", !complete));
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** The machines `filter` shows, in their order (`shownMachineIds`). */
export function filterMachines(
  machines: readonly MachineView[],
  filter: readonly string[],
): MachineView[] {
  const shown = shownMachineIds(machines, filter);
  return machines.filter((machine) => shown.has(machine.connectionId));
}

/** Whether a filter actually narrows `machines`. */
export function isMachineFilterActive(
  machines: readonly Pick<MachineView, "connectionId">[],
  filter: readonly string[],
): boolean {
  return shownMachineIds(machines, filter).size < machines.length;
}

function normalizedFilter(
  machines: readonly Pick<MachineView, "connectionId">[],
  shown: ReadonlySet<string>,
): string[] {
  const known = machines.map((machine) => machine.connectionId);
  if (shown.size === 0 || known.every((id) => shown.has(id))) return [];
  return known.filter((id) => shown.has(id));
}

/**
 * A machine tile's click (EL01, decision 7). With every machine shown it
 * shows only that machine; otherwise it adds or removes that machine. Turning
 * off the last one shows every machine again, so the list is never empty.
 */
export function toggleMachineFilter(
  machines: readonly Pick<MachineView, "connectionId">[],
  filter: readonly string[],
  machineId: string,
): string[] {
  if (!machines.some((machine) => machine.connectionId === machineId)) return [...filter];
  if (!isMachineFilterActive(machines, filter))
    return normalizedFilter(machines, new Set([machineId]));
  const shown = shownMachineIds(machines, filter);
  if (shown.has(machineId)) shown.delete(machineId);
  else shown.add(machineId);
  return normalizedFilter(machines, shown);
}

/**
 * Every environment across the selected machines, in the shared activity order
 * (`compareActivity`, backed by the protocol comparator). Ties use machine ID,
 * project order, environment order and environment ID.
 *
 * `boundActivity` is the activity the bound machine's own rows display: those
 * render as this window's `EnvironmentItem`, which can show runtime observations
 * and active builds its summary does not carry. Other machines' rows display
 * their summary's activity, so that is what they sort on.
 */
export function activityRows(
  machines: readonly MachineView[],
  order: ActivitySortOrder = "priority",
  boundActivity?: (environmentId: string) => AgentActivityState | undefined,
): ActivityRow[] {
  const rows: Array<ActivityRow & { key: ActivitySortKey }> = [];
  for (const machine of machines) {
    const projects = new Map(machine.projects.map((project) => [project.ref.projectId, project]));
    for (const [projectId, environments] of machine.environmentsByProject) {
      const project = projects.get(projectId) ?? null;
      for (const environment of environments) {
        if (environment.isProjectHome) continue;
        rows.push({
          machine,
          project,
          environment,
          key: {
            hasUnreadWork: environment.hasUnreadWork,
            activity:
              (machine.bound ? boundActivity?.(environment.ref.environmentId) : undefined) ??
              (environment.buildActive ? "working" : environment.activity),
            activityUpdatedAt: environment.activityUpdatedAt,
            lastActivityAt: environment.lastActivityAt,
            prState: environment.prState,
            machineId: machine.backendId,
            projectOrder: project?.order,
            order: environment.order,
            id: environment.ref.environmentId,
          },
        });
      }
    }
  }
  return rows
    .sort((a, b) => compareActivity(a.key, b.key, order))
    .map(({ machine, project, environment }) => ({ machine, project, environment }));
}

/**
 * Machines sharing a colour. A finite palette cannot guarantee uniqueness
 * across independently configured machines; this only powers a suggestion
 * in Connections, never an automatic recolour.
 */
export function duplicateMachineColors(
  machines: ReadonlyArray<Pick<MachineView, "connectionId" | "colorToken" | "name">>,
): Map<string, string[]> {
  const byColor = new Map<string, string[]>();
  for (const machine of machines) {
    const list = byColor.get(machine.colorToken) ?? [];
    list.push(machine.connectionId);
    byColor.set(machine.colorToken, list);
  }
  for (const [color, ids] of Array.from(byColor)) if (ids.length < 2) byColor.delete(color);
  return byColor;
}
