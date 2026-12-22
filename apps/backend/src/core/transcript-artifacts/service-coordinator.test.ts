/**
 * Artifacts of a coordinator conversation, whose runtime id
 * (`coordinator:<coordinator>:<conversation>`) stands in for an environment id.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
