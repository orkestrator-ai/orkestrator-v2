import { expect, test } from "bun:test";
import { RemoteAnswer } from "./remote-answer.js";
import { isNotStarted } from "./ticket-admission-copies.js";

// What a remote start tells its caller when the caller cannot wait any longer.

const caught = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: Error & { code?: string }) => error,
  );

test("answers with the work's own result or error while there is time", async () => {
  const signal = new AbortController().signal;
  expect(await new RemoteAnswer("Box", signal).wait(Promise.resolve("done"))).toBe("done");
  const refused = new RemoteAnswer("Box", signal).wait(Promise.reject(new Error("refused")));
  expect((await caught(refused))?.message).toBe("refused");
  expect(await new RemoteAnswer("Box", undefined).wait(Promise.resolve("done"))).toBe("done");
});

test("before the request is sent, giving up also stops it from being sent", async () => {
  const deadline = new AbortController();
  const answer = new RemoteAnswer("Box", deadline.signal);
  const waiting = caught(answer.wait(new Promise(() => {})));
  deadline.abort();
  const error = await waiting;
  expect(isNotStarted(error)).toBe(true);
  expect(error?.message).toContain("same requestId");
  expect(() => answer.send()).toThrow("none will be sent later");
});

test("once sent, giving up reports an unknown outcome and a late failure stays handled", async () => {
  const deadline = new AbortController();
  const answer = new RemoteAnswer("Box", deadline.signal);
  const work = Promise.withResolvers<never>();
  answer.send();
  const waiting = caught(answer.wait(work.promise));
  deadline.abort();
  const error = await waiting;
  expect(error?.code).toBe("outcome-unknown");
  expect(error?.message).toContain("may have started");
  // An unhandled rejection would fail this file.
  work.reject(new Error("link lost"));
  await Bun.sleep(0);
});
