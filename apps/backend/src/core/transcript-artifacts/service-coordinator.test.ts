/**
 * Artifacts of a coordinator conversation, whose runtime id
 * (`coordinator:<coordinator>:<conversation>`) stands in for an environment id.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  coordinatorConversationSessionKey,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import type { ArtifactCallerScope } from "./owner.js";
import { ENV, PROJECT, createHarness, key, type Harness } from "./service-test-support.js";
import { isArtifactEnvironmentId } from "./store.js";

const COORDINATOR = "3f0c2a52-7a41-4c56-9d1e-0b8f6a7c1d11";
const runtime = (conversation: string, coordinator = COORDINATOR) =>
  coordinatorRuntimeId(coordinator, conversation);
const scope = (conversation: string, coordinator = COORDINATOR): ArtifactCallerScope => ({
  environmentId: runtime(conversation, coordinator),
  projectId: PROJECT,
  tabId: "coordinator-tab",
});
const sessionKey = (conversation: string) =>
  coordinatorConversationSessionKey(COORDINATOR, { id: conversation, tabId: "coordinator-tab" });

let h: Harness;
beforeEach(async () => {
  h = await createHarness({ verificationWaitMs: 10_000 });
});
afterEach(() => h.close());

async function publish(caller?: ArtifactCallerScope) {
  const created = await h.call(
    "create_artifact",
    {
      requestKey: key(),
      draft: { title: "P", summary: "S", payload: { kind: "html-static", html: "<h1>Hi</h1>" } },
    },
    caller,
  );
  const published = await h.call(
    "publish_artifact",
    {
      requestKey: key(),
      artifactId: created.artifactId,
      expectedRevision: 1,
      receiptId: created.receiptId,
    },
    caller,
  );
  expect(published).toMatchObject({ ok: true });
  return created.artifactId as string;
}

describe("coordinator conversations", () => {
  test("a published visual is in that conversation's ledger, under its session key", async () => {
    const artifactId = await publish(scope("main"));
    const [publication] = h.service.publicationsForConversation(
      runtime("main"),
      sessionKey("main"),
    );
    expect(publication?.artifactId).toBe(artifactId);
    expect(h.service.publicationsForConversation(runtime("side"), sessionKey("side"))).toEqual([]);
  });

  test("its files are in a directory every platform accepts, and cleanup finds them", async () => {
    await publish(scope("main"));
    const directories = await readdir(join(h.dataDir, "transcript-artifacts"));
    expect(directories).toEqual([`coordinator~${COORDINATOR}~main`]);
    expect(await h.service.store.knownEnvironmentIds()).toEqual([runtime("main")]);
  });

  test("removing the project deletes all of its conversations' artifacts and nothing else", async () => {
    await publish(scope("main"));
    await publish(scope("side"));
    await publish(scope("main", "other"));
    await publish();
    await h.service.deleteCoordinator(COORDINATOR);
    expect(await h.service.store.knownEnvironmentIds()).toEqual([runtime("main", "other"), ENV]);
    expect(h.service.publicationsForConversation(runtime("main"), sessionKey("main"))).toEqual([]);
  });

  /** Removing this conversation's files fails until the returned function is called. */
  function failRemovalOf(conversation: string): () => void {
    const store = h.service.store;
    const directory = store.environmentDirectory.bind(store);
    const spy = spyOn(store, "environmentDirectory").mockImplementation((environmentId) => {
      // After the records are gone, where a real `rm` failure would land.
      if (environmentId === runtime(conversation) && store.isDeleted(environmentId))
        throw new Error("EBUSY: resource busy or locked");
      return directory(environmentId);
    });
    return () => spy.mockRestore();
  }
  const directories = () => readdir(join(h.dataDir, "transcript-artifacts"));

  test("one failed removal is reported, and every other conversation still goes", async () => {
    await publish(scope("a-first"));
    await publish(scope("b-second"));
    await publish();
    const restore = failRemovalOf("a-first");
    await expect(h.service.deleteCoordinator(COORDINATOR)).rejects.toThrow(
      "Artifacts of 1 coordinator conversation could not be removed; cleanup will retry",
    );
    expect(await h.service.store.knownEnvironmentIds()).toEqual([runtime("a-first"), ENV]);
    // Nothing of the failed one is served meanwhile, and nothing new gets in.
    expect(
      h.service.publicationsForConversation(runtime("a-first"), sessionKey("a-first")),
    ).toEqual([]);
    const late = await h.call(
      "create_artifact",
      {
        requestKey: key(),
        draft: { title: "P", summary: "S", payload: { kind: "html-static", html: "<p>x</p>" } },
      },
      scope("a-first"),
    );
    expect(late.isError).toBe(true);

    // A pass that fails again keeps it for the next one.
    expect(await h.service.runCleanup()).toMatchObject({ deletionsFinished: 0 });
    restore();
    expect(await h.service.runCleanup()).toMatchObject({ deletionsFinished: 1, environments: 1 });
    expect(await directories()).toEqual([ENV]);
    // Asking again, as a repeated project removal does, now succeeds.
    await h.service.deleteCoordinator(COORDINATOR);
  });

  test("cleanup after a restart finishes a removal that failed or never began", async () => {
    await publish(scope("a-failed"));
    failRemovalOf("a-failed");
    await expect(h.service.deleteCoordinator(COORDINATOR)).rejects.toThrow("could not be removed");
    // A crash straight after the fence: this coordinator's records are untouched.
    await publish(scope("main", "other"));
    h.service.fenceCoordinator("other");
    expect(await directories()).toHaveLength(2);

    await h.reopen();
    expect(await h.service.runCleanup()).toMatchObject({ deletionsFinished: 2, environments: 0 });
    expect(await directories()).toEqual([]);
    expect(await h.service.store.knownEnvironmentIds()).toEqual([]);
  });

  test("a fence lifted because the workspace stayed lets the conversation publish again", async () => {
    await publish(scope("main"));
    h.service.fenceCoordinator(COORDINATOR);
    expect(h.service.store.isDeleted(runtime("main"))).toBe(true);
    // Another coordinator, and the environments, are never covered by it.
    expect(h.service.store.isDeleted(runtime("main", "other"))).toBe(false);
    expect(h.service.store.isDeleted(ENV)).toBe(false);
    h.service.unfenceCoordinator(COORDINATOR);
    await publish(scope("main"));
    expect(h.service.publicationsForConversation(runtime("main"), sessionKey("main"))).toHaveLength(
      2,
    );
  });

  // Why the kind is not offered to a coordinator: a snapshot is of the
  // caller's own environment's run, and a coordinator's workers are others.
  test("a worker's run in the same project cannot be snapshotted from a coordinator", async () => {
    await h.storage.saveMultiReviewWorkflow("mr-1", ENV, 1, {
      version: 1,
      controller: "backend",
      id: "mr-1",
      environmentId: ENV,
      projectId: PROJECT,
      targetBranch: "main",
      reviewers: [],
      fixModel: { agent: "claude", model: "opus" },
      phase: "completed",
      createdAt: "2026-10-20T09:00:00Z",
      updatedAt: "2026-10-20T10:00:00Z",
      backendRevision: 1,
    });
    const args = () => ({
      requestKey: key(),
      draft: {
        title: "Review",
        summary: "S",
        payload: { kind: "workflow-snapshot", workflowId: "multi-review", runId: "mr-1" },
      },
    });
    expect((await h.call("create_artifact", args())).isError).toBe(false);
    const refused = await h.call("create_artifact", args(), scope("main"));
    expect(refused).toMatchObject({ isError: true, error: { code: "not_found" } });
  });
});

test("only a whole runtime id is accepted, never a path", () => {
  expect(isArtifactEnvironmentId(runtime("main"))).toBe(true);
  for (const id of [
    "coordinator:",
    `coordinator:${COORDINATOR}`,
    `coordinator:${COORDINATOR}:main:more`,
    "coordinator:..:main",
    "coordinator:a/b:main",
    "coordinator:a:../x",
    "coordinator:a~b:main",
    "other:a:b",
    "a~b",
  ])
    expect(isArtifactEnvironmentId(id)).toBe(false);
});
