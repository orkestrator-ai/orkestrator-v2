import path from "node:path";
import { defaultRuntimeProfileRoots } from "@orkestrator/protocol/node/runtime-profile-status";

import type { CommandContext } from "../commands/index.js";
import { DOCKER_LABEL_ENVIRONMENT_ID, DOCKER_LABEL_OWNER } from "../constants.js";
import { dockerOwnerNamespace } from "../containers/index.js";
import { runCommand } from "../shell.js";
import { slowStorageOperations } from "../storage/index.js";
import { getWorktreeBaseDir, resolveEnvironmentWorktreeRoot } from "../worktrees/index.js";
import { MachineConditionReader, type OwnerSources } from "./index.js";

const INSPECT_TIMEOUT_MS = 2_000;
/** The form of `dockerOwnerNamespace`. */
const OWNER_NAMESPACE = /^[0-9a-f]{16}$/;

/** The reader for this backend, from its own records and folders. */
export function createMachineCondition(
  context: Pick<CommandContext, "storage" | "worktreeDir" | "runtimeFlavor">,
): MachineConditionReader {
  const dataDir = context.storage.getDataDir();
  return new MachineConditionReader({
    folders: {
      data: async () => dataDir,
      environments: () => resolveEnvironmentWorktreeRoot(context),
    },
    owners: async (): Promise<OwnerSources> => {
      const [environments, root] = await Promise.all([
        context.storage.readEnvironmentsSnapshot(),
        resolveEnvironmentWorktreeRoot(context),
      ]);
      return {
        environments,
        // An environment made before the setting changed stays in its old folder,
        // and another Orkestrator here (a test profile's) has its own.
        worktreeRoots: [
          ...new Set([
            root,
            getWorktreeBaseDir(context),
            getWorktreeBaseDir(),
            ...environments.flatMap(({ worktreePath }) =>
              worktreePath ? [path.dirname(worktreePath)] : [],
            ),
          ]),
        ],
        profilesFolder: profilesFolder(),
        containerEnvironment: async (containerId) => {
          const { stdout } = await runCommand(
            "docker",
            [
              "inspect",
              "--type",
              "container",
              "-f",
              `{{ index .Config.Labels "${DOCKER_LABEL_ENVIRONMENT_ID}" }}\t{{ index .Config.Labels "${DOCKER_LABEL_OWNER}" }}`,
              containerId,
            ],
            { timeoutMs: INSPECT_TIMEOUT_MS },
          );
          const [environmentId = "", owner = ""] = stdout.trim().split("\t");
          // Any image can carry these labels. Only what Orkestrator writes counts.
          return environmentId && OWNER_NAMESPACE.test(owner)
            ? { environmentId, ours: owner === dockerOwnerNamespace(dataDir) }
            : null;
        },
      };
    },
    longestWrite: (windowMs) => slowStorageOperations.longestWrite(windowMs),
  });
}

function profilesFolder(): string | null {
  try {
    return path.join(defaultRuntimeProfileRoots().developmentRoot, "profiles");
  } catch {
    return null;
  }
}
