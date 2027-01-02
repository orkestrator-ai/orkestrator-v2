import {
  cancelHostRestartCommand,
  cancelHostUpdateCommand,
  getFleetUpdatePolicyCommand,
  getFleetUpdateCommand,
  startFleetUpdateCommand,
  getHostMaintenanceCommand,
  getHostRestartImpactCommand,
  requestHostUpdateCheckCommand,
  requestHostRestartCommand,
  requestHostUpdateCommand,
  setFleetUpdatePolicyCommand,
  setHostGhChannelCommand,
  setHostUpdateChannelCommand,
  startHostImageUpdateCommand,
  startHostToolchainRepairCommand,
} from "@orkestrator/protocol/contract/domains/system";
import { isHostUpdateChannel, type HostUpdateDrain } from "@orkestrator/protocol/host-maintenance";
import type { CommandContext } from "./context.js";
import type { CommandRegistrar } from "./registry-types.js";
import type { HostMaintenanceService } from "../host-maintenance.js";
import { startGhUpdate, startImageUpdate } from "../host-maintenance-tasks.js";
import { repairHostToolchain } from "../host-toolchain-repair.js";

function service(context: CommandContext): HostMaintenanceService {
  if (!context.hostMaintenance) throw new Error("Host maintenance is not available");
  return context.hostMaintenance;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  return value;
}

function drainOptions(args: { drain?: unknown; maxWaitSeconds?: unknown }): {
  drain?: HostUpdateDrain;
  maxWaitSeconds?: number;
} {
  const { drain, maxWaitSeconds } = args;
  if (drain !== undefined && drain !== "now" && drain !== "when-idle") {
    throw new Error("drain must be now or when-idle");
  }
  if (maxWaitSeconds !== undefined && typeof maxWaitSeconds !== "number") {
    throw new Error("maxWaitSeconds must be a number");
  }
  return {
    ...(drain ? { drain } : {}),
    ...(maxWaitSeconds === undefined ? {} : { maxWaitSeconds }),
  };
}

/**
 * Remote-initiated maintenance of the host, for the renderer. The public API
 * (`host.*`) offers the same operations with request keys. The desktop
 * executor's progress reports are deliberately not commands: they arrive only
 * on the loopback control listener (`/__orkestrator/host-updater`).
 */
function fleetUpdates(context: CommandContext) {
  if (!context.nodePortal) {
    throw new Error("The command-node portal is not available in this backend.");
  }
  return context.nodePortal.fleetUpdates;
}

export function registerHostMaintenanceCommands(register: CommandRegistrar): void {
  function batch(context: CommandContext) {
    if (!context.fleetUpdate) throw new Error("Fleet updates unavailable");
    return context.fleetUpdate;
  }
  register(getFleetUpdateCommand, (args, context) => batch(context).read(args.requestId));
  register(startFleetUpdateCommand, (args, context) => batch(context).submit(args));
  // The command node's opt-in "keep leaves on this node's version" policy
  // (plan item 5006), which asks leaves for updates through these same commands.
  register(getFleetUpdatePolicyCommand, (_args, context) => fleetUpdates(context).policy());
  register(setFleetUpdatePolicyCommand, (args, context) =>
    fleetUpdates(context).setChannel(args.channel, args.enabled),
  );
  register(getHostMaintenanceCommand, (args, context) => {
    return args.detail === true ? service(context).detailedSnapshot() : service(context).snapshot();
  });
  register(getHostRestartImpactCommand, (_args, context) => service(context).impact());
  register(requestHostUpdateCheckCommand, (_args, context) => service(context).requestCheck());
  register(requestHostUpdateCommand, (args, context) => {
    const version = optionalString(args.version, "version");
    const options = drainOptions(args);
    const maintenance = service(context);
    const job = maintenance.requestUpdate({ requestedVersion: version ?? null, ...options });
    return { job, snapshot: maintenance.snapshot() };
  });
  register(cancelHostUpdateCommand, (args, context) => {
    const maintenance = service(context);
    const job = maintenance.cancelUpdate(optionalString(args.jobId, "jobId"));
    return { job, snapshot: maintenance.snapshot() };
  });
  register(requestHostRestartCommand, (args, context) => {
    const options = drainOptions(args);
    const maintenance = service(context);
    const job = maintenance.requestRestart({ requestId: args.requestId, ...options });
    return { job, snapshot: maintenance.snapshot() };
  });
  register(cancelHostRestartCommand, (args, context) => {
    const maintenance = service(context);
    const job = maintenance.cancelRestart(args.jobId);
    return { job, snapshot: maintenance.snapshot() };
  });
  register(startHostToolchainRepairCommand, (_args, context) => repairHostToolchain(context));
  register(startHostImageUpdateCommand, (_args, context) => startImageUpdate(context));
  register(setHostUpdateChannelCommand, (args, context) => {
    if (!isHostUpdateChannel(args.channel)) {
      throw new Error("channel must be stable, beta or unstable");
    }
    return service(context).setUpdateChannel(args.channel);
  });
  register(setHostGhChannelCommand, (args, context) => {
    if (args.channel !== "pinned" && args.channel !== "latest") {
      throw new Error("channel must be pinned or latest");
    }
    return startGhUpdate(context, args.channel);
  });
}
