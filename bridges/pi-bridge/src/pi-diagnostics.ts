/**
 * Pi's runtime diagnostics as runtime notices.
 *
 * Since Pi 1.6.0 an SDK host collects what went wrong while building a
 * session (an extension's provider that failed to register, a flag it could
 * not apply) with `AgentSessionRuntime.takeUnreportedDiagnostics()`, which
 * hands each diagnostic over once. Since 1.7.0 an invalid `models.json` is one
 * of them (`createAgentSessionServices` reads `ModelRuntime.getError()`), as a
 * `warning` whose message starts `models.json error:`; the runtime keeps
 * working without that file's models. Without this, both vanish.
 *
 * Each becomes a provider notice with Pi's severity. The method names the
 * condition, which maps 1:1 to the shared notice code Phase 3 adds
 * (`PI_NOTICE_CODES`), and `piNoticeId` gives it a stable id. Absolute paths
 * are cut to their last segment: they can name a user's home directory.
 */
import type { NativeAgentRuntimeNotice } from "@orkestrator/protocol/native-agent";
import type { SessionState } from "./state.js";

/** The method of a `models.json` that Pi could not apply. */
export const PI_MODELS_CONFIG_METHOD = "models/config";
/** The method of any other diagnostic Pi's runtime reported. */
export const PI_RUNTIME_DIAGNOSTIC_METHOD = "session/diagnostics";

/** Bridge-side twin of the shared `NativeAgentNoticeCode` (shapes.md §4), by notice method. */
export const PI_NOTICE_CODES: Readonly<
  Record<string, "extension-diagnostic" | "config-not-applied">
> = {
  [PI_RUNTIME_DIAGNOSTIC_METHOD]: "extension-diagnostic",
  [PI_MODELS_CONFIG_METHOD]: "config-not-applied",
};

const MODELS_JSON_PREFIX = "models.json error:";

interface PiDiagnostic {
  type: "info" | "warning" | "error";
  message: string;
}

/** Cut every absolute path to its last segment. */
export function redactPaths(text: string): string {
  return text.replace(
    /(?:[A-Za-z]:)?(?:[\\/][^\s"'`:\\/]+){2,}/g,
    (path) => path.split(/[\\/]/).pop() ?? "",
  );
}

/** Record Pi's not-yet-reported runtime diagnostics as notices. Never throws. */
export function reportRuntimeDiagnostics(state: SessionState): void {
  let diagnostics: readonly PiDiagnostic[];
  try {
    diagnostics = state.runtime?.takeUnreportedDiagnostics?.() ?? [];
  } catch {
    return;
  }
  for (const diagnostic of diagnostics) {
    if (typeof diagnostic?.message !== "string" || !diagnostic.message.trim()) continue;
    const severity =
      diagnostic.type === "error" || diagnostic.type === "info" ? diagnostic.type : "warning";
    const text = redactPaths(diagnostic.message.trim());
    if (text.startsWith(MODELS_JSON_PREFIX)) {
      state.health.recordNotice({
        message: "Pi could not apply models.json; its custom models and providers are unavailable",
        method: PI_MODELS_CONFIG_METHOD,
        severity,
        source: "provider",
        detail: text.slice(MODELS_JSON_PREFIX.length).trim(),
      });
      continue;
    }
    state.health.recordNotice({
      message: text,
      method: PI_RUNTIME_DIAGNOSTIC_METHOD,
      severity,
      source: "provider",
    });
  }
}

/** 32-bit FNV-1a, hex: a short stable digest, not a secret. */
function digest(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * A notice with its stable id: `pi:<code>` for the one models.json condition,
 * `pi:<code>:<digest>` per distinct runtime diagnostic. Other notices pass through.
 */
export function withPiNoticeId(notice: NativeAgentRuntimeNotice): NativeAgentRuntimeNotice {
  const code = notice.method ? PI_NOTICE_CODES[notice.method] : undefined;
  if (!code || notice.id) return notice;
  return {
    ...notice,
    id:
      notice.method === PI_MODELS_CONFIG_METHOD
        ? `pi:${code}`
        : `pi:${code}:${digest(notice.message)}`,
  };
}
