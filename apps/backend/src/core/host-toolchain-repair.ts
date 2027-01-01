import type { CommandContext } from "./commands/index.js";
import {
  startToolchainRepair,
  TOOLCHAIN_REPAIR_DEPENDENCIES,
  type ToolchainRepairOptions,
} from "./host-maintenance-tasks.js";
import {
  refreshHostModelCatalog,
  refreshHostModelCatalogAfterSignIn,
} from "./host-model-catalog/index.js";

/**
 * The toolchain repair as every command surface and the automatic install start it: the task, then the
 * model list of each platform whose tool it added. Apart from
 * `host-maintenance-tasks.ts` because the catalogue reaches the bridge
 * launchers, which reach that file again.
 */
export function repairHostToolchain(context: CommandContext, options?: ToolchainRepairOptions) {
  return startToolchainRepair(
    context,
    {
      ...TOOLCHAIN_REPAIR_DEPENDENCIES,
      refreshModels: (running, platform) =>
        refreshHostModelCatalogAfterSignIn(running, platform, refreshHostModelCatalog),
    },
    options,
  );
}
