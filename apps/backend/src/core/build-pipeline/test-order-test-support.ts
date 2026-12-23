import type { StorageService } from "../storage/index.js";

/**
 * Makes the builds this storage starts take the order with full validation
 * before every review, which most pipeline tests are about. A project without
 * a saved choice takes the other one (`test-step.test.ts`).
 */
export function validatesBeforeReview<T extends StorageService>(storage: T): T {
  const read = storage.getRepositoryConfig.bind(storage);
  storage.getRepositoryConfig = async (projectId) => ({
    pipelineTestOrder: "before-review",
    ...(await read(projectId)),
  });
  return storage;
}
