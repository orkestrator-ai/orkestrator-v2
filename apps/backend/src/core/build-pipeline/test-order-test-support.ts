import type { StorageService } from "../storage/index.js";

/**
 * Makes the builds and reviews this storage starts take the order with full
 * validation before every review, which most of their tests are about. A
 * project without a saved choice takes the other one (`test-step.test.ts` in
 * both folders). A Multi Review reads the whole configuration, so
 * `projectIds` names the projects its tests use.
 */
export function validatesBeforeReview<T extends StorageService>(
  storage: T,
  projectIds: readonly string[] = ["project-1"],
): T {
  const unsaved = { defaultBranch: "main", prBaseBranch: "main" };
  const load = storage.loadConfig.bind(storage);
  storage.loadConfig = async () => {
    const config = await load();
    return {
      ...config,
      repositories: {
        ...config.repositories,
        ...Object.fromEntries(
          projectIds.map((id) => [
            id,
            {
              ...unsaved,
              pipelineTestOrder: "before-review" as const,
              ...config.repositories[id],
            },
          ]),
        ),
      },
    };
  };
  const read = storage.getRepositoryConfig.bind(storage);
  storage.getRepositoryConfig = async (projectId) => ({
    pipelineTestOrder: "before-review",
    ...(await read(projectId)),
  });
  return storage;
}
