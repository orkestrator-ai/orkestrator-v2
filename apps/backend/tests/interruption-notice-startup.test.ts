/**
 * The notification that a planned stop cut agents off, from the stop to a
 * client, over a real backend and gateway in the order `main.ts` starts them:
 * `init()` finds the cut turns before the gateway listens, so no client can
 * hear the event itself.
 */
import { expect, test } from "bun:test";
import { INTERACTIVE_AGENT_INTERACTION_POLICY } from "@orkestrator/protocol/agent-interactions";
import {
  ENVIRONMENT_ATTENTION_EVENT,
  isEnvironmentAttentionEvent,
} from "@orkestrator/protocol/environment-attention";
import { OrkestratorBackend } from "../src/core/index.js";
import { seedStore } from "../src/core/storage/test-support.js";
import type { OrkestratorGateway } from "../src/gateway";
import {
  createTempDir,
  eventFrames,
  openEventStream,
  requestUrl,
  startGateway,
} from "./gateway-test-harness.js";

const STOPPED_AT = "2026-12-29T09:00:00.000Z";
const SEEN_WORKING_AT = "2026-12-29T08:59:58.000Z";
const KEY = "env-e1:codex:tab-1";

/** What a backend with one local agent at work leaves behind when it stops. */
function seed(dataDir: string, planned: boolean) {
  seedStore(dataDir, "environments.json", [
    {
      id: "e1",
      projectId: "p1",
      name: "Environment",
      branch: "main",
      containerId: null,
      status: "running",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: SEEN_WORKING_AT,
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
      setupScriptsComplete: true,
      agentActivityState: "working",
      agentActivitySources: {
        "native-agent": {
          state: "working",
          updatedAt: SEEN_WORKING_AT,
          observedAt: SEEN_WORKING_AT,
        },
      },
    },
  ]);
  seedStore(dataDir, "native-agent-sessions.json", {
    [KEY]: {
      version: 1,
      key: KEY,
      environmentId: "e1",
      agent: "codex",
      logicalSessionKey: "env-e1:tab-1",
      providerSessionId: "provider-1",
      origin: "interactive-native",
      interactionPolicy: INTERACTIVE_AGENT_INTERACTION_POLICY,
      dispatchedRequestIds: ["req-1"],
      activityTurn: { providerSessionId: "provider-1", requestId: "req-1", state: "active" },
      createdAt: SEEN_WORKING_AT,
      updatedAt: SEEN_WORKING_AT,
    },
  });
  if (planned)
    seedStore(dataDir, "planned-stop.json", {
      local: { at: STOPPED_AT, version: "0.0.1-previous" },
    });
}

/** Starts the backend, then the gateway, as `main.ts` does. */
async function started(planned: boolean, run: (client: Client) => Promise<void>) {
  const dataDir = await createTempDir("ork-interruption-notice-");
  seed(dataDir, planned);
  let gateway: OrkestratorGateway | undefined;
  /** Attention raised while no gateway existed to pass it on. */
  const unheard: unknown[] = [];
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    // No host login is granted, so nothing here can reach the real one.
    runtimeFlavor: "agent-test",
    credentialSources: [],
    emit: (event, payload) => {
      if (gateway) gateway.emit(event, payload);
      else if (event === ENVIRONMENT_ATTENTION_EVENT) unheard.push(payload);
    },
  });
  try {
    await backend.init();
    const served = await startGateway({ backend, dataDir });
    gateway = served.gateway;
    const { info } = served;
    await run({
      unheard,
      stream: () => openEventStream(served.gateway, info),
      take: async () => {
        const response = await requestUrl(new URL("/__orkestrator/invoke", info.url).toString(), {
          method: "POST",
          headers: {
            authorization: `Bearer ${info.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ command: "take_interruption_notice", args: {} }),
        });
        expect(response.status).toBe(200);
        return (response.json() as { result: unknown }).result;
      },
      view: () => backend.invoke("set_environment_unread", { environmentId: "e1", unread: false }),
    });
  } finally {
    await gateway?.stop().catch(() => undefined);
    await backend.shutdown().catch(() => undefined);
  }
}

interface Client {
  unheard: unknown[];
  stream: () => ReturnType<typeof openEventStream>;
  take: () => Promise<unknown>;
  view: () => Promise<unknown>;
}

test("the first client to ask after an update gets the notice, and only that one", async () => {
  await started(true, async ({ unheard, stream, take }) => {
    expect(unheard).toHaveLength(1);
    // A stream opened now has no word of it: it was raised before there was one.
    const events = await stream();
    const notice = await take();
    expect(isEnvironmentAttentionEvent(notice)).toBe(true);
    expect(notice).toEqual(unheard[0]);
    expect(notice).toMatchObject({
      environmentId: "e1",
      tabId: "tab-1",
      reason: "agent_failed",
      failureReason: "interrupted-update",
    });
    expect(await take()).toBeNull();
    expect(eventFrames(events.received(), ENVIRONMENT_ATTENTION_EVENT)).toEqual([]);
    events.close();
  });
});

test("nothing is told late once its work was looked at", async () => {
  await started(true, async ({ unheard, take, view }) => {
    expect(unheard).toHaveLength(1);
    await view();
    expect(await take()).toBeNull();
  });
});

test("a crash is a failure, which no client is told late", async () => {
  await started(false, async ({ unheard, take }) => {
    expect(unheard).toEqual([expect.objectContaining({ failureReason: "connection-lost" })]);
    expect(await take()).toBeNull();
  });
});
