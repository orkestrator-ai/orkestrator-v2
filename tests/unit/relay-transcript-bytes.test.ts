import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { BackendId } from "@orkestrator/protocol/federation";

import {
  compareTranscriptReads,
  lastTurnMarker,
  readSession,
  requireCredentialFreeSeedProfile,
  sampleStableTranscript,
  saveSession,
  scriptedReply,
  startScriptedModel,
  type ScriptedModel,
} from "../../scripts/efficiency/relay-transcript-bytes.js";
import { readRelaySample, request } from "../../scripts/efficiency/relay-bytes.js";

const models: ScriptedModel[] = [];

afterEach(() => {
  for (const model of models.splice(0)) model.stop();
});

test("the seed preflight requires an explicitly credential-free managed profile", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "relay-seed-profile-"));
  try {
    const profile = {
      version: 1,
      flavor: "agent-test",
      id: "leaf",
      displayName: "leaf",
      electronTitle: "Orkestrator AI — DEV [leaf]",
      repositoryRoot: root,
      profileRoot: root,
      dataDir: path.join(root, "data"),
      runtimeDir: path.join(root, "runtime"),
      worktreeDir: path.join(root, "worktrees"),
      logDir: path.join(root, "logs"),
      fixtureDir: path.join(root, "fixtures"),
      dockerOwner: "relay-benchmark-fixture",
      dockerImage: "orkestrator-v2:dev-fixture",
      rendererHost: "127.0.0.1",
      rendererPort: 0,
      gatewayHost: "127.0.0.1",
      gatewayPort: 0,
      credentialSources: ["pi"],
    };
    const manifest = path.join(profile.profileRoot, "profile.json");
    writeFileSync(manifest, JSON.stringify(profile));
    expect(() => requireCredentialFreeSeedProfile(profile.id, profile.dataDir)).toThrow(
      "--no-agent-credentials",
    );
    writeFileSync(manifest, JSON.stringify({ ...profile, credentialSources: undefined }));
    expect(() => requireCredentialFreeSeedProfile(profile.id, profile.dataDir)).toThrow(
      "credentialSources",
    );
    writeFileSync(manifest, JSON.stringify({ ...profile, credentialSources: [] }));
    expect(() => requireCredentialFreeSeedProfile("other", profile.dataDir)).toThrow(
      "status and managed profile do not match",
    );
    expect(() => requireCredentialFreeSeedProfile(profile.id, profile.dataDir)).not.toThrow();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("two leaves in one output directory can be read back in reverse seed order", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "relay-seed-sessions-"));
  const session = (leaf: string) => ({
    leafBackendId: `bk_${leaf}` as BackendId,
    environmentId: `environment-${leaf}`,
    logicalSessionKey: `env-environment-${leaf}:relay-transcript`,
    agent: "pi" as const,
    turns: 4,
  });
  try {
    const { sampleSha256 } = readRelaySample();
    const beta = { ...session("beta"), sampleSha256 };
    saveSession(directory, "alpha", session("alpha"));
    saveSession(directory, "beta", beta);
    expect(readSession(directory, "beta")).toEqual(beta);
    expect(readSession(directory, "alpha")).toEqual(session("alpha"));
    expect(() => readSession(directory, "missing")).toThrow("Seed this profile first");
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("each turn's scripted reply is a fixed, wrapping slice of the source", () => {
  const source = "abcdefghij";
  expect(scriptedReply(source, 1, 4)).toBe("abcd");
  expect(scriptedReply(source, 2, 4)).toBe("efgh");
  expect(scriptedReply(source, 3, 4)).toBe("ijab");
  expect(scriptedReply(source, 1, 25)).toBe("abcdefghijabcdefghijabcde");
  expect(scriptedReply(source, 2, 4)).toBe(scriptedReply(source, 2, 4));
  expect(() => scriptedReply("", 1, 4)).toThrow();
  expect(() => scriptedReply(source, 0, 4)).toThrow();
});

test("the turn is the last marker in the user messages only", () => {
  expect(
    lastTurnMarker([
      { role: "system", content: "RTX9" },
      { role: "user", content: "turn RTX1" },
      { role: "assistant", content: "RTX7" },
      { role: "user", content: [{ type: "text", text: "turn RTX2" }] },
    ]),
  ).toBe(2);
  expect(lastTurnMarker([{ role: "user", content: "no marker" }])).toBeUndefined();
  expect(lastTurnMarker(undefined)).toBeUndefined();
});

test("malformed chat requests return 400 and the model still serves the next turn", async () => {
  const model = await startScriptedModel("abcdef", 3);
  models.push(model);
  const ask = (body: unknown) =>
    request(model.origin, "fixture", "POST", "/v1/chat/completions", body);

  expect((await ask(null)).status).toBe(400);
  for (const marker of ["RTX0", "RTX9007199254740992"]) {
    expect((await ask({ messages: [{ role: "user", content: marker }] })).status).toBe(400);
  }
  expect((await ask({ messages: [{ role: "user", content: "RTX2" }] })).status).toBe(200);
  expect([...model.answered()]).toEqual([2]);
});

test("the measurement aborts on equal-size differences in messages or snapshot metadata", () => {
  const raw = (messages: string[], title: string, gzip = false) => {
    const wire = Buffer.from(
      JSON.stringify({
        result: {
          status: "snapshot",
          viewVersion: 1,
          token: gzip ? "other" : "local",
          value: { messages, title },
        },
      }),
    );
    return gzip
      ? { status: 200, headers: { "content-encoding": "gzip" }, wire: gzipSync(wire) }
      : { status: 200, headers: {}, wire };
  };
  const direct = raw(["message 1"], "Session A");
  const coded = raw(["message 1"], "Session A", true);
  expect(compareTranscriptReads(direct, coded, direct).relayedCoded.snapshotSha256).toBe(
    compareTranscriptReads(direct, coded, direct).direct.snapshotSha256,
  );
  expect(() =>
    compareTranscriptReads(direct, raw(["message 2"], "Session A", true), direct),
  ).toThrow("relayedCoded transcript snapshot differs");
  expect(() => compareTranscriptReads(direct, coded, raw(["message 1"], "Session B"))).toThrow(
    "relayedIdentity transcript snapshot differs",
  );
});

test("sampling retries an advancing direct revision and rejects a stable relay mismatch", async () => {
  const raw = (providerRevision: number) => ({
    status: 200,
    headers: {},
    wire: Buffer.from(
      JSON.stringify({
        result: { status: "snapshot", value: { messages: ["row"], providerRevision } },
      }),
    ),
  });
  const settled = raw(2);
  let directReads = 0;
  let relayReads = 0;
  const measured = await sampleStableTranscript(async (route) => {
    if (route === "direct") return ++directReads === 1 ? raw(1) : settled;
    relayReads += 1;
    return settled;
  });
  expect(directReads).toBe(3);
  expect(relayReads).toBe(4);
  expect(measured.relayedCoded.snapshotSha256).toBe(measured.direct.snapshotSha256);

  await expect(
    sampleStableTranscript(async (route) => (route === "relayedCoded" ? raw(1) : settled)),
  ).rejects.toThrow("relayedCoded transcript snapshot differs");
});

test("the loopback model streams the turn's reply and records the turn", async () => {
  const source = "The quick brown fox jumps over the lazy dog. ".repeat(40);
  const model = await startScriptedModel(source, 1_500);
  models.push(model);
  // A Node request: the test preload replaces `fetch` with happy-dom's.
  const { contentType, text: body } = await new Promise<{ contentType?: string; text: string }>(
    (resolve, reject) => {
      const outgoing = http.request(
        `${model.origin}/v1/chat/completions`,
        { method: "POST", headers: { "content-type": "application/json" } },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () =>
            resolve({
              contentType: response.headers["content-type"],
              text: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          response.on("error", reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.end(
        JSON.stringify({ stream: true, messages: [{ role: "user", content: "turn RTX3" }] }),
      );
    },
  );
  expect(contentType).toBe("text/event-stream");
  const frames = body
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: ") && frame !== "data: [DONE]")
    .map(
      (frame) =>
        JSON.parse(frame.slice("data: ".length)) as {
          choices: Array<{ delta: { content?: string }; finish_reason: string | null }>;
        },
    );
  const text = frames.map((frame) => frame.choices[0]!.delta.content ?? "").join("");
  expect(text).toBe(scriptedReply(source, 3, 1_500));
  expect(frames.length).toBeGreaterThan(3);
  expect(frames.at(-1)!.choices[0]!.finish_reason).toBe("stop");
  expect([...model.answered()]).toEqual([3]);
});
