import { useEffect, useState, useSyncExternalStore } from "react";
import {
  ARTIFACT_NETWORK_PROBE_PATH,
  parseArtifactNetworkBlockMessage,
} from "@orkestrator/protocol/artifact-frame-channel";
import { registerProtectedRichCache } from "@/lib/chat/rich-content-reset";

/**
 * Whether this window's browser enforces the network block that a backend
 * sends with every interactive page (`Connection-Allowlist`, see the backend's
 * `content-network-block.ts`). Without it a page can reach the network over
 * WebRTC, which no Content Security Policy stops, so the reader decides
 * whether to run it.
 *
 * The answer comes from the browser, never from its name: a probe page on the
 * same content origin, served with the same list, reports what the browser
 * did. Silence, an older backend without the probe and a proxy that drops the
 * header all count as not enforced.
 *
 * There are two questions. `useArtifactNetworkBlock` decides what a page's row
 * offers, from the last answer for its content origin. That answer may predate
 * a backend that was replaced at the same address, so it never loads a page:
 * `useSessionNetworkBlock` asks again for each live session, once that session
 * exists. Only the process that made a session can serve it, so the answer
 * describes the backend the page comes from.
 */
export type ArtifactNetworkBlock = "checking" | "enforced" | "not-enforced";
type Answer = "enforced" | "not-enforced" | "no-answer";

/** The probe itself answers within about two seconds of loading. */
export const NETWORK_PROBE_TIMEOUT_MS = 6_000;

const known = new Map<string, Answer | "checking">();
/** The one shared probe per origin that rows wait for, by how to stop it. */
const shared = new Map<string, () => void>();
const running = new Set<() => void>();
const listeners = new Set<() => void>();
/** Bumped when every answer is forgotten, so mounted rows ask again. */
let epoch = 0;
/** Tests only: answers given without loading a probe. */
const stated = new Map<string, Answer>();

function emit(): void {
  for (const listener of Array.from(listeners)) listener();
}

function settle(origin: string, value: Answer | "checking"): void {
  known.set(origin, value);
  emit();
}

/** Loads the probe once; returns how to stop it. A stopped probe never answers. */
function probe(origin: string, onAnswer: (answer: Answer) => void): () => void {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.setAttribute("aria-hidden", "true");
  frame.title = "Network check";
  frame.style.display = "none";
  frame.src = `${origin}${ARTIFACT_NETWORK_PROBE_PATH}`;
  const onMessage = (event: MessageEvent) => {
    if (event.source === null || event.source !== frame.contentWindow || event.origin !== "null")
      return;
    const message = parseArtifactNetworkBlockMessage(event.data);
    if (message) finish(message.enforced ? "enforced" : "not-enforced");
  };
  const stop = () => {
    clearTimeout(timer);
    window.removeEventListener("message", onMessage);
    frame.remove();
    running.delete(stop);
  };
  const finish = (answer: Answer) => {
    stop();
    onAnswer(answer);
  };
  const timer = setTimeout(() => finish("no-answer"), NETWORK_PROBE_TIMEOUT_MS);
  running.add(stop);
  window.addEventListener("message", onMessage);
  document.body.append(frame);
  return stop;
}

function ask(origin: string, onSilent?: () => void): void {
  const value = known.get(origin);
  if (shared.has(origin) || value === "enforced" || value === "not-enforced") return;
  // Asked again after no answer, rows keep the note they show until there is one.
  if (value === undefined) settle(origin, "checking");
  shared.set(
    origin,
    probe(origin, (answer) => {
      shared.delete(origin);
      settle(origin, answer);
      if (answer === "no-answer") onSilent?.();
    }),
  );
}

/** Asks about `origin` afresh, whatever was answered before, and updates what rows go by. */
function confirm(origin: string, onAnswer: (enforced: boolean) => void): () => void {
  const answered = (answer: Answer) => {
    settle(origin, answer);
    onAnswer(answer === "enforced");
  };
  const statedAnswer = stated.get(origin);
  if (statedAnswer === undefined) return probe(origin, answered);
  let stopped = false;
  queueMicrotask(() => {
    if (!stopped) answered(statedAnswer);
  });
  return () => {
    stopped = true;
  };
}

function forget(): void {
  for (const stop of Array.from(shared.values())) stop();
  shared.clear();
  known.clear();
  epoch += 1;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * What a page from `contentOrigin` can expect, by the last answer; `null` asks
 * nothing and stays `checking`. A probe that never answered is tried again the
 * next time something asks, and calls `onSilent`: nothing may be listening at
 * that address any more.
 */
export function useArtifactNetworkBlock(
  contentOrigin: string | null,
  onSilent?: () => void,
): ArtifactNetworkBlock {
  const round = useSyncExternalStore(subscribe, () => epoch);
  useEffect(() => {
    if (contentOrigin !== null) ask(contentOrigin, onSilent);
  }, [contentOrigin, onSilent, round]);
  const value = useSyncExternalStore(subscribe, () =>
    contentOrigin === null ? undefined : known.get(contentOrigin),
  );
  return value === "no-answer" ? "not-enforced" : (value ?? "checking");
}

/**
 * The block for one live session (`generation`) served from `origin`, asked
 * after the session was made. Nothing else may start a page without the reader.
 * `null` asks nothing and stays `checking`.
 */
export function useSessionNetworkBlock(
  origin: string | null,
  generation: string | null,
): ArtifactNetworkBlock {
  const key = origin === null || generation === null ? null : `${generation} ${origin}`;
  const [answer, setAnswer] = useState<{ key: string; enforced: boolean } | null>(null);
  useEffect(() => {
    if (key === null || origin === null) return;
    return confirm(origin, (enforced) => setAnswer({ key, enforced }));
  }, [key, origin]);
  if (key === null || answer?.key !== key) return "checking";
  return answer.enforced ? "enforced" : "not-enforced";
}

// Logout, a replaced connection and a changed backend identity: what the rows go
// by came from a backend that may no longer be there.
registerProtectedRichCache("artifact-network-block", { clearAll: forget });

/** Stops every probe and forgets every answer; tests may state one instead of loading a probe. */
export function resetArtifactNetworkBlock(
  answers: Record<string, "enforced" | "not-enforced"> = {},
) {
  for (const stop of Array.from(running)) stop();
  shared.clear();
  known.clear();
  stated.clear();
  for (const [origin, value] of Object.entries(answers)) {
    known.set(origin, value);
    stated.set(origin, value);
  }
}
