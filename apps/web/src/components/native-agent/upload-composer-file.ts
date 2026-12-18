import { toast } from "sonner";
import { workspaceAttachmentType } from "@/components/chat/NativeAttachmentMenu";
import { backendForScope } from "@/lib/backend/scope-backend";
import { isTextAttachmentContent } from "@/lib/chat/attachment-capabilities";
import { MAX_PROMPT_ATTACHMENTS } from "@/lib/chat/workspace-attachments";
import { encodeBytesAsBase64, MAX_EXTERNAL_FILE_BYTES } from "@/lib/external-file";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { createUuid } from "@/lib/uuid";
import {
  nativeComposeDraft,
  nativeComposerContent,
  nativeComposeStore,
  type NativeComposeDraft,
} from "@/stores/nativeComposeStore";

/** What the agent and model behind the draft accept, read when the write settles. */
export interface UploadCapabilities {
  files: boolean;
  images: boolean;
  /** The bridge embeds file contents as text and refuses binary content (ACP). */
  textFilesOnly?: boolean;
}

interface UploadTarget {
  scope: NodeScope;
  sessionKey: string;
  environmentId: string;
  /**
   * Called after the upload, not when the file is chosen: the model or agent
   * can change while a remote write is in flight, and an attachment the new
   * one refuses would leave a draft Send cannot dispatch.
   */
  capabilities: () => UploadCapabilities;
  defaultFastMode?: boolean;
}

/**
 * Whether the composer holds work that restoring other content into it would
 * mix with. A pending upload counts even while the draft looks empty: it
 * lands in this draft when the write settles.
 */
export function composerHoldsWork(draft: NativeComposeDraft): boolean {
  const current = nativeComposerContent(draft);
  return Boolean(
    draft.uploadId ||
    current.text.trim() ||
    current.attachments.length ||
    current.annotations.length ||
    current.mentions.length,
  );
}

/** Keep the browser File and encoded bytes out of the draft and its autosaves. */
export async function uploadComposerFile(file: File, target: UploadTarget) {
  const { scope, sessionKey, environmentId } = target;
  const store = scope.store(nativeComposeStore);
  const read = () => nativeComposeDraft(store.getState(), sessionKey);
  const draft = read();
  if (draft.uploadId || draft.composerHidden || draft.submissionPending || draft.heldSubmit) return;
  if (file.size > MAX_EXTERNAL_FILE_BYTES) {
    toast.error("File too large", { description: "Choose a file up to 8 MiB." });
    return;
  }
  if (draft.attachments.length >= MAX_PROMPT_ATTACHMENTS) {
    toast.error(`A prompt can carry at most ${MAX_PROMPT_ATTACHMENTS} attachments.`);
    return;
  }
  const uploadId = createUuid();
  store.getState().updateDraft(sessionKey, {
    ...(!store.getState().drafts.has(sessionKey)
      ? { fastMode: target.defaultFastMode ?? false }
      : {}),
    uploadId,
  });
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (read().uploadId !== uploadId) return;
    const saved = await backendForScope(scope).uploadPromptFile(
      environmentId,
      file.name,
      encodeBytesAsBase64(bytes),
    );
    // A tab can be switched away from, closed, or replaced during either await.
    const current = read();
    if (current.uploadId !== uploadId) return;
    const { name, path } = saved;
    const relativePath = saved.relativePath ?? path;
    const type = workspaceAttachmentType({ filename: name, relativePath });
    const capabilities = target.capabilities();
    const supported =
      type === "image"
        ? capabilities.images
        : capabilities.files && (!capabilities.textFilesOnly || isTextAttachmentContent(bytes));
    if (
      supported &&
      current.platform === draft.platform &&
      current.modelId === draft.modelId &&
      current.attachments.length < MAX_PROMPT_ATTACHMENTS
    ) {
      store.getState().editComposerDraft(sessionKey, {
        attachments: [...current.attachments, { id: uploadId, name, path, type }],
      });
    } else {
      // Image-only agents reject a document part outright, and text-only file
      // support rejects a PDF or binary file. A normal @ mention still gives
      // the agent's tools the uploaded path, including in a first prompt.
      const prefix = current.text && !/\s$/.test(current.text) ? current.text + " " : current.text;
      store.getState().editComposerDraft(sessionKey, {
        text: `${prefix}@${name} `,
        mentions: [
          ...current.mentions,
          { id: uploadId, filename: name, relativePath, start: prefix.length },
        ],
      });
    }
  } catch (error) {
    if (read().uploadId === uploadId) {
      toast.error("Could not upload file", {
        description: error instanceof Error ? error.message : "Try choosing the file again.",
      });
    }
  } finally {
    if (read().uploadId === uploadId)
      store.getState().updateDraft(sessionKey, { uploadId: undefined });
  }
}
