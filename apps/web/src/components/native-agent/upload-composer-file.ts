import { toast } from "sonner";
import { workspaceAttachmentType } from "@/components/chat/NativeAttachmentMenu";
import { backendForScope } from "@/lib/backend/scope-backend";
import { MAX_PROMPT_ATTACHMENTS } from "@/lib/chat/workspace-attachments";
import { encodeBytesAsBase64, MAX_EXTERNAL_FILE_BYTES } from "@/lib/external-file";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { createUuid } from "@/lib/uuid";
import { nativeComposeDraft, nativeComposeStore } from "@/stores/nativeComposeStore";

interface UploadTarget {
  scope: NodeScope;
  sessionKey: string;
  environmentId: string;
  files: boolean;
  images: boolean;
  defaultFastMode?: boolean;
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
    const supported = type === "image" ? target.images : target.files;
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
      // Image-only agents reject a document part outright. A normal @ mention
      // still gives their tools the uploaded path, including in a first prompt.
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
