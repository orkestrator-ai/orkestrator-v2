/** Decides what the validation worker may run to install packages (`package-install.ts`). */
import { type CommandContext, resolveLocalShellPath } from "../commands/index.js";
import { envWithManagedBinaries } from "../commands/agent-support.js";
import type { Environment } from "../models.js";
import { evaluateEnvironmentSetupTrust, readSetupLocalCommands } from "../setup-approval.js";
import type { PackageInstallInput } from "./package-install.js";

/**
 * What a run in this environment may do about changed packages, or undefined
 * when that is none of its business. Only a build pipeline's own environment
 * installs by itself: in any other a person may be at work.
 *
 * A local environment's commands run on the host, so they need the same trust
 * as at its creation (`setup-approval.ts`). Nobody is asked here: commands
 * without it do not run, and the tests say why.
 */
export async function packageInstallInput(
  environment: Environment,
  context: CommandContext,
): Promise<PackageInstallInput | undefined> {
  if (!environment.buildPipelineId || environment.projectHome === true) return undefined;
  // A fork keeps the pipeline's id without being its environment.
  const pipeline = await context.storage.getBuildPipeline(environment.buildPipelineId);
  if (pipeline?.environmentId !== environment.id) return undefined;
  const createdFrom = environment.createdFromCommit ?? undefined;
  if (environment.environmentType !== "local") return { createdFrom, steps: [], container: true };
  if (!environment.worktreePath) return undefined;
  let steps: string[];
  try {
    steps = await readSetupLocalCommands(environment.worktreePath);
  } catch {
    return { createdFrom, steps: [], held: "the project's setup commands could not be read" };
  }
  if (steps.length === 0) return undefined;
  const trust = await evaluateEnvironmentSetupTrust(environment, steps, context);
  if (!trust.trusted) {
    return {
      createdFrom,
      steps: [],
      held: "this branch's setup commands differ from the default branch's and have not been approved on this machine",
    };
  }
  return {
    createdFrom,
    steps,
    shell: resolveLocalShellPath(),
    path: envWithManagedBinaries(context).PATH,
  };
}
