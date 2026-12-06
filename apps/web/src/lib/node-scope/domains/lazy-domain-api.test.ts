import { expect, mock, test } from "bun:test";
import { graphsClient } from "@orkestrator/protocol/contract/domains/graphs";
import { webAnnotationsClient } from "@orkestrator/protocol/contract/domains/web-annotations";
import type { BackendClient } from "@/lib/backend/client";
import { createSignal } from "@/lib/node-scope/signal";
import { lazyDomainApi } from "./lazy-domain-api";

function client() {
  const response = { status: "unchanged", revision: 1 } as const;
  const invoke = mock(async () => response);
  const invokeRaw: BackendClient["invokeRaw"] = <T>() => invoke() as Promise<T>;
  return { response, invoke, invokeRaw };
}

test("callers share one pending load and can retry after a failed chunk", async () => {
  const { invoke, invokeRaw, response } = client();
  const load = mock(async () => graphsClient);
  const error = new Error("Chunk unavailable");
  load.mockRejectedValueOnce(error);
  const api = lazyDomainApi({ invokeRaw }, load);
  const args = { runId: "run-1" };
  const failed = await Promise.allSettled([api.graph_run_get(args), api.graph_run_get(args)]);
  expect(failed).toEqual([
    { status: "rejected", reason: error },
    { status: "rejected", reason: error },
  ]);
  expect(load).toHaveBeenCalledTimes(1);
  expect(invoke).not.toHaveBeenCalled();
  await expect(api.graph_run_get(args)).resolves.toBe(response);
  expect(load).toHaveBeenCalledTimes(2);
  const next = api.graph_run_get(args);
  expect(invoke).toHaveBeenCalledTimes(2);
  await next;
});

test("unknown commands reject and metadata is excluded from the lazy type", async () => {
  const { invoke, invokeRaw } = client();
  const api = lazyDomainApi({ invokeRaw }, async () => webAnnotationsClient);
  expect(typeof api.run).toBe("function");
  // @ts-expect-error The adapter's version is deliberately absent from the lazy API.
  void api.version;
  const untyped = api as unknown as Record<string, () => Promise<unknown>>;
  await expect(untyped.missing!()).rejects.toThrow("No domain command missing");
  expect(invoke).not.toHaveBeenCalled();
});

test("a missing negotiated adapter rejects on both cold and warm calls", async () => {
  const { invoke, invokeRaw } = client();
  const connection: BackendClient = {
    invokeRaw,
    domains: createSignal({ graphs: { min: 99, max: 99 } }),
  };
  const api = lazyDomainApi(connection, async () => graphsClient);
  for (let index = 0; index < 2; index += 1) {
    await expect(api.graph_run_get({ runId: "run-1" })).rejects.toMatchObject({
      code: "unsupported-version",
    });
  }
  expect(invoke).not.toHaveBeenCalled();
});
