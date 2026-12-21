import { applyActiveAgentAccountEnvironment } from "../agent-accounts/index.js";
import type { CommandContext } from "./context.js";
import {
  generateEnvironmentNameWithCodexExec,
  makeUniqueEnvironmentSlug,
  renameEnvironmentToName,
} from "./agent-support.js";

export async function renameEnvironmentFromPrompt(
  environmentId: string,
  prompt: string,
  context: CommandContext,
  expectedPendingPrompt?: string,
): Promise<boolean> {
  if (!(await context.storage.getEnvironment(environmentId))) {
    throw new Error(`Environment not found: ${environmentId}`);
  }

  let generatedName: string;
  try {
    // Naming runs on the owning node, even when the agent runs in a container.
    // Resolve the account on every attempt so a retry can use a new login.
    const env = { ...process.env };
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    await applyActiveAgentAccountEnvironment(context, "codex", env);
    generatedName = await generateEnvironmentNameWithCodexExec(prompt, context, { env });
  } catch (cause) {
    // Keep the direct rename command's existing error contract. Distinguish
    // the background generator from subsequent Git operations without
    // exposing its stderr, which can repeat the entire prompt.
    if (expectedPendingPrompt === undefined) throw cause;
    const error = new Error(
      "Codex could not generate an environment name. Check the login on this machine or name it manually.",
      { cause },
    );
    error.name = "CodexNamingError";
    throw error;
  }
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  if (
    expectedPendingPrompt !== undefined &&
    environment.pendingRenamePrompt?.trim() !== expectedPendingPrompt
  ) {
    return false;
  }
  const project = await context.storage.getProject(environment.projectId);
  const siblingEnvironments = (
    await context.storage.getEnvironmentsByProject(environment.projectId)
  ).filter((candidate) => candidate.id !== environmentId);
  const newName = makeUniqueEnvironmentSlug(generatedName, siblingEnvironments);
  await renameEnvironmentToName(environment, newName, context, project?.localPath, project?.gitUrl);
  return true;
}
