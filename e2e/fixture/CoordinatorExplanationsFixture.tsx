import { useRef, useState } from "react";
import { NativeComposeDock } from "../../apps/web/src/components/chat/NativeComposeDock";
import {
  MOBILE_FIRST_MESSAGE_PLACEHOLDER,
  NativeComposeBar,
} from "../../apps/web/src/components/chat/NativeComposeBar";
import type { MentionableInputRef } from "../../apps/web/src/components/chat/MentionableInput";
import { AgentModelPicker } from "../../apps/web/src/components/chat/AgentModelPicker";
import { COORDINATOR_COMPOSER_PLACEHOLDER } from "../../apps/web/src/components/projects/CoordinatorPanelNotices";
import { CoordinatorIntroCard } from "../../apps/web/src/components/projects/CoordinatorIntro";
import { CoordinatorToolbar } from "../../apps/web/src/components/projects/CoordinatorToolbar";
import type { CoordinatorSnapshot, ProjectGitStatus } from "@orkestrator/protocol/coordinator";
import { readFailuresFreshnessNotice } from "../../apps/web/src/lib/view-freshness";

const snapshot: CoordinatorSnapshot = {
  workspace: {
    version: 1,
    id: "fixture-coordinator",
    projectId: "fixture-project",
    executionPolicy: "coordinator-read-only",
    lifecycleState: "ready",
    conversations: [],
    selectedConversationId: null,
    repositoryContextRevision: 1,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  },
  projectPath: "/fixture",
  controlMcp: { enabled: true, running: true, error: null },
  workflows: [],
  providerAvailability: { codex: { tier: "enforced", available: true, delegation: true } },
};

const upToDate: ProjectGitStatus = {
  projectId: "fixture-project",
  repositoryRoot: "/fixture",
  revision: 1,
  branch: "main",
  detached: false,
  unborn: false,
  headCommit: "a".repeat(40),
  upstream: "origin/main",
  remote: "origin",
  ahead: 0,
  behind: 0,
  remoteState: "fresh",
  fetchedAt: new Date(0).toISOString(),
  trackedChanges: 0,
  untrackedChanges: 0,
  conflicts: 0,
  mergeInProgress: false,
  rebaseInProgress: false,
  sequencerInProgress: false,
  operationState: "idle",
  repositoryOperationBlockedReason: null,
  branches: [{ name: "main", ref: "refs/heads/main", kind: "local" }],
  lastError: null,
};

const longBranch = "feature/a-branch-name-that-is-much-too-long-for-a-phone";

/** `?git=` picks the checkout state the toolbar shows; without it, none has been read yet. */
const GIT_STATES: Record<string, ProjectGitStatus> = {
  "up-to-date": upToDate,
  // Everything the row can hold at once: a long branch, a long status and Sync.
  crowded: {
    ...upToDate,
    branch: longBranch,
    behind: 128,
    branches: [{ name: longBranch, ref: `refs/heads/${longBranch}`, kind: "local" }],
  },
  behind: { ...upToDate, behind: 59 },
  "no-comparison": { ...upToDate, ahead: null, behind: null },
  "update-failed": {
    ...upToDate,
    behind: 59,
    lastError: {
      operation: "sync",
      message:
        "A Git lock file left since 2026-12-22 12:47 UTC is blocking this checkout: /fixture/.git/index.lock. The Git process that made it was probably stopped before it finished. If no Git command is running there, delete the file and try again.",
      occurredAt: new Date(0).toISOString(),
      retryable: true,
    },
  },
};

export function CoordinatorExplanationsFixture() {
  const gitState = new URLSearchParams(window.location.search).get("git") ?? "";
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  const inputRef = useRef<MentionableInputRef>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  return (
    <main className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
      <CoordinatorToolbar
        snapshot={snapshot}
        git={GIT_STATES[gitState] ?? null}
        gitBusy={false}
        fetching={false}
        conversationBusy={false}
        freshness={
          gitState === "crowded" ? readFailuresFreshnessNotice(4, "the coordinator") : null
        }
        runGit={async () => {}}
        prepareSwitch={async () => {}}
        activeTurn={null}
        selectedAgent="codex"
        paused={false}
        onPause={() => {}}
      />
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <NativeComposeDock centered>
          <CoordinatorIntroCard />
          <NativeComposeBar
            inputRef={inputRef}
            inputContainerRef={containerRef}
            text={text}
            mentions={[]}
            onTextAndMentionsChange={setText}
            onCursorPositionChange={() => {}}
            onKeyDown={() => {}}
            attachments={[]}
            onRemoveAttachment={() => {}}
            placeholder={COORDINATOR_COMPOSER_PLACEHOLDER}
            // A fresh conversation has no agent yet, as UnassignedNativeAgentComposer.
            mobilePlaceholder={MOBILE_FIRST_MESSAGE_PLACEHOLDER}
            primaryControls={
              <AgentModelPicker
                models={[{ platform: "codex", id: "model", label: "Fixture model" }]}
                enabledPlatforms={["codex", "cursor", "pi"]}
                selectedPlatform="codex"
                reasoningOptions={[]}
                selectedModelId="model"
                selectedModelLabel="Fixture model"
                onModelChange={() => {}}
                platformNotes={{ cursor: "The Cursor SDK only asks about some operations." }}
                platformBadges={{
                  codex: {
                    label: "Read-only · Enforced",
                    description: "Enforced",
                    tone: "positive",
                  },
                  cursor: {
                    label: "Read-only · Provider-configured",
                    description: "Provider-configured",
                    tone: "caution",
                  },
                  pi: { label: "Read-only · Advisory", description: "Advisory", tone: "caution" },
                }}
              />
            }
            onSend={() => setSent(true)}
          />
          <button onClick={() => setText("Explain this project")}>Explain this project</button>
          {sent ? <output>Message sent</output> : null}
        </NativeComposeDock>
      </div>
    </main>
  );
}
