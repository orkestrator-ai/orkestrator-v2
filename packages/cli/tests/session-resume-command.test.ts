import { afterEach, expect, test } from "bun:test";
import { publicSuccessEnvelope } from "@orkestrator/protocol/public-api";
import {
  createSandbox,
  defaultResponder,
  envelope,
  startFakeGateway,
} from "./support/client-harness.js";

/**
 * `session resume` against a conversation another session already has open,
 * and against a free one (docs/architecture/public-cli.md). The backend picks
 * the outcome; the command forwards the request and reports which session
 * holds the conversation.
 */

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const HOLDER_WARNING =
  "That conversation is already open in session holder-session; target-session was left on its own conversation. Use holder-session.";

async function fixture(alreadyOpen: boolean) {
  const box = await createSandbox();
  const gateway = await startFakeGateway((request) => {
    if (request.body.args.action !== "session.resume") return defaultResponder()(request);
    return envelope(
      alreadyOpen
        ? publicSuccessEnvelope(
            "session.resume",
            {
              sessionId: "holder-session",
              resumed: "history-1",
              alreadyOpen: true,
              requestedSessionId: "target-session",
            },
            undefined,
            [HOLDER_WARNING],
          )
        : publicSuccessEnvelope("session.resume", {
            sessionId: "target-session",
            resumed: "history-1",
          }),
    );
  });
  cleanups.push(
    () => gateway.stop(),
    () => box.cleanup(),
  );
  const dataDir = await box.publishDescriptor(gateway);
  await box.run(["connection", "add", "local", "--data-dir", dataDir, "--default", "--no-check"]);
  return { box, gateway };
}

for (const alreadyOpen of [false, true]) {
  for (const json of [false, true]) {
    test(`session resume of ${alreadyOpen ? "an already-open" : "a free"} conversation (${json ? "JSON" : "human"})`, async () => {
      const { box, gateway } = await fixture(alreadyOpen);
      const run = await box.run([
        "session",
        "resume",
        "target-session",
        "history-1",
        "--request-id",
        "resume-command-1",
        ...(json ? ["--json"] : []),
      ]);
      expect(run.code).toBe(0);
      const writes = gateway.requests.filter(
        (request) => request.body.args.action === "session.resume",
      );
      expect(writes).toHaveLength(1);
      expect(writes[0]!.body.args.input).toEqual({
        sessionId: "target-session",
        historyId: "history-1",
      });
      expect(writes[0]!.body.args.request).toMatchObject({ requestId: "resume-command-1" });
      if (json) {
        expect(JSON.parse(run.out)).toMatchObject({
          ok: true,
          action: "session.resume",
          result: alreadyOpen
            ? { sessionId: "holder-session", alreadyOpen: true }
            : { sessionId: "target-session", resumed: "history-1" },
          ...(alreadyOpen ? { warnings: [HOLDER_WARNING] } : {}),
        });
        expect(run.err).toBe("");
        return;
      }
      expect(run.out.trim()).toBe(
        alreadyOpen ? "already open in holder-session" : "resumed in target-session",
      );
      if (alreadyOpen) expect(run.err).toContain(`warning: ${HOLDER_WARNING}`);
      else expect(run.err).toBe("");
    });
  }
}
