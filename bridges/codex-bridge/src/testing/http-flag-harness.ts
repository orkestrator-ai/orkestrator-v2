/**
 * Drives the bridge's HTTP surface in a fresh process and prints the result as
 * JSON on stdout.
 *
 * A separate process is required, not merely convenient: `index.ts` builds its
 * engine and spawns the app-server child at module load, so a test that has
 * already imported it cannot get a fresh one. Spawning is the only way to exercise
 * the real startup path end to end.
 *
 * Invoked by `app-server-http.test.ts`; not part of the shipped bundle.
 */
// Must precede ../index.js, which removes the token from process.env.
import { capturedCodexBridgeToken } from "./captured-bridge-token.js";
import { PARENT_PID_ENV, parseParentPid } from "@orkestrator/protocol/parent-watchdog";
import { app } from "../index.js";
import { resolveHttpHarnessReadyProbeConfig } from "./http-flag-harness-config.js";

interface StepResult {
  step: string;
  status: number;
  body: unknown;
}

async function main(): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const bridgeToken = capturedCodexBridgeToken;
  if (!bridgeToken) {
    throw new Error("CODEX_BRIDGE_TOKEN is required by the HTTP harness");
  }
  const request = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("X-Orkestrator-Codex-Token", bridgeToken);
    return app.request(path, { ...init, headers });
  };
  const record = async (step: string, response: Response) => {
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Keep the raw text for the assertion to report.
    }
    results.push({ step, status: response.status, body });
    return body as Record<string, unknown>;
  };

  // Wait for the engine to finish its handshake; index.ts starts it in the
  // background so the HTTP server is up even if the child is slow.
  const readyProbe = resolveHttpHarnessReadyProbeConfig(
    process.env.CODEX_BRIDGE_HTTP_HARNESS_READY_TIMEOUT_MS,
  );
  let ready = false;
  let lastState = "unknown";
  for (let attempt = 0; attempt < readyProbe.attempts; attempt += 1) {
    const health = (await (await app.request("/global/health")).json()) as {
      appServer?: { state?: string };
      engine?: string;
    };
    if (health.engine !== "app-server") {
      throw new Error(`Expected app-server engine, received ${String(health.engine)}`);
    }
    lastState = health.appServer?.state ?? "missing";
    if (lastState === "ready") {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, readyProbe.pollIntervalMs));
  }
  if (!ready) {
    throw new Error(
      `app-server did not become ready within ${readyProbe.timeoutMs / 1_000} seconds (last state: ${lastState})`,
    );
  }

  await record("health", await app.request("/global/health"));
  if (process.env.FAKE_CODEX_SCRIPT === "account-read-fails") {
    await record("auth", await request("/global/auth"));
    return results;
  }
  await record("models", await request("/global/models"));

  const created = await record(
    "create",
    await request("/session/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "build" }),
    }),
  );
  const sessionId = String(created.sessionId ?? "");
  if (!sessionId) {
    throw new Error("session creation returned no sessionId");
  }

  await record(
    "prompt",
    await request(`/session/${sessionId}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "hello from the harness", requestId: "req-http-1" }),
    }),
  );

  // Let the scripted turn's notifications land.
  await new Promise((resolve) => setTimeout(resolve, 250));

  await record("messages", await request(`/session/${sessionId}/messages`));
  await record("status", await request(`/session/${sessionId}/status`));
  await record(
    "config-update",
    await request(`/session/${sessionId}/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "fake-model",
        modelReasoningEffort: "high",
        mode: "plan",
        fastMode: true,
      }),
    }),
  );
  await record("config-read", await request(`/session/${sessionId}/config`));

  // A duplicate request id must not run a second turn.
  await record(
    "duplicate-prompt",
    await request(`/session/${sessionId}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "hello from the harness", requestId: "req-http-1" }),
    }),
  );

  await record("close", await request(`/session/${sessionId}/close`, { method: "POST" }));

  return results;
}

function printResults(results: StepResult[]): void {
  const parentPid = parseParentPid(process.env[PARENT_PID_ENV]);
  process.stdout.write(`${JSON.stringify({ engine: "app-server", parentPid, results })}\n`);
  process.exit(0);
}

// index.ts drains the engine and exits 0 on these signals, before main() can
// print a result. Say so, so an interrupted run is not mistaken for a failed
// handshake (flake 0233).
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    process.stderr.write(`[http-flag-harness] received ${signal}; exiting without a result\n`);
  });
}

main()
  .then(printResults)
  .catch((error: unknown) => {
    process.stdout.write(
      `${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`,
    );
    process.exit(1);
  });
