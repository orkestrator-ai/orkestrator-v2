/**
 * The progressive read's "does the preview fill the window?" check: the same
 * decision as before, measured once per provider revision.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  createProviderStub,
  waitForCondition,
  withService,
} from "./service-projection-test-support.js";
import { nativeAgentSessionStorageKey } from "./service-shared.js";
import { collaborators } from "./service-test-collaborators.js";

const liveWindow = { messages: 100, targetBytes: 512 * 1024 } as const;

interface Identity {
  environmentId: string;
  agent: "opencode";
  logicalSessionKey: string;
}

function row(id: string, content: string) {
  return { id, role: "assistant", content, parts: [], createdAt: "2026-11-10T00:00:00.000Z" };
}

const stringify = JSON.stringify;
afterEach(() => {
  mock.restore();
});

/** Counts `JSON.stringify` calls on exactly the arrays a provider stub handed out. */
function countWindowMeasurements(windows: Set<unknown>): { count: number } {
  const counter = { count: 0 };
  spyOn(JSON, "stringify").mockImplementation(((value: unknown, ...rest: unknown[]) => {
    if (windows.has(value)) counter.count += 1;
    return (stringify as (...args: unknown[]) => string)(value, ...rest);
  }) as typeof JSON.stringify);
  return counter;
}

async function pollIncompletePreview(content: string) {
  let revision = 1;
  const windows = new Set<unknown>();
  const messages = mock(async () => [row("prompt", "first"), row("response", content)]);
  const stub = createProviderStub("opencode", {
    interactiveSnapshot: async () => {
      const window = [row("response", content)];
      windows.add(window);
      return {
        status: "idle" as const,
        messages: window,
        messagesComplete: false,
        providerRevision: revision,
      };
    },
    messages,
  });
  return {
    stub,
    windows,
    messages,
    /** A new provider revision, which the next read sees once the projection is invalidated. */
    bump: (service: Parameters<typeof collaborators>[0], identity: Identity) => {
      revision += 1;
      collaborators(service).projections.invalidateProjection(
        nativeAgentSessionStorageKey(
          identity.environmentId,
          identity.agent,
          identity.logicalSessionKey,
        ),
      );
    },
  };
}

describe("progressive preview fill check", () => {
  test("a preview that fills the window by bytes is measured once per revision and never recovered", async () => {
    const preview = await pollIncompletePreview("x".repeat(600 * 1024));
    const measured = countWindowMeasurements(preview.windows);
    await withService(
      { prefix: "orkestrator-preview-fill-full-", provider: async () => preview.stub.provider },
      async ({ service }) => {
        const identity: Identity = {
          environmentId: "env-1",
          agent: "opencode",
          logicalSessionKey: "env-env-1:preview-fill-full",
        };
        await service.ensureSession(identity);
        const read = () => service.getTranscriptUpdate({ ...identity, viewVersion: 1, liveWindow });
        for (let poll = 0; poll < 4; poll += 1) await read();
        expect(measured.count).toBe(1);
        preview.bump(service, identity);
        await read();
        await read();
        expect(measured.count).toBe(2);
        // Filling the window by bytes means the bridge cut it; nothing to recover.
        const gauges = collaborators(service).projections.cacheGauges();
        expect(gauges.progressiveHydrations).toBe(0);
        expect(gauges.progressiveHydrationTimers).toBe(0);
        expect(preview.messages).not.toHaveBeenCalled();
        expect(collaborators(service).projections.cacheGauges().progressivePreviewFills).toBe(1);
      },
    );
  });

  test("a short preview still schedules one recovery per revision without re-measuring", async () => {
    const preview = await pollIncompletePreview("short");
    const measured = countWindowMeasurements(preview.windows);
    await withService(
      { prefix: "orkestrator-preview-fill-short-", provider: async () => preview.stub.provider },
      async ({ service }) => {
        const identity: Identity = {
          environmentId: "env-1",
          agent: "opencode",
          logicalSessionKey: "env-env-1:preview-fill-short",
        };
        await service.ensureSession(identity);
        const read = () => service.getTranscriptUpdate({ ...identity, viewVersion: 1, liveWindow });
        await read();
        await waitForCondition(() => preview.messages.mock.calls.length === 1);
        const recovered = await read();
        expect(recovered.status).toBe("snapshot");
        if (recovered.status !== "snapshot") throw new Error("expected a snapshot");
        expect(recovered.value.messages.map((message) => (message as { id: string }).id)).toEqual([
          "prompt",
          "response",
        ]);
        await read();
        // A read the cached view answers refreshes from the provider behind it.
        // Let that revision-1 refresh settle before the bump, or it lands after
        // the invalidation and is measured as if it were new.
        await waitForCondition(() => {
          const gauges = collaborators(service).projections.cacheGauges();
          return gauges.progressiveReads === 0 && gauges.progressiveTrailing === 0;
        });
        expect(measured.count).toBe(1);
        expect(preview.messages).toHaveBeenCalledTimes(1);

        // A cached answer refreshes in the background. Let that read finish
        // first: one still in flight would read the bumped revision before the
        // invalidation fences it, and measure that revision a second time.
        await waitForCondition(() => {
          const gauges = collaborators(service).projections.cacheGauges();
          return gauges.progressiveReads === 0 && gauges.progressiveTrailing === 0;
        });
        expect(measured.count).toBe(1);
        preview.bump(service, identity);
        await read();
        await waitForCondition(() => preview.messages.mock.calls.length === 2);
        expect(measured.count).toBe(2);
      },
    );
  });

  test("a read the session outran schedules no recovery; the covering read recovers the latest preview", async () => {
    let revision = 1;
    let gate: Promise<void> | undefined;
    let entered: (() => void) | undefined;
    // Which revision each window the provider handed out belongs to.
    const windowRevision = new Map<unknown, number>();
    const messages = mock(async () => [
      row("prompt", "first"),
      row("response", `short-${revision}`),
    ]);
    const stub = createProviderStub("opencode", {
      interactiveSnapshot: async () => {
        // The revision this read captured before it paused.
        const captured = revision;
        entered?.();
        await gate;
        const window = [row("response", `short-${captured}`)];
        windowRevision.set(window, captured);
        return {
          status: "idle" as const,
          messages: window,
          messagesComplete: false,
          providerRevision: captured,
        };
      },
      messages,
    });
    const measured = new Map<number, number>();
    spyOn(JSON, "stringify").mockImplementation(((value: unknown, ...rest: unknown[]) => {
      const owner = windowRevision.get(value);
      if (owner !== undefined) measured.set(owner, (measured.get(owner) ?? 0) + 1);
      return (stringify as (...args: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify);
    await withService(
      { prefix: "orkestrator-preview-fill-outran-", provider: async () => stub.provider },
      async ({ service }) => {
        const identity: Identity = {
          environmentId: "env-1",
          agent: "opencode",
          logicalSessionKey: "env-env-1:preview-fill-outran",
        };
        await service.ensureSession(identity);
        const read = () => service.getTranscriptUpdate({ ...identity, viewVersion: 1, liveWindow });
        let release: (() => void) | undefined;
        gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const reached = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const stale = read();
        await reached;
        // A new provider revision invalidates the projection mid-read.
        revision += 1;
        collaborators(service).projections.invalidateProjection(
          nativeAgentSessionStorageKey(
            identity.environmentId,
            identity.agent,
            identity.logicalSessionKey,
          ),
        );
        gate = undefined;
        entered = undefined;
        release?.();
        await stale;

        // The covering read schedules exactly one recovery, for the current
        // revision; the superseded read neither measured its window nor
        // scheduled one of its own.
        await read();
        await waitForCondition(() => messages.mock.calls.length === 1);
        const recovered = await read();
        expect(recovered.status).toBe("snapshot");
        if (recovered.status !== "snapshot") throw new Error("expected a snapshot");
        expect(
          recovered.value.messages.map((message) => (message as { content: string }).content),
        ).toEqual(["first", "short-2"]);
        expect(messages).toHaveBeenCalledTimes(1);
        expect(measured.get(1) ?? 0).toBe(0);
        expect(measured.get(2)).toBe(1);
      },
    );
  });
});
