import type { AgentExtensionId, AgentSkillProvider } from "@/lib/backend";
import type { ScopeBackend } from "@/lib/backend/scope-backend";

function environmentSkillProvider(provider: AgentSkillProvider): AgentExtensionId {
  if (provider === "antigravity") {
    throw new Error("Antigravity's environment skills are not discovered");
  }
  return provider;
}

export async function listEnvironmentSkills(
  backend: Pick<ScopeBackend, "listEnvironmentAgentSkills">,
  environmentId: string,
  provider: AgentSkillProvider,
) {
  return backend.listEnvironmentAgentSkills(environmentId, environmentSkillProvider(provider));
}

export async function readEnvironmentSkill(
  backend: Pick<ScopeBackend, "readEnvironmentAgentSkill">,
  environmentId: string,
  provider: AgentSkillProvider,
  filePath: string,
) {
  return backend.readEnvironmentAgentSkill(
    environmentId,
    environmentSkillProvider(provider),
    filePath,
  );
}
