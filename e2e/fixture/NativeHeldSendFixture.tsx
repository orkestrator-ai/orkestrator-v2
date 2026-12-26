import { useState } from "react";
import {
  nativeAgentCapabilities,
  NATIVE_AGENT_LIVE_UPDATE_VERSION,
  type NativeAgentSessionStateUpdate,
  type NativeAgentViewIdentity,
  type NativeAgentPendingSignIn,
} from "@orkestrator/protocol/native-agent";
import { AgentNativeTab } from "../../apps/web/src/components/native-agent/AgentNativeTab";
import { buildDesignAgentContextAnnotation } from "../../apps/web/src/components/design/design-launch";
import { nativeComposeStore } from "../../apps/web/src/stores/nativeComposeStore";
import { useEnvironmentStore } from "../../apps/web/src/stores/environmentStore";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";

const identity: NativeAgentViewIdentity = {
  backendInstanceId: "held-send-fixture",
  environmentId: "held-environment",
  platform: "codex",
  logicalSessionKey: "env-held-environment:held-tab",
  providerSessionId: "held-session",
  sourceGeneration: "generation-1",
};

/** Installs the fake agent backend for the one session `view` names. */
export function installHeldSendBackend(initiallyReady: boolean, view = identity) {
  const annotationText = new URLSearchParams(window.location.search).has("annotations")
    ? "The header needs more spacing"
    : "";
  let ready = initiallyReady || sessionStorage.getItem("held-send-ready") === "true";
  let authenticationRequired = sessionStorage.getItem("held-send-auth-required") === "true";
  let pendingSignIn = JSON.parse(
    sessionStorage.getItem("held-sign-in") ?? "null",
  ) as NativeAgentPendingSignIn | null;
  const busy = new URLSearchParams(window.location.search).has("busy");
  const queued = () => busy && sessionStorage.getItem("held-queued");
  const prompt = () => sessionStorage.getItem("held-send-prompt") ?? "";
  let dispatchCount = Number(sessionStorage.getItem("held-send-count") ?? "0");
  const waiting = new Set<(value: NativeAgentSessionStateUpdate) => void>();
  const snapshot = (): NativeAgentSessionStateUpdate => ({
    viewVersion: 1,
    status: "snapshot",
    token: "state-1",
    value: {
      identity: view,
      connection: "connected",
      turn: { phase: queued() ? "running" : "idle" },
      ...(busy ? { queue: { items: queued() ? [{ id: queued(), text: prompt() }] : [] } } : {}),
      interactions: [],
      composerControls: [],
      ...(initiallyReady
        ? {
            composer: {
              models: [{ platform: "codex", id: "gpt-5.4", label: "GPT-5.4", supportsSpeed: true }],
              selectedModelId: "gpt-5.4",
              fastModeAvailable: true,
              fastModeEnabled: true,
              modes: [],
            },
          }
        : {}),
      capabilities: nativeAgentCapabilities("codex"),
      notices: [],
      ...(authenticationRequired
        ? { readiness: { state: "authentication-required", message: "Sign in to continue" } }
        : {}),
    },
  });
  appCommandStore(useEnvironmentStore.def).setState({
    environments: [
      {
        id: view.environmentId,
        projectId: "held-project",
        name: "Held send fixture",
        order: 0,
        setupPhase: "ready",
      } as never,
    ],
  });
  window.orkestrator = {
    ...window.orkestrator!,
    listen: () => () => {},
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      let result: unknown;
      switch (command) {
        case "adopt_native_agent_session":
          result = {};
          break;
        case "get_native_agent_session_state_update":
          result = ready
            ? snapshot()
            : await new Promise<NativeAgentSessionStateUpdate>((resolve) => waiting.add(resolve));
          break;
        case "get_native_agent_live_update":
        case "get_native_agent_transcript_update": {
          // Background refresh combines the two reads once both tokens exist.
          // A missing command here invalidates session state before a slow send.
          const delivered = busy && !queued() && prompt();
          const transcript = {
            viewVersion: 1,
            status: "snapshot",
            token: "transcript-1",
            value: {
              identity: view,
              freshness: annotationText || delivered ? "current" : "empty",
              messages: delivered
                ? [
                    {
                      id: "delivered",
                      role: "user",
                      content: delivered,
                      parts: [{ type: "text", content: delivered }],
                      createdAt: "2026-12-18T11:10:00Z",
                    },
                  ]
                : annotationText
                  ? [
                      {
                        id: "annotation-source",
                        role: "assistant",
                        content: annotationText,
                        parts: [{ type: "text", content: annotationText }],
                        createdAt: "2026-10-27T12:00:00Z",
                      },
                    ]
                  : [],
              historyEpoch: "epoch-1",
              historyComplete: true,
            },
          };
          if (command === "get_native_agent_live_update") {
            // Lets a spec await the combined background refresh instead of
            // racing it with a send.
            sessionStorage.setItem(
              "held-live-update-reads",
              String(Number(sessionStorage.getItem("held-live-update-reads") ?? "0") + 1),
            );
          }
          result =
            command === "get_native_agent_live_update"
              ? {
                  viewVersion: NATIVE_AGENT_LIVE_UPDATE_VERSION,
                  transcript,
                  state: ready
                    ? snapshot()
                    : { viewVersion: NATIVE_AGENT_LIVE_UPDATE_VERSION, status: "pending" },
                }
              : transcript;
          break;
        }
        case "get_native_agent_discovery_update":
          result = {
            viewVersion: 1,
            status: "snapshot",
            token: "discovery-1",
            value: { identity: view, sections: {} },
          };
          break;
        case "dispatch_native_agent_intent":
          dispatchCount += 1;
          sessionStorage.setItem("held-send-count", String(dispatchCount));
          sessionStorage.setItem("held-send-prompt", String(args?.prompt ?? ""));
          if (busy) sessionStorage.setItem("held-queued", String(args?.requestId));
          result = {
            outcome: "accepted",
            requestId: args?.requestId,
            ...(busy ? { deliveredAs: "queued" } : {}),
          };
          break;
        case "report_mail_draft_focus": {
          // What the composer told its node about the draft hold, oldest first.
          const reports = JSON.parse(sessionStorage.getItem("held-focus-reports") ?? "[]") as Array<
            Record<string, unknown>
          >;
          reports.push({
            editorId: args?.editorId,
            sequence: args?.sequence,
            draftKey: args?.draftKey ?? null,
          });
          sessionStorage.setItem("held-focus-reports", JSON.stringify(reports));
          result = { held: args?.draftKey != null };
          break;
        }
        case "get_compose_draft":
          result = JSON.parse(sessionStorage.getItem(String(args?.draftKey)) ?? "null");
          break;
        case "save_compose_draft":
          result = { revision: 1, value: args?.value };
          sessionStorage.setItem(String(args?.draftKey), JSON.stringify(result));
          break;
        case "delete_compose_draft":
          sessionStorage.removeItem(String(args?.draftKey));
          break;
        case "get_native_agent_model_catalog":
          result = [];
          break;
        case "get_file_tree":
        case "get_local_file_tree":
          // A conditional read (knownDigest) answers the envelope, as every backend does.
          result =
            args?.knownDigest === undefined ? [] : { unchanged: false, digest: "", value: [] };
          break;
        // The agent information panel names the session's account.
        case "get_native_agent_session_account":
          result = null;
          break;
        case "list_agent_accounts":
          result = { accounts: [], active: { claude: "default", codex: "default" } };
          break;
        case "get_native_agent_auth_status":
          sessionStorage.setItem(
            "held-auth-reads",
            String(Number(sessionStorage.getItem("held-auth-reads") ?? "0") + 1),
          );
          // A refused API key remains signed in while the replacement is pending.
          result = { state: "signed-in", signIn: { kind: "browser-url" }, pendingSignIn };
          break;
        case "begin_native_agent_sign_in":
          pendingSignIn = {
            url: "https://auth.example.test/device",
            code: "SAME-CODE",
            expiresAt: Date.now() + 15 * 60_000,
          };
          // Fixture-only persistence models the bridge outliving a renderer reload.
          sessionStorage.setItem("held-sign-in", JSON.stringify(pendingSignIn));
          sessionStorage.setItem(
            "held-sign-in-count",
            String(Number(sessionStorage.getItem("held-sign-in-count") ?? "0") + 1),
          );
          result = pendingSignIn;
          break;
        case "cancel_native_agent_sign_in":
          pendingSignIn = null;
          sessionStorage.removeItem("held-sign-in");
          sessionStorage.setItem("held-sign-in-cancelled", "true");
          result = { cancelled: true };
          break;
        case "open_in_browser":
          throw new Error("Fixture browser opening failed");
        default:
          throw new Error(`Unexpected held-send fixture command: ${command}`);
      }
      return result as T;
    },
  };
  return {
    release: (requireSignIn = false) => {
      ready = true;
      authenticationRequired = requireSignIn;
      sessionStorage.setItem("held-send-auth-required", String(requireSignIn));
      sessionStorage.setItem("held-send-ready", "true");
      for (const resolve of Array.from(waiting)) resolve(snapshot());
      waiting.clear();
    },
    completeLogin: () => {
      pendingSignIn = null;
      sessionStorage.removeItem("held-sign-in");
      ready = true;
      authenticationRequired = false;
      sessionStorage.setItem("held-send-auth-required", "false");
      sessionStorage.setItem("held-send-ready", "true");
      for (const resolve of Array.from(waiting)) resolve(snapshot());
      waiting.clear();
    },
    deliver: busy ? () => sessionStorage.removeItem("held-queued") : undefined,
    count: () => dispatchCount,
  };
}

let backend: ReturnType<typeof installHeldSendBackend> | undefined;

export function NativeHeldSendFixture({
  showHarness = true,
  designContext = false,
}: { showHarness?: boolean; designContext?: boolean } = {}) {
  const [transport] = useState(() => {
    if (designContext) {
      appCommandStore(nativeComposeStore)
        .getState()
        .updateDraft(identity.logicalSessionKey, {
          annotations: [
            buildDesignAgentContextAnnotation({
              id: "held-tab-design-context",
              canvasId: "canvas-1",
              canvasName: "First design",
            }),
          ],
        });
    }
    return (backend ??= installHeldSendBackend(!showHarness));
  });
  const [away, setAway] = useState(false);
  const [count, setCount] = useState(transport.count());
  return (
    <main
      className={`flex ${showHarness ? "h-screen" : "h-full"} flex-col bg-background text-foreground`}
    >
      {showHarness ? (
        <nav className="flex flex-wrap gap-3 p-2">
          <button onClick={() => setAway(!away)}>
            {away ? "Return to conversation" : "Switch environment"}
          </button>
          <button onClick={() => transport.release()}>Release session state</button>
          <button onClick={() => transport.release(true)}>Require sign in</button>
          <button onClick={() => transport.completeLogin()}>Complete sign in</button>
          {transport.deliver && <button onClick={transport.deliver}>Deliver queued prompt</button>}
          <button onClick={() => setCount(transport.count())}>Read dispatch count</button>
          <output aria-label="Dispatch count">{count}</output>
        </nav>
      ) : null}
      <section className="min-h-0 flex-1">
        {away ? (
          <p>Another environment is active</p>
        ) : (
          <AgentNativeTab
            tabId="held-tab"
            data={{
              platform: "codex",
              environmentId: identity.environmentId,
              sessionId: identity.providerSessionId,
              isLocal: true,
            }}
            isActive
          />
        )}
      </section>
    </main>
  );
}
