import { afterEach, describe, expect, test } from "bun:test";
import { CREDENTIAL_ANY_TAB } from "@orkestrator/protocol/agent-credentials";
import type { ResourceChange } from "@orkestrator/protocol/resource-events";
import type { Environment } from "../models.js";
import type { ResourceChangeListener } from "../storage/index.js";
import { PendingUserRequestTracker, pendingUserRequests } from "./pending-requests.js";

const NOW = Date.UTC(2026, 11, 1, 9);
const at = new Date(NOW).toISOString();

function world() {
  const live = {
    credentials: [] as Record<string, unknown>[],
    cards: [] as Record<string, unknown>[],
    prompts: [] as Record<string, unknown>[],
  };
  const sources = {
    credentials: { tabSnapshot: () => ({ requests: live.credentials }) },
    richInteractions: { listForConversation: () => live.cards.map((request) => ({ request })) },
    humanPrompts: { list: () => live.prompts },
  } as unknown as ConstructorParameters<typeof PendingUserRequestTracker>[1];
  const records = new Map<string, Environment>();
  const listeners = new Set<ResourceChangeListener>();
  const writes: string[] = [];
  const failures: Error[] = [];
  const storage = {
    addResourceChangeListener(listener: ResourceChangeListener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getEnvironment: async (id: string) => records.get(id),
    loadEnvironments: async () => Array.from(records.values()),
    setEnvironmentPendingUserRequests: async (
      id: string,
      requests: NonNullable<Environment["pendingUserRequests"]>,
    ) => {
      const failure = failures.shift();
      if (failure) throw failure;
      writes.push(id);
      records.set(id, { ...records.get(id)!, pendingUserRequests: requests });
    },
  };
  const change = (resource: ResourceChange["resource"], id: string) => {
    for (const listener of listeners) listener({ resource, id } as ResourceChange);
  };
  return { live, sources, records, listeners, writes, failures, storage, change };
}

const credential = (extra: Record<string, unknown> = {}) => ({
  id: "c1",
  tabId: "tab",
  state: "pending",
  label: "Deploy key",
  createdAt: NOW,
  expiresAt: NOW + 60_000,
  ...extra,
});
const card = (extra: Record<string, unknown> = {}) => ({
  interactionId: "i1",
  origin: "agent",
  state: "open",
  submissions: 0,
  actions: [{}],
  title: "Private title",
  owner: { environmentId: "e", logicalSessionKey: "env-e:chat" },
  createdAt: at,
  ...extra,
});
const prompt = { id: "session:call", environmentId: "e", tabId: "shell", since: at };

test("only what the user can still answer is listed, without its contents", () => {
  const { live, sources } = world();
  live.credentials = [
    credential(),
    credential({ id: "any", tabId: CREDENTIAL_ANY_TAB }),
    credential({ id: "expired", expiresAt: NOW }),
    credential({ id: "granted", state: "granted" }),
  ];
  live.cards = [
    card({ expiresAt: new Date(NOW + 5_000).toISOString() }),
    card({ interactionId: "answered", submissions: 1 }),
    card({ interactionId: "mine", origin: "user" }),
    card({ interactionId: "closed", state: "closed" }),
    card({ interactionId: "notice", actions: [] }),
  ];
  live.prompts = [{ ...prompt, prompt: { text: "Enter WXYZ-1234" } }];
  const { requests, expiresAt } = pendingUserRequests(sources, "e", NOW);
  expect(requests).toEqual([
    { id: "card:i1", kind: "card", tabId: "chat", since: at },
    { id: "credential:any", kind: "credential", since: at },
    { id: "credential:c1", kind: "credential", tabId: "tab", since: at },
    { id: expect.stringMatching(/^shell:[0-9a-f]{32}$/), kind: "shell", tabId: "shell", since: at },
  ]);
  expect(expiresAt).toBe(NOW + 5_000);
  expect(JSON.stringify(requests)).not.toMatch(/Private|WXYZ|Deploy/);
});

describe("the tracker", () => {
  let tracker: PendingUserRequestTracker | undefined;
  afterEach(() => tracker?.stop());

  test("records a request and its answer, and clears what a restart left behind", async () => {
    const { live, sources, records, listeners, writes, storage, change } = world();
    const stale = [{ id: "shell:gone", kind: "shell" as const, tabId: "t", since: at }];
    records.set("e", { id: "e", pendingUserRequests: stale } as Environment);
    records.set("quiet", { id: "quiet" } as Environment);
    tracker = new PendingUserRequestTracker(storage, sources, () => NOW);
    await tracker.start();
    expect(records.get("e")!.pendingUserRequests).toEqual([]);
    expect(writes).toEqual(["e"]);

    live.credentials = [credential()];
    change("credential", "e");
    // Neither an environment nor a tracked change.
    change("credential", "connections");
    change("environment", "quiet");
    await tracker.settled();
    expect(records.get("e")!.pendingUserRequests).toMatchObject([{ id: "credential:c1" }]);
    change("credential", "e");
    await tracker.settled();
    expect(writes).toEqual(["e", "e"]);

    live.credentials = [];
    change("credential", "e");
    await tracker.settled();
    expect(records.get("e")!.pendingUserRequests).toEqual([]);
    tracker.stop();
    expect(listeners.size).toBe(0);
  });

  test("a card that expires is cleared though nothing announces it, and a failed write is retried", async () => {
    const { live, sources, records, storage, failures, change } = world();
    let now = NOW;
    const armed: { run: () => void; ms: number }[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((run: () => void, ms: number) => {
      armed.push({ run, ms });
      return realSetTimeout(() => undefined, 0);
    }) as unknown as typeof setTimeout;
    try {
      records.set("e", { id: "e" } as Environment);
      tracker = new PendingUserRequestTracker(storage, sources, () => now);
      await tracker.start();
      expect(armed).toEqual([]);
      live.cards = [card({ expiresAt: new Date(NOW + 60_000).toISOString() })];
      failures.push(new Error("locked"));
      change("rich-interaction", "e");
      await tracker.settled();
      expect(records.get("e")!.pendingUserRequests).toBeUndefined();
      now += armed.at(-1)!.ms;
      armed.at(-1)!.run();
      await tracker.settled();
      expect(records.get("e")!.pendingUserRequests).toMatchObject([{ id: "card:i1" }]);
      expect(now + armed.at(-1)!.ms).toBeGreaterThan(NOW + 60_000);
      now += armed.at(-1)!.ms;
      armed.at(-1)!.run();
      await tracker.settled();
      expect(records.get("e")!.pendingUserRequests).toEqual([]);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });
});
