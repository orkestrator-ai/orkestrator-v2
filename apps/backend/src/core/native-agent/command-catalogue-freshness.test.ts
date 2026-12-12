/**
 * 2035: a catalogue whose bridge pushes every change through its revision is
 * re-read when the session snapshot's `commandRevision` moves, not on the
 * 30 s TTL; a bridge whose revision does not cover every change keeps the TTL
 * as its unconditional floor.
 */
import { describe, expect, mock, test } from "bun:test";
import type { NativeAgentSlashCommand } from "@orkestrator/protocol/native-agent";
import type {
  NativeAgentRuntimeProvider,
  ProviderCommandCatalogue,
} from "../agent-provider-contract.js";
import {
  COMMAND_CATALOGUE_PUSH_FLOOR_MS,
  COMMAND_CATALOGUE_TTL_MS,
  NativeAgentCommandCatalogueCache,
  commandCatalogueKey,
} from "./command-catalogue.js";

const KEY = commandCatalogueKey("env-1", "grok", "session-1");
/** How often an open view's discovery section asks the cache again. */
const DISCOVERY_RENEWAL_MS = 30_000;

function row(name: string): NativeAgentSlashCommand {
  return {
    name,
    source: "project",
    id: `test:${name}`,
    executionKind: "provider-prompt",
    bindingRevision: `rev:${name}`,
  };
}

function setup(answer: () => ProviderCommandCatalogue) {
  let now = 1_000;
  const cache = new NativeAgentCommandCatalogueCache({
    now: () => now,
    announce: () => undefined,
    firstReadBudgetMs: 20,
  });
  const read = mock(async () => answer());
  const provider = { commandCatalogue: read } as unknown as NativeAgentRuntimeProvider;
  /**
   * An idle open session for `durationMs`: the view renews its discovery
   * section every 30 s, and every state read reports `revision`.
   */
  const idle = async (durationMs: number, revision: number | undefined) => {
    for (let elapsed = 0; elapsed < durationMs; elapsed += DISCOVERY_RENEWAL_MS) {
      now += DISCOVERY_RENEWAL_MS;
      if (revision !== undefined) {
        cache.observeProviderRevision(KEY, "env-1", provider, "session-1", revision);
      }
      await cache.read(KEY, "env-1", provider, "session-1");
      await cache.settle();
    }
  };
  return { cache, read, provider, idle };
}

describe("command catalogue reads follow the bridge's revision (2035)", () => {
  test("an unchanged pushed revision causes no commands read", async () => {
    const { cache, read, provider, idle } = setup(() => ({
      enhanced: true,
      status: "ready",
      commands: [row("/review")],
      revision: 4,
      freshness: "push",
    }));
    await cache.read(KEY, "env-1", provider, "session-1");
    await cache.settle();
    expect(read).toHaveBeenCalledTimes(1);
    // Nine idle minutes of discovery renewals and state reads: no request.
    await idle(9 * 60_000, 4);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("a moved revision causes exactly one read", async () => {
    let revision = 4;
    const { cache, read, provider, idle } = setup(() => ({
      enhanced: true,
      status: "ready",
      commands: [row("/review"), ...(revision > 4 ? [row("/plan")] : [])],
      revision,
      freshness: "push",
    }));
    await cache.read(KEY, "env-1", provider, "session-1");
    await cache.settle();
    revision = 5;
    await idle(DISCOVERY_RENEWAL_MS, 5);
    expect(read).toHaveBeenCalledTimes(2);
    expect(cache.peek(KEY)?.commands.map((command) => command.name)).toEqual(["/review", "/plan"]);
    await idle(5 * 60_000, 5);
    expect(read).toHaveBeenCalledTimes(2);
  });

  test("a bridge with no revision is read at the floor interval", async () => {
    const { cache, read, provider, idle } = setup(() => ({
      enhanced: true,
      status: "ready",
      commands: [row("/review")],
    }));
    await cache.read(KEY, "env-1", provider, "session-1");
    await cache.settle();
    await idle(5 * 60_000, undefined);
    // One read per TTL: ten in five minutes after the first.
    expect(COMMAND_CATALOGUE_TTL_MS).toBe(30_000);
    expect(read).toHaveBeenCalledTimes(11);
  });

  test("a revision the bridge says does not cover every change keeps the TTL", async () => {
    // Claude, Codex and Pi: a skill or template edited on disk is found only
    // by reading, so their catalogues stay on the 30 s floor.
    const { cache, read, provider, idle } = setup(() => ({
      enhanced: true,
      status: "ready",
      commands: [row("/review")],
      revision: 4,
      freshness: "ttl",
    }));
    await cache.read(KEY, "env-1", provider, "session-1");
    await cache.settle();
    await idle(5 * 60_000, 4);
    expect(read).toHaveBeenCalledTimes(11);
  });

  test("reads for an idle session fall to the push floor, by count", async () => {
    const pushed = setup(() => ({
      enhanced: true,
      status: "ready",
      commands: [row("/review")],
      revision: 4,
      freshness: "push",
    }));
    const unsupported = setup(() => ({ enhanced: true, status: "unsupported", commands: [] }));
    for (const { cache, provider } of [pushed, unsupported]) {
      await cache.read(KEY, "env-1", provider, "session-1");
      await cache.settle();
    }
    // Thirty idle minutes: 60 reads at the old 30 s TTL, three at the floor.
    await pushed.idle(30 * 60_000, 4);
    await unsupported.idle(30 * 60_000, undefined);
    const floors = (30 * 60_000) / COMMAND_CATALOGUE_PUSH_FLOOR_MS;
    expect(pushed.read).toHaveBeenCalledTimes(1 + floors);
    expect(unsupported.read).toHaveBeenCalledTimes(1 + floors);
  });

  test("a failed read is never a ready empty list and retries on its backoff", async () => {
    let fail = false;
    const { cache, read, provider, idle } = setup(() => {
      if (fail) throw new Error("bridge unreachable");
      return {
        enhanced: true,
        status: "ready",
        commands: [row("/review")],
        revision: 4,
        freshness: "push",
      };
    });
    await cache.read(KEY, "env-1", provider, "session-1");
    await cache.settle();
    fail = true;
    await idle(DISCOVERY_RENEWAL_MS, 5);
    expect(read).toHaveBeenCalledTimes(2);
    expect(cache.peek(KEY)?.state.status).toBe("stale");
    expect(cache.peek(KEY)?.commands.map((command) => command.name)).toEqual(["/review"]);
  });
});
