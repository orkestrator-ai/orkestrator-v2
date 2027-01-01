/**
 * The two ways an environment row gets its facts. `localEnvironmentRowFacts`
 * reads this window's full `Environment` record plus what its stores know;
 * `nodeEnvironmentRowFacts` reads another machine's node summary. Both feed
 * `environmentRowModel`, and `environment-row-model.parity.test.ts` checks
 * that the same environment produces the same row either way.
 */
import { unreadFailures } from "@orkestrator/protocol/attention-list";
import {
  environmentDeletionFailure,
  environmentDeletionStep,
  environmentHasDeletionTombstone,
  isEnvironmentDeletionStep,
  isNodeUnreadReason,
  recordUnreadFailures,
  type AgentActivity,
} from "@orkestrator/protocol/node-summaries";
import { machineStatusText } from "@/components/federation/MachineDot";
import type { MachineView } from "@/lib/federation/aggregate";
import type { FederatedEnvironment } from "@/lib/federation/summaries";
import { nodeEnvironmentPrMergeState, type PrMergeState } from "@/lib/pr-merge-readiness";
import type { Environment } from "@/types";
import {
  isEnvironmentRowWorking,
  type EnvironmentRowFacts,
  type EnvironmentRowMarkerFacts,
} from "./environment-row-model";
import type { EnvironmentTooltipDetails } from "./EnvironmentTooltipBody";

/** What this window's stores add to its own `Environment` record. */
export interface LocalEnvironmentRowInputs {
  /** `useEnvironmentStore.isDeleting`: in flight here, or marked on the record. */
  deleting: boolean;
  /** An attempt started in this window, before the backend updates its snapshot. */
  deletingStartedAt?: string;
  /** `isLocalDeletionRetryable`: a failed merge cleanup nothing here is retrying. */
  deletionRetryable: boolean;
  /** `useEnvironmentDisplayActivity`: runtime activity, `working` during a build. */
  activity: AgentActivity;
  running: boolean;
  buildPipeline: boolean;
  prMergeState: PrMergeState | null;
  /** The window's machine, when this client can show machines. */
  machine: { name: string; colorToken: string | undefined } | null;
  dockerAvailable: boolean;
  localCheckoutAvailable: boolean;
}

/**
 * What decides the marker of one of this window's rows; also read to count the
 * working ones. `EnvironmentRow` adds the actions in flight to its facts
 * itself; a count passes them as `busy`.
 */
export function localEnvironmentMarkerFacts(
  environment: Environment,
  inputs: Pick<
    LocalEnvironmentRowInputs,
    "deleting" | "deletingStartedAt" | "activity" | "running"
  > & { busy?: boolean },
): EnvironmentRowMarkerFacts {
  return {
    environmentType: environment.environmentType,
    status: environment.status,
    deleting:
      inputs.deleting &&
      (Boolean(inputs.deletingStartedAt) || !environmentDeletionFailure(environment)),
    busy: inputs.busy ?? false,
    activity: inputs.activity,
    running: inputs.running,
    live: true,
  };
}

/** What decides the marker of another machine's row; also read to count the working ones. */
export function nodeEnvironmentMarkerFacts(
  machine: Pick<MachineView, "transport">,
  environment: FederatedEnvironment,
  busy: boolean,
): EnvironmentRowMarkerFacts {
  return {
    environmentType: environment.environmentType,
    status: environment.status,
    deleting: environment.deleting && !environment.deleteFailure,
    busy,
    // Pipeline sessions need not project agent activity onto their environment.
    activity: environment.buildActive ? "working" : environment.activity,
    // As `useEnvironmentDisplayActivity` decides it on the machine itself. One
    // that predates `dockerAvailable` is treated as having Docker.
    running:
      environment.environmentType === "local" ||
      (environment.dockerAvailable !== false && environment.status === "running"),
    live: machine.transport === "connected",
  };
}

/** Whether another machine's row shows the turning ring. */
export function isNodeEnvironmentWorking(
  machine: Pick<MachineView, "transport">,
  environment: FederatedEnvironment,
  busy: boolean,
): boolean {
  return isEnvironmentRowWorking(nodeEnvironmentMarkerFacts(machine, environment, busy));
}

export function localEnvironmentRowFacts(
  environment: Environment,
  inputs: LocalEnvironmentRowInputs,
): EnvironmentRowFacts {
  const failure = environmentDeletionFailure(environment);
  const marker = localEnvironmentMarkerFacts(environment, inputs);
  const { deleting } = marker;
  return {
    ...marker,
    environmentId: environment.id,
    name: environment.name,
    projectHome: environment.projectHome === true,
    deletionPending: inputs.deleting || environmentHasDeletionTombstone(environment),
    deleteFailure: deleting ? null : failure,
    deletingSince: deleting
      ? (inputs.deletingStartedAt ?? environment.lifecycleOperationStartedAt ?? null)
      : null,
    deletingStep: deleting ? environmentDeletionStep(environment) : null,
    deletionRetryable: inputs.deletionRetryable,
    buildPipeline: inputs.buildPipeline,
    prState: environment.prState ?? null,
    autoMerge: environment.autoMerge === true,
    hasWaitingNativeTab: environment.hasWaitingNativeTab === true,
    hasUnreadWork: environment.hasUnreadWork === true,
    unreadReason:
      environment.hasUnreadWork === true && isNodeUnreadReason(environment.unreadReason)
        ? environment.unreadReason
        : null,
    failures: recordUnreadFailures(environment as unknown as Record<string, unknown>),
    lastActivityAt: environment.lastActivityAt ?? null,
    prMergeState: inputs.prMergeState,
    machine: inputs.machine
      ? {
          name: inputs.machine.name,
          colorToken: inputs.machine.colorToken,
          isThisWindow: true,
          status: "This window",
        }
      : null,
    writable: true,
    dockerAvailable: inputs.dockerAvailable,
    localCheckoutAvailable: inputs.localCheckoutAvailable,
  };
}

export function nodeEnvironmentRowFacts(
  machine: MachineView,
  environment: FederatedEnvironment,
  actions: { busy: boolean; writable: boolean },
  /** This machine's auto-merge "Require checks to pass" setting. */
  requireChecks: boolean,
): EnvironmentRowFacts {
  const project = machine.projects.find(
    (candidate) => candidate.ref.projectId === environment.projectId,
  );
  return {
    ...nodeEnvironmentMarkerFacts(machine, environment, actions.busy),
    environmentId: environment.ref.environmentId,
    name: environment.name,
    projectHome: environment.isProjectHome,
    deletionPending: environment.deleting,
    deleteFailure: environment.deleteFailure,
    deletingSince:
      environment.deleting && !environment.deleteFailure ? environment.deletingSince : null,
    // Relayed by another machine: only a step this client knows is shown.
    deletingStep:
      environment.deleting &&
      !environment.deleteFailure &&
      isEnvironmentDeletionStep(environment.deletingStep)
        ? environment.deletingStep
        : null,
    deletionRetryable: environment.deletionRetryable === true,
    buildPipeline: environment.buildPipeline === true,
    prState: environment.prState ?? null,
    autoMerge: environment.autoMerge === true,
    hasWaitingNativeTab: environment.hasWaitingNativeTab === true,
    hasUnreadWork: environment.hasUnreadWork,
    unreadReason: environment.unreadReason ?? null,
    failures: environment.hasUnreadWork ? unreadFailures(environment) : [],
    lastActivityAt: environment.lastActivityAt ?? null,
    // Decided from the machine's relayed PR reading and monitor health.
    prMergeState: nodeEnvironmentPrMergeState(environment, machine, requireChecks),
    machine: {
      name: machine.name,
      colorToken: machine.colorToken,
      isThisWindow: machine.bound,
      status: machineStatusText({
        transport: machine.transport,
        freshness: machine.freshness,
        loadedAt: machine.loadedAt,
      }),
    },
    writable: actions.writable,
    // Relayed by the machine; one that predates the field is treated as having Docker.
    dockerAvailable: environment.dockerAvailable !== false,
    // A project summary names its checkout; one without has none to own a worktree.
    localCheckoutAvailable: project ? Boolean(project.pathName) : true,
  };
}

/** The hover card's details until the full record has been read from the machine. */
export function nodeEnvironmentTooltipDetails(
  environment: FederatedEnvironment,
): EnvironmentTooltipDetails {
  return {
    projectHome: environment.isProjectHome,
    ...(environment.branch ? { branch: environment.branch } : {}),
    ...(environment.environmentType ? { environmentType: environment.environmentType } : {}),
    ...(environment.createdAt ? { createdAt: environment.createdAt } : {}),
  };
}
