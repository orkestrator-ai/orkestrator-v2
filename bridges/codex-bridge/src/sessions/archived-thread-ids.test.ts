import { describe, expect, test } from "bun:test";
import { AppServerRpcError } from "../app-server/errors.js";
import type { ListThreadsOptions, ListThreadsResult } from "../engine/types.js";
import { listArchivedThreads, MAX_TARGETED_ARCHIVE_LOOKUP_IDS } from "./archived-thread-ids.js";

function lister(archivedIds: Set<string>, refuseIncluded = false) {
  const calls: ListThreadsOptions[] = [];
  return {
    calls,
    async listThreads(options: ListThreadsOptions = {}): Promise<ListThreadsResult> {
      calls.push(options);
      if (refuseIncluded && options.includedThreadIds) {
        throw new AppServerRpcError("thread/list", { code: -32602, message: "invalid params" });
      }
      const ids = options.includedThreadIds
        ? options.includedThreadIds.filter((id) => archivedIds.has(id))
        : [...archivedIds];
      return {
        threads: ids.map((id) => ({ id, handle: id, source: undefined }) as never),
        nextCursor: null,
        supported: true,
      };
    },
  };
}

describe("listArchivedThreads", () => {
  test("asks in chunks of at most 100 ids", async () => {
    const candidates = Array.from({ length: 250 }, (_, index) => `t-${index}`);
    const engine = lister(new Set(["t-5", "t-180", "not-a-candidate"]));
    const archived = await listArchivedThreads(engine, "/ws", candidates);
    expect([...archived.ids].sort()).toEqual(["t-180", "t-5"]);
    expect(engine.calls.map((call) => call.includedThreadIds?.length)).toEqual([100, 100, 50]);
    expect(engine.calls.every((call) => call.onlyArchived === true && call.cwd === "/ws")).toBe(
      true,
    );
  });

  test("no candidates means no request at all", async () => {
    const engine = lister(new Set(["t-1"]));
    expect((await listArchivedThreads(engine, "/ws", [])).ids.size).toBe(0);
    expect(engine.calls).toEqual([]);
  });

  test("too many candidates, or none given, read the full listing", async () => {
    const many = Array.from({ length: MAX_TARGETED_ARCHIVE_LOOKUP_IDS + 1 }, (_, i) => `t-${i}`);
    const engine = lister(new Set(["t-1", "other"]));
    expect([...(await listArchivedThreads(engine, "/ws", many)).ids].sort()).toEqual([
      "other",
      "t-1",
    ]);
    expect((await listArchivedThreads(engine, "/ws")).ids.size).toBe(2);
    expect(engine.calls.every((call) => call.includedThreadIds === undefined)).toBe(true);
  });

  test("a refused parameter falls back to the full listing", async () => {
    const engine = lister(new Set(["t-1", "other"]), true);
    const archived = await listArchivedThreads(engine, "/ws", ["t-1", "t-2"]);
    expect([...archived.ids].sort()).toEqual(["other", "t-1"]);
    expect(engine.calls.map((call) => call.includedThreadIds?.length)).toEqual([2, undefined]);
  });

  test("any other failure keeps what was read and does not retry", async () => {
    const engine = lister(new Set());
    engine.listThreads = async () => {
      throw new Error("process exited");
    };
    expect((await listArchivedThreads(engine, "/ws", ["t-1"])).ids.size).toBe(0);
  });
});
