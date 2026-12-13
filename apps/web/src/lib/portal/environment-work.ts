import type {
  EnvironmentsApi,
  EnvironmentAction,
  EnvironmentWork,
} from "@orkestrator/protocol/contract/domains/environments";

async function request(api: EnvironmentsApi, kind: EnvironmentAction, targetId: string) {
  const { namespace, installationId } = await api.getEnvironmentWork({ kind, targetId });
  return { namespace, installationId, requestId: crypto.randomUUID() };
}

type Launch = Parameters<EnvironmentsApi["launchEnvironment"]>[0];

export async function launchOnOwner(
  api: EnvironmentsApi,
  environmentType: Launch["environmentType"],
  source: Launch["source"],
) {
  const targetId = source.kind === "create" ? source.projectId : source.environmentId;
  const key = await request(api, source.kind, targetId);
  try {
    return await api.launchEnvironment({ ...key, environmentType, source, start: true });
  } catch (error) {
    // A lost acknowledgement can only be recovered by reading this exact request.
    const found = await api
      .getEnvironmentWork({ kind: source.kind, targetId, requestId: key.requestId })
      .catch(() => null);
    if (found?.installationId === key.installationId && found.operation?.environmentId) {
      const environment = await api.getEnvironment({
        environmentId: found.operation.environmentId,
      });
      if (environment && !("finalPrState" in environment)) return environment;
    }
    throw error;
  }
}

export type LifecycleKind = Exclude<EnvironmentAction, "create" | "fork">;

export async function runOnOwner(
  api: EnvironmentsApi,
  kind: LifecycleKind,
  environmentIds: readonly string[],
  background = false,
) {
  const key = await request(api, kind, environmentIds[0]!);
  try {
    return await api.runEnvironmentLifecycle({ ...key, kind, environmentIds, background });
  } catch (error) {
    const recovered = await Promise.all(
      environmentIds.map(async (environmentId) => {
        const found = await api
          .getEnvironmentWork({ kind, targetId: environmentId, requestId: key.requestId })
          .catch(() => null);
        return {
          environmentId,
          operation: found?.installationId === key.installationId ? found.operation : null,
        };
      }),
    );
    if (!recovered.some((row) => row.operation)) throw error;
    return recovered;
  }
}

export function checkLifecycle(operation: EnvironmentWork | null, background = false) {
  if (!operation) throw new Error("No confirmed receipt. Refresh the machine before trying again.");
  if (operation.actions.includes("review"))
    throw new Error(
      `Environment operation ${operation.state} during ${operation.stage}. ${operation.failure ?? "Review the environment."}`,
    );
  if (!background && operation.state !== "succeeded" && operation.stage !== "setup")
    throw new Error("Operation still in progress. Refresh the environment.");
}

export async function runSingle(
  api: EnvironmentsApi,
  kind: LifecycleKind,
  id: string,
  background = false,
) {
  const rows = await runOnOwner(api, kind, [id], background);
  checkLifecycle(rows.find((row) => row.environmentId === id)?.operation ?? null, background);
}
