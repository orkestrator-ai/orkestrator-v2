import { useEffect, useSyncExternalStore } from "react";
import {
  ARTIFACT_NETWORK_PROBE_PATH,
  ARTIFACT_NETWORK_PROBE_REQUEST_ONLY,
  parseArtifactNetworkBlockMessage,
} from "@orkestrator/protocol/artifact-frame-channel";
import { isDesktopRenderer } from "@/lib/desktop-startup";

/**
 * Whether this window's browser enforces the network block that a backend
 * sends with every interactive page (`Connection-Allowlist`, see the backend's
 * `content-network-block.ts`). Without it a page can reach the network over
 * WebRTC, which no Content Security Policy stops, so the reader decides
 * whether to run it.
 *
 * The answer comes from the browser, never from its name: a probe page on the
 * same content origin, served with the same header, reports what the browser
 * did. Silence, an older backend without the probe and a proxy that drops the
 * header all count as not enforced.
 *
 * One answer per content origin for the life of the window. A probe that never
 * answered is tried again the next time something asks.
 */
export type ArtifactNetworkBlock = "checking" | "enforced" | "not-enforced";

/** The probe itself answers within about two seconds of loading. */
export const NETWORK_PROBE_TIMEOUT_MS = 6_000;

type Known = ArtifactNetworkBlock | "no-answer";
const known = new Map<string, Known>();
const probes = new Map<string, () => void>();
const listeners = new Set<() => void>();

function settle(origin: string, value: Known): void {
  known.set(origin, value);
  for (const listener of Array.from(listeners)) listener();
}

function probe(origin: string): void {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.setAttribute("aria-hidden", "true");
  frame.title = "Network check";
  frame.style.display = "none";
  // The desktop app's engine blocks WebRTC but files no report about it; its
  // enforcement is proven by the packaged security test instead.
  const fragment = isDesktopRenderer(window) ? ARTIFACT_NETWORK_PROBE_REQUEST_ONLY : "";
  frame.src = `${origin}${ARTIFACT_NETWORK_PROBE_PATH}${fragment}`;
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
    probes.delete(origin);
  };
  const finish = (value: Known) => {
    stop();
    settle(origin, value);
  };
  const timer = setTimeout(() => finish("no-answer"), NETWORK_PROBE_TIMEOUT_MS);
  probes.set(origin, stop);
  window.addEventListener("message", onMessage);
  document.body.append(frame);
}

function ask(origin: string): void {
  const value = known.get(origin);
  if (probes.has(origin) || value === "enforced" || value === "not-enforced") return;
  // Asked again after no answer, rows keep the note they show until there is one.
  if (value === undefined) settle(origin, "checking");
  probe(origin);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** `null` asks nothing and stays `checking`. */
export function useArtifactNetworkBlock(contentOrigin: string | null): ArtifactNetworkBlock {
  useEffect(() => {
    if (contentOrigin !== null) ask(contentOrigin);
  }, [contentOrigin]);
  const value = useSyncExternalStore(subscribe, () =>
    contentOrigin === null ? undefined : known.get(contentOrigin),
  );
  return value === "no-answer" ? "not-enforced" : (value ?? "checking");
}

/** Stops every probe and forgets every answer; tests may state one instead of loading a probe. */
export function resetArtifactNetworkBlock(
  answers: Record<string, "enforced" | "not-enforced"> = {},
) {
  for (const stop of Array.from(probes.values())) stop();
  known.clear();
  for (const [origin, value] of Object.entries(answers)) known.set(origin, value);
}
