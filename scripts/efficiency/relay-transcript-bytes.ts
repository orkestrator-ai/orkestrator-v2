#!/usr/bin/env bun
/**
 * A real relayed transcript read on two `dev:test` profiles (plan item 2009,
 * "Transcript baseline"). `relay-bytes.ts` covers the event streams and a
 * file-read surrogate; this covers the transcript a client opens through a
 * command node.
 *
 * `seed` gives the leaf profile one deterministic Pi conversation, with no
 * login and nothing billed: it serves a loopback OpenAI chat-completions
 * model, adds it to the leaf's own Pi `models.json` (under the profile's data
 * directory, never the host's `~/.pi`), creates a local environment and sends
 * `--turns` prompts. Each answer is `--chars` characters of a fixed slice of a
 * repository document, chosen by the turn's marker, so the same seed always
 * writes the same conversation. The seed metadata, including the sample
 * SHA-256, goes to `output/efficiency/relay-transcript-session-<leaf>.json`.
 *
 * `measure` attaches the leaf to the command node (as `relay-bytes.ts` does)
 * and reads that session's transcript the way a tab does on open
 * (`get_native_agent_transcript_update`, default live window, snapshot):
 * directly from the leaf with `identity`, and through the command node's relay
 * with `gzip, br` and with `identity`. It reports each read's wire bytes and
 * coding and SHA-256 digests. The three reads must yield the same stable
 * snapshot. Compare seeded workloads using the recorded sample SHA-256
 * and the same turn and reply-size settings. Older seeds lack the digest,
 * and seeds made from the retired report used different bytes.
 *
 *   bun scripts/efficiency/relay-transcript-bytes.ts seed --leaf r2009t-leaf
 *   bun scripts/efficiency/relay-transcript-bytes.ts measure \
 *     --command r2009t-cmd --leaf r2009t-leaf --label after
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { canonicalJson } from "@orkestrator/protocol/canonical-json";
import { isBackendId, type BackendId } from "@orkestrator/protocol/federation";
import { DEFAULT_NATIVE_AGENT_LIVE_WINDOW } from "@orkestrator/protocol/native-agent";
import { normalizeRuntimeProfileId } from "@orkestrator/protocol/node/runtime-profile-status";
import { loadRuntimeProfileSync } from "../../apps/desktop/electron/runtime-profile";
import {
  argument,
  attachBenchmarkLeaf,
  benchmarkLeafId,
  decoded,
  invoke,
  profileStatus,
  request,
  readRelaySample,
  token,
  waitForConnectedLeaf,
  type Raw,
} from "./relay-bytes";

const repositoryRoot = path.resolve(import.meta.dir, "../..");
const outputDirectory = path.join(repositoryRoot, "output/efficiency");
const PROVIDER = "relay-transcript-loopback";
const MODEL = "loop-1";
const TAB = "relay-transcript";
const MARKER = /\bRTX(\d+)\b/g;
const STREAM_CHUNK_CHARS = 512;

type Session = {
  leafBackendId: BackendId;
  environmentId: string;
  logicalSessionKey: string;
  agent: "pi";
  turns: number;
  sampleSha256?: string;
};

function sessionPath(directory: string, leaf: string): string {
  if (normalizeRuntimeProfileId(leaf) !== leaf) throw new Error("Invalid leaf profile name");
  return path.join(directory, `relay-transcript-session-${leaf}.json`);
}

export function saveSession(directory: string, leaf: string, session: Session): void {
  const file = sessionPath(directory, leaf);
  mkdirSync(directory, { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function readSession(directory: string, leaf: string): Session {
  const file = sessionPath(directory, leaf);
  if (!existsSync(file))
    throw new Error(`No transcript seed for ${leaf}. Seed this profile first.`);
  const session = JSON.parse(readFileSync(file, "utf8")) as Partial<Session> | null;
  if (
    !session ||
    !isBackendId(session.leafBackendId) ||
    typeof session.environmentId !== "string" ||
    !session.environmentId ||
    typeof session.logicalSessionKey !== "string" ||
    !session.logicalSessionKey ||
    session.agent !== "pi" ||
    typeof session.turns !== "number" ||
    !Number.isSafeInteger(session.turns) ||
    session.turns < 1 ||
    (session.sampleSha256 !== undefined &&
      (typeof session.sampleSha256 !== "string" || !/^[a-f0-9]{64}$/.test(session.sampleSha256)))
  ) {
    throw new Error(`Invalid transcript seed for ${leaf}. Seed this profile again.`);
  }
  return session as Session;
}

export function requireCredentialFreeSeedProfile(leaf: string, dataDir: string): void {
  const profile = loadRuntimeProfileSync(path.join(path.dirname(dataDir), "profile.json"));
  if (profile.id !== leaf || profile.flavor !== "agent-test" || profile.dataDir !== dataDir) {
    throw new Error("The leaf status and managed profile do not match");
  }
  if (profile.credentialSources.length !== 0) {
    throw new Error("The transcript seed requires a profile started with --no-agent-credentials");
  }
}

/**
 * The scripted answer to turn `turn` (1-based): `chars` characters of
 * `source`, starting where the previous turn's answer ended and wrapping.
 */
export function scriptedReply(source: string, turn: number, chars: number): string {
  if (!source) throw new Error("the scripted source is empty");
  if (!Number.isSafeInteger(turn) || turn < 1) throw new Error("turn must be a positive integer");
  let text = "";
  let offset = ((turn - 1) * chars) % source.length;
  while (text.length < chars) {
    text += source.slice(offset, offset + chars - text.length);
    offset = 0;
  }
  return text;
}

/** The last `RTX<n>` marker in the user messages of a chat-completions body. */
export function lastTurnMarker(messages: unknown): number | undefined {
  if (!Array.isArray(messages)) return undefined;
  let last: number | undefined;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const { role, content } = message as { role?: unknown; content?: unknown };
    if (role !== "user") continue;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part) => {
                const text = (part as { text?: unknown } | null)?.text;
                return typeof text === "string" ? text : "";
              })
              .join("\n")
          : "";
    for (const match of text.matchAll(MARKER)) last = Number(match[1]);
  }
  return last;
}

function chatChunk(
  id: string,
  delta: Record<string, unknown>,
  finish: string | null,
  usage?: object,
) {
  return `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: 0,
    model: MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;
}

export type ScriptedModel = {
  origin: string;
  /** Turns answered so far, by marker. */
  answered(): ReadonlySet<number>;
  stop(): void;
};

/** A loopback chat-completions model that streams `scriptedReply` for each turn. */
export async function startScriptedModel(source: string, chars: number): Promise<ScriptedModel> {
  if (!source || !Number.isSafeInteger(chars) || chars < 1) {
    throw new Error("The scripted model requires a source and a positive reply length");
  }
  const answered = new Set<number>();
  const json = (response: ServerResponse, status: number, value: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
  const server = createServer((incoming, response) => {
    const pathname = new URL(incoming.url ?? "/", "http://loopback").pathname;
    if (incoming.method === "GET" && pathname.endsWith("/models")) {
      json(response, 200, { object: "list", data: [{ id: MODEL, object: "model" }] });
      return;
    }
    if (incoming.method !== "POST" || !pathname.endsWith("/chat/completions")) {
      json(response, 404, { error: "not served" });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    incoming.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > 8 * 1024 * 1024) incoming.destroy();
      else chunks.push(chunk);
    });
    incoming.on("end", () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        json(response, 400, { error: "bad request" });
        return;
      }
      const body = parsed as { stream?: unknown; messages?: unknown } | null;
      if (!body || typeof body !== "object" || !Array.isArray(body.messages)) {
        json(response, 400, { error: "bad request" });
        return;
      }
      const turn = lastTurnMarker(body.messages);
      if (turn !== undefined && (!Number.isSafeInteger(turn) || turn < 1)) {
        json(response, 400, { error: "bad turn marker" });
        return;
      }
      const reply = turn === undefined ? "Acknowledged." : scriptedReply(source, turn, chars);
      if (turn !== undefined) answered.add(turn);
      const id = `chat-relay-transcript-${turn ?? 0}`;
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      if (body.stream !== true) {
        json(response, 200, {
          id,
          object: "chat.completion",
          created: 0,
          model: MODEL,
          choices: [
            { index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" },
          ],
          usage,
        });
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.write(chatChunk(id, { role: "assistant", content: "" }, null));
      for (let index = 0; index < reply.length; index += STREAM_CHUNK_CHARS) {
        response.write(
          chatChunk(id, { content: reply.slice(index, index + STREAM_CHUNK_CHARS) }, null),
        );
      }
      response.end(chatChunk(id, {}, "stop", usage) + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    answered: () => answered,
    stop: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** Adds the loopback provider to the leaf profile's own Pi `models.json`. */
function pointPiAt(dataDir: string, origin: string): void {
  const directory = path.join(dataDir, "agent-credentials", "home", ".pi", "agent");
  const file = path.join(directory, "models.json");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const existing = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as { providers?: Record<string, unknown> })
    : {};
  const config = {
    ...existing,
    providers: {
      ...existing.providers,
      [PROVIDER]: {
        name: "Relay transcript loopback",
        baseUrl: `${origin}/v1`,
        api: "openai-completions",
        // A literal placeholder: the only server it can reach is the loopback.
        apiKey: "relay-transcript-loopback-no-provider",
        compat: {
          supportsStore: false,
          supportsDeveloperRole: false,
          supportsReasoningEffort: false,
          supportsUsageInStreaming: true,
          maxTokensField: "max_tokens",
        },
        models: [
          {
            id: MODEL,
            name: "Loop 1",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 1_000_000,
            maxTokens: 64_000,
          },
        ],
      },
    },
  };
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function seed(): Promise<void> {
  const leaf = argument("leaf");
  const leafStatus = profileStatus(leaf);
  const turns = Number(argument("turns", "8"));
  const chars = Number(argument("chars", "24000"));
  if (!Number.isSafeInteger(turns) || turns < 1 || turns > 40) throw new Error("--turns 1..40");
  if (!Number.isSafeInteger(chars) || chars < 1 || chars > 200_000)
    throw new Error("--chars 1..200000");
  if (!leafStatus.dataDir || !leafStatus.testProject)
    throw new Error("The leaf profile needs a data directory and a fixture project");
  requireCredentialFreeSeedProfile(leaf, leafStatus.dataDir);
  const leafBase = leafStatus.browserUrl;
  const leafToken = token(leafStatus);
  const leafBackendId = await benchmarkLeafId(leafBase, leafToken);
  const call = <T>(command: string, args: Record<string, unknown> = {}) =>
    invoke<T>(leafBase, leafToken, command, args);

  const { bytes, sampleSha256 } = readRelaySample();
  const model = await startScriptedModel(bytes.toString("utf8"), chars);
  try {
    pointPiAt(leafStatus.dataDir, model.origin);
    const projects = await call<Array<{ id: string; localPath?: string | null }>>("get_projects");
    const project = projects.find((entry) => entry.localPath === leafStatus.testProject);
    if (!project) throw new Error("The leaf fixture project is not registered");
    const environment = await call<{ id: string }>("create_environment", {
      projectId: project.id,
      name: `relay-transcript-${Date.now()}`,
      environmentType: "local",
      networkAccessMode: "restricted",
    });
    await call("start_environment", { environmentId: environment.id });
    const identity = {
      environmentId: environment.id,
      agent: "pi" as const,
      logicalSessionKey: `env-${environment.id}:${TAB}`,
    };
    const modelId = `${PROVIDER}/${MODEL}`;
    await call("ensure_native_agent_session", { ...identity, model: modelId });
    for (let turn = 1; turn <= turns; turn += 1) {
      await call("dispatch_native_agent_prompt", {
        ...identity,
        prompt: `Relay transcript turn RTX${turn}. Reply with the scripted text.`,
        requestId: `relay-transcript-${environment.id}-${turn}`,
        model: modelId,
      });
      const until = Date.now() + 180_000;
      for (;;) {
        const state = await call<{ status: string; value?: { turn?: { phase?: string } } }>(
          "get_native_agent_session_state_update",
          { ...identity, viewVersion: 1, forceSnapshot: true },
        );
        const phase = state.value?.turn?.phase ?? state.status;
        if (phase === "error") throw new Error(`turn ${turn} failed`);
        if (model.answered().has(turn) && phase === "idle") break;
        if (Date.now() > until) throw new Error(`turn ${turn} did not finish`);
        await sleep(1_000);
      }
    }
    saveSession(outputDirectory, leaf, { ...identity, leafBackendId, turns, sampleSha256 });
    console.log(JSON.stringify({ seeded: { turns, charsPerReply: chars, sampleSha256 } }, null, 2));
  } finally {
    model.stop();
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

type TranscriptUpdate = {
  status?: string;
  token?: string;
  resetReason?: string;
  value?: { messages?: unknown[] };
};

function summarise(raw: Raw) {
  if (raw.status !== 200) throw new Error(`The transcript read answered ${raw.status}`);
  const body = decoded(raw).toString("utf8");
  // The envelope token and reset reason describe synchronization with this
  // process. Every field of the snapshot itself participates in comparison.
  const {
    token: _token,
    resetReason: _resetReason,
    ...snapshot
  } = (JSON.parse(body) as { result?: TranscriptUpdate }).result ?? {};
  const messages = snapshot.value?.messages;
  if (snapshot.status !== "snapshot" || !Array.isArray(messages))
    throw new Error(`The transcript read returned ${snapshot.status ?? "no status"}`);
  return {
    encoding: String(raw.headers["content-encoding"] ?? "identity"),
    wireBytes: raw.wire.byteLength,
    decodedBytes: Buffer.byteLength(body),
    messages: messages.length,
    messagesSha256: sha256(JSON.stringify(messages)),
    snapshotSha256: sha256(canonicalJson(snapshot)),
  };
}

export function compareTranscriptReads(direct: Raw, relayedCoded: Raw, relayedIdentity: Raw) {
  const summaries = {
    direct: summarise(direct),
    relayedCoded: summarise(relayedCoded),
    relayedIdentity: summarise(relayedIdentity),
  };
  for (const route of ["relayedCoded", "relayedIdentity"] as const) {
    if (summaries[route].snapshotSha256 !== summaries.direct.snapshotSha256) {
      throw new Error(`The ${route} transcript snapshot differs from the direct read`);
    }
  }
  return summaries;
}

type TranscriptRoute = "direct" | "relayedCoded" | "relayedIdentity";

export async function sampleStableTranscript(read: (route: TranscriptRoute) => Promise<Raw>) {
  let direct = await read("direct");
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const coded = await read("relayedCoded");
    const identity = await read("relayedIdentity");
    const after = await read("direct");
    // A warm-up read can trigger a provider-side revision update. Retry only
    // when the direct snapshot itself changed across the relayed reads.
    if (summarise(direct).snapshotSha256 === summarise(after).snapshotSha256) {
      return compareTranscriptReads(direct, coded, identity);
    }
    direct = after;
  }
  throw new Error("The direct transcript changed during every measurement attempt");
}

async function measure(): Promise<void> {
  const commandStatus = profileStatus(argument("command"));
  const leaf = argument("leaf");
  const leafStatus = profileStatus(leaf);
  const label = argument("label");
  const session = readSession(outputDirectory, leaf);
  const commandBase = commandStatus.browserUrl;
  const leafBase = leafStatus.browserUrl;
  const commandToken = token(commandStatus);
  const leafToken = token(leafStatus);
  const nodeId = await attachBenchmarkLeaf(
    commandBase,
    commandToken,
    leafBase,
    leafToken,
    session.leafBackendId,
  );
  await waitForConnectedLeaf(commandBase, commandToken, nodeId);

  const body = {
    command: "get_native_agent_transcript_update",
    args: {
      environmentId: session.environmentId,
      agent: session.agent,
      logicalSessionKey: session.logicalSessionKey,
      viewVersion: 1,
      liveWindow: DEFAULT_NATIVE_AGENT_LIVE_WINDOW,
      forceSnapshot: true,
    },
  };
  const relayed = `/__orkestrator/nodes/${encodeURIComponent(nodeId)}/__orkestrator/invoke`;
  const read = (base: string, bearer: string, pathname: string, acceptEncoding: string) =>
    request(base, bearer, "POST", pathname, body, undefined, acceptEncoding);
  // The first read may attach the leaf's Pi bridge to the persisted session.
  await read(leafBase, leafToken, "/__orkestrator/invoke", "identity");
  const summaries = await sampleStableTranscript((route) => {
    if (route === "direct") return read(leafBase, leafToken, "/__orkestrator/invoke", "identity");
    return read(
      commandBase,
      commandToken,
      relayed,
      route === "relayedCoded" ? "gzip, br" : "identity",
    );
  });
  console.log(
    JSON.stringify(
      {
        label,
        measuredAt: new Date().toISOString(),
        turns: session.turns,
        sampleSha256: session.sampleSha256 ?? null,
        ...summaries,
        decodedMatch: true,
      },
      null,
      2,
    ),
  );
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "seed") await seed();
  else if (mode === "measure") await measure();
  else throw new Error("usage: relay-transcript-bytes.ts seed|measure …");
}
