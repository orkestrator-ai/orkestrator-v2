import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeOpenCode2Server } from "./fake-server.test-support.js";
import {
  buildScrubOpenCode2ContainerCredentials,
  buildSyncOpenCode2ContainerCredentials,
  openCode2ContainerCredentialPayload,
} from "./container-credentials.js";
import { legacyLoginFromOpenCode2 } from "./credentials.js";
import { restrictProviderAuthEntries } from "@orkestrator/protocol/login-snapshots";

// These cases start real Bun processes and open SQLite files under aggregate load.
setDefaultTimeout(30_000);

let root: string | undefined;
let server: FakeOpenCode2Server | undefined;
afterEach(async () => {
  server?.stop();
  server = undefined;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});
async function run(command: string, input = "") {
  const child = Bun.spawn(["sh", "-c", command], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  child.stdin.write(input);
  child.stdin.end();
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { code, stderr };
}

test("a renewed access-only login replaces the database credential, also after server restart", async () => {
  root = await mkdtemp(join(tmpdir(), "oc2-container-renew-"));
  const tokenFile = join(root, "token");
  await writeFile(tokenFile, "pw");
  server = new FakeOpenCode2Server();
  const payload = (access: string) =>
    openCode2ContainerCredentialPayload(
      JSON.stringify({
        logins: { openai: { type: "oauth", refresh: "", access, expires: 123456 } },
        accessOnly: ["openai"],
      }),
    );
  const sync = () =>
    buildSyncOpenCode2ContainerCredentials({
      tokenFile,
      baseUrl: server!.baseUrl,
      bunPath: process.execPath,
    });
  expect((await run(sync(), payload("old-access"))).code).toBe(0);
  expect(server.credentials).toMatchObject([{ value: { access: "old-access", refresh: "" } }]);
  expect((await run(sync(), payload("renewed-access"))).code).toBe(0);
  expect(server.credentials).toHaveLength(1);
  expect(server.credentials).toMatchObject([{ value: { access: "renewed-access", refresh: "" } }]);
  // Recreate the process with the persisted database inventory.
  const stored = [...server.credentials];
  server.stop();
  server = new FakeOpenCode2Server();
  server.credentials.push(...stored);
  expect((await run(sync(), payload("restart-access"))).code).toBe(0);
  expect(server.credentials).toHaveLength(1);
  expect(server.credentials).toMatchObject([{ value: { access: "restart-access", refresh: "" } }]);
  expect(
    (
      await run(
        sync(),
        openCode2ContainerCredentialPayload(JSON.stringify({ logins: {}, accessOnly: ["openai"] })),
      )
    ).code,
  ).toBe(0);
  expect(server.credentials).toEqual([]);
});

test("a Google AI plan login reaches a container access-only, with no DPoP key", () => {
  // OpenCode 2.5's google-ai-plan credential, as the host database holds it: the
  // refresh token is bound to the DPoP key pair under `metadata`.
  const now = Date.parse("2026-12-11T12:00:00Z");
  const hostCredential = {
    type: "oauth",
    methodID: "google",
    access: "plan-access",
    refresh: "SENTINEL-REFRESH",
    expires: now + 3_600_000,
    metadata: {
      email: "user@example.com",
      sub: "1",
      dpopKey: { kty: "EC", crv: "P-256", x: "x", y: "y", d: "SENTINEL-PRIVATE" },
      dpopNonce: "SENTINEL-NONCE",
    },
  };
  // The auth.json hand-off keeps no metadata of an OAuth login but its account fields.
  const handOff = legacyLoginFromOpenCode2(hostCredential);
  expect(JSON.stringify(handOff)).not.toContain("SENTINEL-PRIVATE");
  // Even a file that did hold the key loses it with the refresh token on the way in.
  const restricted = restrictProviderAuthEntries(
    "opencode",
    JSON.stringify({ "google-ai-plan": { ...handOff, metadata: hostCredential.metadata } }),
    now,
  );
  if ("withheld" in restricted) throw new Error(restricted.withheld);
  expect(restricted.accessOnly).toEqual(["google-ai-plan"]);
  const payload = openCode2ContainerCredentialPayload(
    JSON.stringify({ logins: restricted.entries, accessOnly: restricted.accessOnly }),
  );
  expect(JSON.parse(payload)).toEqual({
    "google-ai-plan": {
      type: "oauth",
      methodID: "oauth",
      access: "plan-access",
      refresh: "",
      expires: now + 3_600_000,
    },
  });
  expect(payload).not.toContain("SENTINEL");
});

test("revocation scrubs both persistent credential databases and retains conversations after reopen", async () => {
  root = await mkdtemp(join(tmpdir(), "oc2-container-revoke-"));
  const paths = [join(root, "persistent.db"), join(root, "legacy.db")];
  for (const file of paths) {
    const db = new Database(file);
    db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE credential (id TEXT, value TEXT); CREATE TABLE session (id TEXT); INSERT INTO credential VALUES ('key', 'fake-secret'); INSERT INTO session VALUES ('conversation')",
    );
    db.close();
  }
  expect((await run(buildScrubOpenCode2ContainerCredentials(paths, process.execPath))).code).toBe(
    0,
  );
  for (const file of paths) {
    const db = new Database(file);
    expect(db.query("SELECT * FROM credential").all()).toEqual([]);
    expect(db.query("SELECT * FROM session").all()).toEqual([{ id: "conversation" }]);
    db.close();
  }
  const bad = join(root, "corrupt.db");
  await writeFile(bad, "not a database");
  const result = await run(buildScrubOpenCode2ContainerCredentials([bad], process.execPath));
  expect(result.code).not.toBe(0);
  expect(result.stderr).toBe("OpenCode 2 credential cleanup failed\n");
});
