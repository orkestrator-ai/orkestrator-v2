import { useState } from "react";
import { DndContext, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import type { NativeAgentViewIdentity } from "@orkestrator/protocol/native-agent";
import { PaneTree } from "../../apps/web/src/components/pane-layout/PaneTree";
import { usePaneLayoutStore } from "../../apps/web/src/stores/paneLayoutStore";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";
import type { PaneLeaf } from "../../apps/web/src/types/paneLayout";
import { DESIGN_FIXTURE_ENVIRONMENT } from "../design-service-protocol";
import { installDesignCanvasFixture } from "./DesignCanvasFixture";
import { installHeldSendBackend } from "./NativeHeldSendFixture";

const PANE_ID = "design-draft-pane";
const DESIGN_TAB_ID = "design-draft-design";
const AGENT_TAB_ID = "design-draft-agent";

const identity: NativeAgentViewIdentity = {
  backendInstanceId: "design-draft-fixture",
  environmentId: DESIGN_FIXTURE_ENVIRONMENT,
  platform: "codex",
  logicalSessionKey: `env-${DESIGN_FIXTURE_ENVIRONMENT}:${AGENT_TAB_ID}`,
  providerSessionId: "design-draft-session",
  sourceGeneration: "generation-1",
};

/**
 * Design commands go to the spec's real design service; the agent's go to the
 * held-send backend, which has no model and counts what it was asked to send.
 */
function install(canvasId: string): true {
  installDesignCanvasFixture();
  const design = window.orkestrator!;
  installHeldSendBackend(true, identity);
  const agent = window.orkestrator!;
  window.orkestrator = {
    ...agent,
    invoke: <T,>(command: string, args?: Record<string, unknown>) =>
      command.startsWith("design_")
        ? design.invoke<T>(command, args)
        : agent.invoke<T>(command, args),
  };
  const root: PaneLeaf = {
    kind: "leaf",
    id: PANE_ID,
    tabs: [
      { id: DESIGN_TAB_ID, type: "design-canvas", designCanvasData: { canvasId } },
      {
        id: AGENT_TAB_ID,
        type: "agent-native",
        embeddedIn: DESIGN_TAB_ID,
        nativeAgentData: {
          platform: "codex",
          environmentId: identity.environmentId,
          sessionId: identity.providerSessionId,
          isLocal: true,
        },
      },
    ],
    activeTabId: DESIGN_TAB_ID,
  };
  appCommandStore(usePaneLayoutStore.def).setState({
    activeEnvironmentId: identity.environmentId,
    hydration: new Map([[identity.environmentId, "done"]]),
    environments: new Map([
      [identity.environmentId, { containerId: null, activePaneId: PANE_ID, root }],
    ]),
  });
  return true;
}

let installed: true | undefined;

/**
 * A design tab with its agent in the panel, in the app's own pane tree: the
 * real canvas, dock and composer. `canvasId` names a canvas of the spec's
 * design service, linked to the agent tab `design-draft-agent`.
 */
export function DesignAgentDraftFixture() {
  // Once per page: StrictMode runs this twice, and a second install would reset the panes.
  useState(
    () => (installed ??= install(new URLSearchParams(window.location.search).get("canvasId")!)),
  );
  // As the app configures it, so a press on a tab is a click until it moves.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));
  const node = usePaneLayoutStore((state) => state.environments.get(identity.environmentId)?.root);
  if (!node) return null;
  return (
    <main className="relative h-screen w-screen overflow-hidden bg-background text-foreground">
      <DndContext sensors={sensors}>
        <PaneTree node={node} containerId={null} environmentId={identity.environmentId} isActive />
      </DndContext>
    </main>
  );
}
