import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { nativeFetch, sharedBridge, temporaryDirectory, waitFor } from "./acp-test-harness.js";

// One Grok bridge for the file; each test opens its own session.
const shared = sharedBridge({ ACP_PROVIDER: "grok" });

describe("policy continuation through HTTP completion", () => {
  test.each([false, true])(
    "structured recovery and terminal journal (exhausted=%s)",
    async (exhausted) => {
      await shared.agentEnv({ FAKE_ACP_POLICY_EXHAUST: exhausted ? "1" : "0" });
      const { base, headers } = shared;
      const { id } = (await nativeFetch(`${base}/session/create`, {
        method: "POST",
        headers,
        body: JSON.stringify({ readOnly: true }),
      }).then((r) => r.json())) as { id: string };
      shared.track(id);
      const requestId = "policy-structured";
      const response = await nativeFetch(`${base}/session/${id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          prompt: "POLICYDENIAL:report",
          requestId,
          readOnly: true,
          outputSchema: { type: "object" },
        }),
      });
      expect(response.status).toBe(202);
      const journal = await waitFor(
        () =>
          nativeFetch(`${base}/session/${id}/dispatch?requestId=${requestId}`, { headers }).then(
            (r) => r.json(),
          ) as Promise<{ turn?: { state: string; error?: string } }>,
        (value) => value.turn !== undefined,
      );
      if (exhausted) {
        expect(journal.turn?.error).toMatch(
          /kept ending the turn on tool calls this session's policy refuses/,
        );
      } else {
        expect(journal.turn).toEqual({ state: "completed" });
        const result = await nativeFetch(
          `${base}/session/${id}/structured-output?requestId=${requestId}`,
          { headers },
        ).then((r) => r.json());
        expect(result).toMatchObject({ structuredOutput: { ok: true, value: { ok: true } } });
        const session = await nativeFetch(`${base}/session/${id}`, { headers }).then((r) =>
          r.json(),
        );
        expect(session).toMatchObject({
          contextUsage: {
            usedTokens: 80,
            lastTurnTokens: 42,
            sessionTokens: 42,
            costUsd: 0.3,
          },
        });
      }
    },
  );
});

test("Grok tool profile follows read-only create and reattach, and is removed on close", async () => {
  const argsFile = join(await temporaryDirectory(), "args.jsonl");
  await shared.agentEnv({ FAKE_ACP_ARGS_FILE: argsFile });
  const { base, headers } = shared;
  const { id } = (await nativeFetch(`${base}/session/create`, {
    method: "POST",
    headers,
    body: JSON.stringify({ readOnly: true }),
  }).then((r) => r.json())) as { id: string };
  const readArgs = async () =>
    (await fs.readFile(argsFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
  const profilePath = (args: string[]) => args[args.indexOf("--agent-profile") + 1]!;
  const first = (await readArgs()).at(-1)!;
  expect(first).toContain("--no-leader");
  const path = profilePath(first);
  const profile = await fs.readFile(path, "utf8");
  for (const tool of ["write", "search_replace", "run_terminal_cmd", "Agent", "monitor"]) {
    expect(profile).toContain(`  - ${tool}\n`);
  }
  for (const readOnly of [false, true]) {
    expect(
      (
        await nativeFetch(`${base}/session/${id}/prompt`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "DIRECT:done", readOnly }),
        })
      ).status,
    ).toBe(202);
    await waitFor(
      () =>
        nativeFetch(`${base}/session/${id}/status`, { headers }).then((r) => r.json()) as Promise<{
          status: string;
        }>,
      (state) => state.status === "idle",
    );
    const args = (await readArgs()).at(-1)!;
    expect(args.includes("--agent-profile")).toBe(readOnly);
  }
  expect(await fs.stat(path).catch(() => null)).toBeNull();
  const finalPath = profilePath((await readArgs()).at(-1)!);
  expect(
    (await nativeFetch(`${base}/session/${id}/close`, { method: "POST", headers })).status,
  ).toBe(200);
  expect(await fs.stat(finalPath).catch(() => null)).toBeNull();
});

test("a person's Plan prompt parks its plan; a guarded Build prompt before or after it does not", async () => {
  const { base, headers } = shared;
  await shared.agentEnv({});
  const { id } = (await nativeFetch(`${base}/session/create`, {
    method: "POST",
    headers,
    body: JSON.stringify({}),
  }).then((r) => r.json())) as { id: string };
  shared.track(id);
  const get = <T>(path: string) =>
    nativeFetch(`${base}/session/${id}${path}`, { headers }).then((r) => r.json()) as Promise<T>;
  const plans = async () =>
    (await get<{ interactions: { id: string; kind: string }[] }>("/interactions")).interactions;
  const prompt = async (mode: "build" | "plan") => {
    const response = await nativeFetch(`${base}/session/${id}/prompt`, {
      method: "POST",
      headers,
      // Both carry the guard: which mode the turn runs in decides whether it applies.
      body: JSON.stringify({ prompt: "PLANEXIT", mode, preventPlanMode: true }),
    });
    expect(response.status).toBe(202);
  };
  const settled = () =>
    waitFor(
      () => get<{ status: string }>("/status"),
      (state) => state.status === "idle",
    );

  await prompt("build");
  await settled();
  expect(await plans()).toEqual([]);

  // Switched to Plan by this very prompt.
  await prompt("plan");
  const [plan] = await waitFor(plans, (parked) => parked.length > 0);
  expect(plan).toMatchObject({ kind: "plan-approval" });
  const answered = await nativeFetch(`${base}/session/${id}/interactions/${plan!.id}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "approve" }),
  });
  expect(answered.status).toBe(200);
  await settled();

  await prompt("build");
  await settled();
  expect(await plans()).toEqual([]);
});

test("a guarded prompt without a mode builds in a tab whose agent switched itself to plan", async () => {
  const { base, headers } = shared;
  await shared.agentEnv({});
  const { id } = (await nativeFetch(`${base}/session/create`, {
    method: "POST",
    headers,
    body: JSON.stringify({}),
  }).then((r) => r.json())) as { id: string };
  shared.track(id);
  const get = <T>(path: string) =>
    nativeFetch(`${base}/session/${id}${path}`, { headers }).then((r) => r.json()) as Promise<T>;
  const mode = async () =>
    (await get<{ composer: { selectedModeId?: string } }>("")).composer.selectedModeId;
  const run = async (body: Record<string, unknown>) => {
    const response = await nativeFetch(`${base}/session/${id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(202);
    await waitFor(
      () => get<{ status: string }>("/status"),
      (state) => state.status === "idle",
    );
  };

  await run({ prompt: "PLANSWITCH" });
  expect(await mode()).toBe("plan");

  await run({ prompt: "PLANEXIT", preventPlanMode: true });
  expect(await mode()).toBe("build");
  expect((await get<{ interactions: unknown[] }>("/interactions")).interactions).toEqual([]);
});
