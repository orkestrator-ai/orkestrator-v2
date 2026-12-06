import { AsyncLocalStorage } from "node:async_hooks";
import type { OpenCode2Session } from "./types.js";

type SessionRead = () => Promise<OpenCode2Session>;

interface SharedSession {
  provider: object;
  sessionId: string;
  read: SessionRead;
}

const observation = new AsyncLocalStorage<{
  session: Promise<SharedSession | undefined>;
  publish: (session?: SharedSession) => void;
}>();

/** Scope sharing to one combined read, even when several tabs poll concurrently. */
export function withOpenCode2ObserverRound<T>(
  read: (finishState: () => void) => Promise<T>,
): Promise<T> {
  const session = Promise.withResolvers<SharedSession | undefined>();
  const finishState = () => session.resolve(undefined);
  return observation.run({ session: session.promise, publish: session.resolve }, async () => {
    try {
      return await read(finishState);
    } finally {
      // A timed-out or skipped state part cannot strand the transcript.
      finishState();
    }
  });
}

export function shareOpenCode2ObserverSession(
  provider: object,
  sessionId: string,
  read: SessionRead,
): void {
  observation.getStore()?.publish({ provider, sessionId, read });
}

export function readOpenCode2ObserverSession(
  provider: object,
  sessionId: string,
  fallback: SessionRead,
): Promise<OpenCode2Session> {
  const round = observation.getStore();
  if (!round) return fallback();
  return round.session.then((shared) =>
    shared?.provider === provider && shared.sessionId === sessionId ? shared.read() : fallback(),
  );
}
