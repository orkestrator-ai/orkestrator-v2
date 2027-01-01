import { describe, expect, test } from "bun:test";
import { SECRET_REDACTION_FIXTURES } from "./testing/secret-redaction-fixtures.js";
import { redactSecrets, redactShellSecrets } from "./secret-redaction.js";

describe("redactSecrets", () => {
  test.each(SECRET_REDACTION_FIXTURES)("shared fixture %s", (input, secret) => {
    expect(redactSecrets(input)).not.toContain(secret);
  });
  test("removes an Authorization bearer token but keeps the header name", () => {
    const redacted = redactSecrets("Authorization: Bearer ghp_0123456789abcdefghij");
    expect(redacted).not.toContain("ghp_0123456789abcdefghij");
    // The shape of the failure has to stay diagnosable.
    expect(redacted).toContain("Bearer");
  });

  test("removes basic auth credentials", () => {
    const redacted = redactSecrets("Authorization: Basic dXNlcjpodW50ZXIy");
    expect(redacted).not.toContain("dXNlcjpodW50ZXIy");
    expect(redacted).toContain("Basic [redacted]");
  });

  test("recognises bridge and agent-tools tokens with nothing around them to go on", () => {
    const bridge = "okb_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_aBcDe";
    const agentTools = "oka_ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-EdCbA";
    const redacted = redactSecrets(`bridge said ${bridge} then ${agentTools} ok`);
    expect(redacted).toBe("bridge said [redacted] then [redacted] ok");
  });

  test("keeps a credential name for the assignment rule, so its value is removed", () => {
    for (const input of [
      "LIN_API_KEY=q7Zp2xWm9",
      "lin_api_key=q7Zp2xWm9",
      "XAI-API-KEY: q7Zp2xWm9",
      "failed: XAI_API_KEY=q7Zp2xWm9 rejected",
    ]) {
      expect(redactSecrets(input)).not.toContain("q7Zp2xWm9");
    }
  });

  test("leaves paths and aliases that only share a provider prefix", () => {
    for (const text of [
      "open /home/node/.grok/xai-api-key",
      "model xai-grok via lin_api_docs",
      "tskey-auth and orklink_short",
    ]) {
      expect(redactSecrets(text)).toBe(text);
    }
  });

  test("leaves a word that only resembles the prefix", () => {
    expect(redactSecrets("okb_short and bookb_abcdefghijklmnopqrstuvwxyz")).toBe(
      "okb_short and bookb_abcdefghijklmnopqrstuvwxyz",
    );
  });

  test.each([
    ["OpenAI style", "key sk-live-0123456789abcdefgh here", "sk-live-0123456789abcdefgh"],
    ["GitHub PAT", "token ghp_0123456789abcdefghij", "ghp_0123456789abcdefghij"],
    [
      "GitHub fine-grained",
      "github_pat_11ABCDEFG0abcdefghijklmnop",
      "github_pat_11ABCDEFG0abcdefghijklmnop",
    ],
    ["Slack", "xoxb-1234567890-abcdefghij", "xoxb-1234567890-abcdefghij"],
    ["AWS", "AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["Google", "AIzaSyA0123456789abcdefghijklmnopqrs", "AIzaSyA0123456789abcdefghijklmnopqrs"],
    [
      "JWT",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.dBjftJeZ4CVPmB92K27uhbUJU1p1r",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.dBjftJeZ4CVPmB92K27uhbUJU1p1r",
    ],
  ])("removes a %s token", (_label, input, secret) => {
    expect(redactSecrets(input)).not.toContain(secret);
  });

  test("removes URL userinfo, keeping the host so the error still identifies the server", () => {
    const redacted = redactSecrets("connect https://svc:hunter2@api.test/v1 failed");
    expect(redacted).not.toContain("hunter2");
    expect(redacted).not.toContain("svc:");
    expect(redacted).toContain("api.test/v1");
  });

  test("removes query-string credentials without eating the rest of the URL", () => {
    const redacted = redactSecrets("GET https://api.test/v1?region=eu&api_key=abcdef123456&page=2");
    expect(redacted).not.toContain("abcdef123456");
    expect(redacted).toContain("region=eu");
    expect(redacted).toContain("page=2");
  });

  test.each([
    "access_token",
    "refresh_token",
    "token",
    "secret",
    "password",
    "signature",
    "state",
    "code",
  ])("removes a %s query parameter", (parameter) => {
    const redacted = redactSecrets(`https://api.test/cb?${parameter}=zzzz9999abcd`);
    expect(redacted).not.toContain("zzzz9999abcd");
  });

  test("removes assignment-style credentials in prose or a config dump", () => {
    for (const line of [
      'api_key: "abcdef123456789"',
      "OPENAI_API_KEY=abcdef123456789",
      "client_secret = abcdef123456789",
      "password: abcdef123456789",
    ]) {
      expect(redactSecrets(line)).not.toContain("abcdef123456789");
    }
  });

  test.each([
    ["password='exampleSecret123' token='exampleToken456'", "password=[redacted] token=[redacted]"],
    ['password="two words here", then more', "password=[redacted], then more"],
    ["password='two words here' then more", "password=[redacted] then more"],
    ["{'api_key': 'exampleSecret123', 'region': 'eu'}", "{'api_key': [redacted], 'region': 'eu'}"],
    ["password='cut off in the mid\nnext line", "password=[redacted]\nnext line"],
    ['Authorization: "Bearer abcdef123456"', 'Authorization: "Bearer [redacted]"'],
    ["token='' password=\"\" done", "token='' password=\"\" done"],
  ])("takes a quoted value whole, and only that: %s", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });

  test("leaves ordinary text and short values alone", () => {
    const message = "MCP server deploy failed to start: exit code 1 (timeout after 30s)";
    expect(redactSecrets(message)).toBe(message);
  });

  test.each(["x".repeat(65536), "a-".repeat(32768), "a.".repeat(32768)])(
    "bounds redaction time for a long non-credential run %#",
    (input) => {
      const start = performance.now();
      const result = redactSecrets(input);
      const elapsed = performance.now() - start;
      expect(result).toBe(input);
      expect(elapsed).toBeLessThan(250);
    },
  );

  test("still redacts prefixed assignments and custom URL schemes", () => {
    for (const input of [
      "MY-SERVICE-CLIENT_SECRET=assignmentCanary123",
      "--password=assignmentCanary123",
      "OPENAI_API_KEY=assignmentCanary123",
      "custom+v1.2://user:assignmentCanary123@host/path",
    ]) {
      expect(redactSecrets(input)).not.toContain("assignmentCanary123");
    }
  });

  test("is stateless across calls despite the /g patterns", () => {
    // A shared /g RegExp carries lastIndex between calls, which would silently
    // skip a token on every other invocation.
    const input = "Bearer ghp_0123456789abcdefghij";
    expect(redactSecrets(input)).toBe(redactSecrets(input));
    expect(redactSecrets(input)).not.toContain("ghp_0123456789abcdefghij");
  });
});

describe("redactShellSecrets", () => {
  test.each([
    ["a flag and its value", "check --password hunter-two --verbose"],
    ["a flag with an equals sign", "check --api-key=hunter-two --verbose"],
    ["a quoted variable", "DB_PASSWORD='hunter-two or three' check"],
    ["a variable cut inside its quotes", `TOKEN="hunter-two and`],
    ["curl's user", "curl -u admin:hunter-two https://example.test"],
    ["curl's user without a space", "curl -uadmin:hunter-two https://example.test"],
    ["a header", `curl -H "Authorization: Basic hunter-two" https://example.test`],
    ["a cookie", "curl -H 'Cookie: session=hunter-two; a=b' https://example.test"],
    ["a request body", `curl -d '{"password": "hunter-two", "a": 1}' https://example.test`],
    ["an escaped request body", `curl -d "{\\"token\\": \\"hunter-two\\"}"`],
    ["a database client", "mysql -u root -phunter-two app"],
    ["sshpass", "sshpass -p hunter-two ssh example.test"],
    ["a registry login", "docker login -u me -p hunter-two example.test"],
    ["redis", "redis-cli -a hunter-two ping"],
  ])("removes the credential from %s", (_name, command) => {
    const redacted = redactShellSecrets(command);
    expect(redacted).not.toContain("hunter");
    expect(redacted).toContain("[redacted]");
    // What ran stays readable.
    expect(redacted.split(" ")[0]).toBe(command.split(" ")[0]!.replace(/=.*/, "=[redacted]"));
  });

  test("leaves ordinary commands and remarks alone", () => {
    for (const text of [
      "git push -u origin main",
      "sort -u names.txt",
      "mkdir -p src/a/b",
      "bun test -t 'token refresh' src/auth.test.ts",
      "check --max-tokens 5 --no-password --verbose",
      "Auth: not tested on Windows.",
    ])
      expect(redactShellSecrets(text)).toBe(text);
  });

  test("stays fast on long input without a match", () => {
    const started = performance.now();
    for (const text of ["login ".repeat(3_000), "'".repeat(16_000), "password-".repeat(1_800)])
      redactShellSecrets(text);
    // A hang watchdog, not a measurement.
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
