import React, { useLayoutEffect } from "react";
import ReactDOM from "react-dom/client";
import "./lib/native/web-gateway";
import App from "./App";
import { renderReactRoot } from "./lib/app-renderer";
import { openInitialCleanupCoordinator } from "./lib/federation/command-coordinator";
import { startApp } from "./lib/app-startup";
import { primeCommandScopeSnapshot } from "./lib/node-snapshots";
import { primeStartupHandoff } from "./lib/startup-handoff";
import { startRendererLogVocabulary } from "./lib/logger";
import { createReactRootErrorOptions } from "./lib/react-root-errors";
import { MOBILE_SHELL_MEDIA_QUERY } from "./lib/mobile-shell";
import { preloadWorkspaceShell } from "./components/layout/LazyWorkspaceShell";
const runtimeProfile = import.meta.env.VITE_ORKESTRATOR_PROFILE?.trim();
if (runtimeProfile) {
  document.body.dataset.orkestratorDevProfile = runtimeProfile;
  document.title = `Orkestrator AI — DEV [${runtimeProfile}]`;
}
// Plan item 2013's scope proof, for agent-test (`dev:test`) dev renderers only;
// a production build drops this branch and its chunk.
if (import.meta.env.DEV && import.meta.env.VITE_ORKESTRATOR_PROFILE_FLAVOR === "agent-test") {
  void import("./lib/node-scope/scope-proof-harness").then(({ installScopeProofHarness }) =>
    installScopeProofHarness(),
  );
}

function RendererApp() {
  useLayoutEffect(() => {
    // Hidden Electron windows may never receive a frame. Keep their
    // diagnostics available once the application commits.
    if (document.hidden) {
      startRendererLogVocabulary();
      return;
    }
    // The first callback runs before the committed frame paints. The second
    // starts the request after that frame has had a chance to reach the screen.
    const load = () => {
      document.removeEventListener("visibilitychange", loadIfHidden);
      startRendererLogVocabulary();
    };
    const loadIfHidden = () => {
      if (document.hidden) {
        cancelAnimationFrame(frame);
        load();
      }
    };
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(load);
    });
    document.addEventListener("visibilitychange", loadIfHidden);
    return () => {
      document.removeEventListener("visibilitychange", loadIfHidden);
      cancelAnimationFrame(frame);
    };
  }, []);
  return <App />;
}

function renderApp(reportStartupError?: () => void): void {
  renderReactRoot({
    document,
    createRoot: ReactDOM.createRoot,
    rootOptions: createReactRootErrorOptions({ reportStartupError }),
    children: (
      <React.StrictMode>
        <RendererApp />
      </React.StrictMode>
    ),
  });
}

export async function startRenderer({
  reportStartupError,
}: { reportStartupError?: () => void } = {}): Promise<void> {
  // Plan item 4003: the command node's snapshot is read before the first
  // render, so `App` can paint from it before the first authoritative read.
  // The render waits for it (briefly), not for the model catalogues
  // (UI-performance item 1003).
  const snapshotRead = primeCommandScopeSnapshot();
  // The connection list and main's macOS permission result, so the first
  // frame shows the shell rather than a full-window check (UI-performance
  // item 2002). Read alongside the snapshot, inside the same budget.
  const handoff = primeStartupHandoff();
  // A wide window's first frame has the toolbar and often a workspace, so it
  // waits for their code (`index.html` preloads it). A phone's shows neither.
  const workspaceShell = window.matchMedia(MOBILE_SHELL_MEDIA_QUERY).matches
    ? undefined
    : preloadWorkspaceShell().catch(() => undefined);
  await startApp({
    render: () => {
      openInitialCleanupCoordinator();
      renderApp(reportStartupError);
    },
    ready: Promise.all([snapshotRead, handoff, workspaceShell]),
  });
}
