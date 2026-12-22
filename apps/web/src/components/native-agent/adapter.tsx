import type { WorkspaceAttachment } from "@/components/chat/NativeAttachmentMenu";
import type { CoordinatorOpeningPrompt } from "./startup-prompt-preview";
import type { NativeAgentResumeIntent } from "@/lib/native-agent-resume-requests";
import type { ReactNode } from "react";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { ReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import {
  nativeAgentCapabilities,
  type NativeAgentCapabilities,
  type NativeAgentTabData,
} from "@orkestrator/protocol/native-agent";
import type { AgentPlatformBadge } from "@/components/chat/AgentModelPicker";

export interface AgentNativeTabProps {
  tabId: string;
  data: NativeAgentTabData;
  isActive: boolean;
  /**
   * Laid out but not on screen: the mobile pane switcher shows another pane
   * over this tab's pane. The transcript keeps its scroll state engaged, so
   * switching back is not an activation that re-locks it to the end.
   */
  hiddenByLayout?: boolean;
  ownsGlobalShortcuts?: boolean;
  initialPrompt?: string;
  /** Renderer-local snapshot of the opening prompt's staged files. */
  initialPromptAttachments?: readonly WorkspaceAttachment[];
  coordinatorOpeningPrompt?: CoordinatorOpeningPrompt;
  claimCoordinatorOpeningPrompt?: (requestId: string) => boolean;
  onCoordinatorOpeningPromptSettled?: (requestId: string, error?: string) => void;
  isReviewTab?: boolean;
  /** The mode a single review started with; shown above the composer. */
  reviewTestCoverage?: ReviewTestCoverageMode;
  hideStructuredOutput?: boolean;
  initialAgentPlatform?: AgentPlatform;
  initialAgentModel?: string;
  initialReasoningEffort?: string;
  initialConversationMode?: "build" | "plan";
  initialFastMode?: boolean;
  initialExecutionProfileId?: string;
  agentHandoffId?: string;
  consumedAgentHandoffId?: string;
  refreshRequestId?: number;
  executionPolicy?: "coordinator-read-only";
  coordinatorProjectId?: string;
  /** Only the main Orkestrator conversation has the project directory tools. */
  mentionHomeDirectory?: boolean;
  /** The coordinator conversation this tab shows; keys its Actions panel's manual marks. */
  coordinatorConversationId?: string;
  coordinatorWorkspacePath?: string;
  /**
   * Binds an unassigned tab to a platform through backend authority.
   *
   * Present only for coordinator conversations, where the durable workspace —
   * not the pane layout — decides which provider a conversation belongs to.
   * Supplying it also removes Resume, which has no meaning for a session the
   * workspace owns.
   */
  onAssignPlatform?: (
    platform: AgentPlatform,
    prompt: string,
    options: {
      modelId?: string;
      reasoningId?: string;
      fastMode: boolean;
      mode?: "build" | "plan";
      executionProfileId?: string;
    },
  ) => Promise<void>;
  /**
   * Runs before a message typed into an assigned conversation's composer is
   * sent (`!` commands excepted), after local validation. Resolving sends the
   * validated draft only if it is still unchanged and mounted; false cancels.
   * Rejecting keeps the draft and shows the error. Unless it will join the
   * queue, the prompt is drawn in the transcript as sent while this is pending,
   * with the composer empty and disabled; a stopped send puts it back. Other
   * draft edits cancel this send.
   *
   * On an unassigned tab its owner runs the check inside `onAssignPlatform`;
   * `coordinatorOpeningPrompt` is then the first prompt that check is holding.
   */
  beforeSend?: () => Promise<void | boolean>;
  /** Narrows the unassigned composer to the platforms this surface qualifies. */
  availablePlatforms?: readonly AgentPlatform[];
  /**
   * Per-platform caveats shown inside the unassigned composer's picker.
   *
   * A coordinator platform's read-only boundary and its ability to deliver
   * worker replies differ per platform, so the qualification reason travels
   * with the platform and is shown while the platform is being chosen rather
   * than discovered when a delegated worker never reports back.
   */
  platformNotes?: Partial<Record<AgentPlatform, string>>;
  /** A named property per platform for the same picker, such as a read-only tier. */
  platformBadges?: Partial<Record<AgentPlatform, AgentPlatformBadge>>;
  unassignedPlaceholder?: string;
  /** Composer copy shared by assigned and unassigned conversations. */
  composerPlaceholder?: string;
  /**
   * Why this conversation cannot send right now. The transcript still loads, and
   * nothing that could start a provider runs while this is set.
   */
  sendingHeldReason?: string;
  emptyPlatformsMessage?: string;
  /** A control beside `emptyPlatformsMessage`, for the setting it names. */
  emptyPlatformsAction?: ReactNode;
  /** Example requests the unassigned composer offers while it is empty. */
  unassignedStarterPrompts?: readonly string[];
  /** An explanation shown above the unassigned composer, such as a first-run card. */
  unassignedIntro?: ReactNode;
  /**
   * A short line under the composer, assigned or not: what this conversation
   * can do, or a way of using the composer nothing else on screen mentions.
   */
  composerHint?: ReactNode;
  /** Open the shared resume dialog as soon as the controller mounts. */
  initialResumeOpen?: boolean;
  /**
   * A conversation the tab was opened to resume (`native-agent-resume-requests`):
   * the tab resumes it through the picker's own handler after a successful
   * layout save. A failed save offers a retry for the same conversation.
   */
  initialResume?: NativeAgentResumeIntent;
}

/** Provider metadata consumed by the one shared native-agent controller. */
export interface NativeAgentAdapter {
  platform: AgentPlatform;
  label: string;
  capabilities: NativeAgentCapabilities;
}

/**
 * Only the display label is renderer-owned. Capabilities come from the shared
 * protocol table so the composer's enqueue decision cannot disagree with the
 * backend projection that has to surface the queue it produces.
 */
function adapter(platform: AgentPlatform, label: string): NativeAgentAdapter {
  return { platform, label, capabilities: nativeAgentCapabilities(platform) };
}

export const nativeAgentAdapters: Readonly<Record<AgentPlatform, NativeAgentAdapter>> = {
  claude: adapter("claude", "Claude"),
  codex: adapter("codex", "Codex"),
  opencode: adapter("opencode", "OpenCode"),
  cursor: adapter("cursor", "Cursor Agent"),
  grok: adapter("grok", "Grok Build"),
  pi: adapter("pi", "Pi"),
  antigravity: adapter("antigravity", "Antigravity"),
};

export function getNativeAgentAdapter(platform: AgentPlatform): NativeAgentAdapter {
  return nativeAgentAdapters[platform];
}

/**
 * Registry lookup for a platform that has not been narrowed yet — a persisted
 * pane record, or any other value that reaches the renderer as a plain string.
 * `hasOwnProperty` keeps `"constructor"` and friends from resolving through
 * `Object.prototype` to something that is not an adapter.
 */
export function findNativeAgentAdapter(platform: string): NativeAgentAdapter | undefined {
  return Object.prototype.hasOwnProperty.call(nativeAgentAdapters, platform)
    ? nativeAgentAdapters[platform as AgentPlatform]
    : undefined;
}
