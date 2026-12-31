import { randomUUID } from "node:crypto";
import { parseCommandToken } from "@orkestrator/protocol/agent-slash-commands";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { parseNativeAgentCommandIntent } from "@orkestrator/protocol/agent-command-catalogue";
import { queuedPromptEditText } from "@orkestrator/protocol/initial-prompt-attachments";
import { parseClaudeTmuxStateKey } from "@orkestrator/protocol/tmux-prompt";
import { promptDraftWithAnnotations } from "@orkestrator/protocol/transcript-annotations";
import { composeDraftHoldsQueue } from "../compose-draft-occupancy.js";
import { isNonBlankString, isRecord } from "./shared.js";

export function transferTarget(queueKey: string, environmentId: string) {
  const [agent = "", key, extra] = queueKey.split("\0");
  const tmux = agent === "claude-tmux" ? parseClaudeTmuxStateKey(key ?? "") : null;
  if (
    !key ||
    extra !== undefined ||
    !isNonBlankString(environmentId) ||
    !(tmux
      ? tmux.environmentId === environmentId
      : isAgentPlatform(agent) &&
        key.startsWith(`env-${environmentId}:`) &&
        key.length > environmentId.length + 5)
  )
    throw new Error("Invalid prompt transfer destination");
  const suffix = `${environmentId}:${encodeURIComponent(key)}`;
  return { agent, tmux, draftKey: `${agent}:${suffix}`, fallbackKey: `agent-native:${suffix}` };
}

export function transferDraftValue(
  agent: string,
  message: Record<string, unknown>,
  previous: unknown,
  operationId: string,
) {
  if (composeDraftHoldsQueue(previous) || (isRecord(previous) && previous.text !== "")) return null;
  const metadata = isRecord(previous) ? previous.metadata : undefined;
  if (
    metadata !== undefined &&
    (!isRecord(metadata) ||
      metadata.queuedLiteral ||
      metadata.followUp ||
      metadata.requestId ||
      metadata.commandSelection ||
      metadata.pendingTranscriptConfirmation)
  )
    return null;
  const raw = message.attachments ?? [];
  if (!Array.isArray(raw) || typeof message.text !== "string")
    throw new Error("Invalid queued prompt");
  const attachments = raw.map((item: unknown) => {
    if (
      !isRecord(item) ||
      !isNonBlankString(item.path) ||
      (item.type !== "file" && item.type !== "image") ||
      (agent === "claude-tmux" && item.type !== "image")
    )
      throw new Error("Invalid queued attachment");
    return {
      ...item,
      id: isNonBlankString(item.id) ? item.id : randomUUID(),
      path: item.path,
      name: isNonBlankString(item.name)
        ? item.name
        : isNonBlankString(item.filename)
          ? item.filename
          : item.path.split("/").at(-1),
      ...(typeof item.dataUrl === "string" ? { previewUrl: item.dataUrl } : {}),
    };
  });
  if (!message.text.trim() && !attachments.length) throw new Error("Empty queued prompt");
  const base = { mentions: [], attachments, annotations: [], operationId };
  if (agent === "claude-tmux") return { ...base, text: message.text };
  // The quotes go back to being draft annotations, so the composer shows the
  // user's words and sends the quotes with them again.
  const { text, annotations } = promptDraftWithAnnotations(
    queuedPromptEditText(message.text, attachments),
  );
  const command = parseNativeAgentCommandIntent(message.command);
  if (message.command !== undefined && !command) throw new Error("Invalid command");
  const token = parseCommandToken(text, ["/", "$"])?.token;
  if (command?.kind === "selected" && (!token || token.length > 256))
    throw new Error("Invalid command token");
  return {
    ...base,
    text,
    annotations,
    metadata: {
      ...metadata,
      platform: agent,
      ...(command?.kind === "selected"
        ? { commandSelection: { ...command, token, platform: agent } }
        : {}),
      ...(command?.kind === "literal" ? { queuedLiteral: true } : {}),
      ...(typeof message.model === "string" ? { modelId: message.model } : {}),
      ...(typeof message.reasoningEffort === "string"
        ? { reasoningId: message.reasoningEffort }
        : {}),
      ...(typeof message.fastMode === "boolean" ? { fastMode: message.fastMode } : {}),
      ...(message.mode === "plan" || message.mode === "build" ? { mode: message.mode } : {}),
      ...(typeof (message.executionAgent ?? message.agent) === "string"
        ? { executionProfileId: message.executionAgent ?? message.agent }
        : {}),
      ...(typeof message.promptSuggestions === "boolean"
        ? { promptSuggestions: message.promptSuggestions }
        : {}),
      ...(typeof message.includeLocalSettings === "boolean"
        ? { includeLocalSettings: message.includeLocalSettings }
        : {}),
    },
  };
}
