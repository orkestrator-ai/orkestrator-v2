import { afterEach, expect, test } from "bun:test";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { nativeComposeStore } from "@/stores/nativeComposeStore";
import { serializeMentionsForLLM } from "@/hooks/useFileMentions";
import { MAX_EXTERNAL_FILE_BYTES } from "@/lib/external-file";
import { mockToastError, resetSonnerMocks } from "../../../../../tests/mocks/sonner";
import { firstPromptFromDraft } from "./launch-prompt-draft";
import { uploadComposerFile } from "./upload-composer-file";

afterEach(() => {
  cleanupNodeScopes();
  resetSonnerMocks();
});

const sessionKey = "env-worker:agent";
const saved = {
  name: "notes.md",
  relativePath: ".orkestrator/prompt-attachments/batch/notes.md",
  path: "/workspace/.orkestrator/prompt-attachments/batch/notes.md",
};
const file = () => new File([new Uint8Array([0, 255, 128])], "notes.md");
function leaf(response: unknown) {
  const client = new FakeNodeClient({ invoke: { upload_prompt_file: response } });
  const { scope, unmount } = renderInNodeScope(<div />, { client, role: "leaf" });
  const target = { scope, sessionKey, environmentId: "worker", files: true, images: true };
  const drafts = scope.store(nativeComposeStore).getState();
  const read = () => scope.store(nativeComposeStore).getState().drafts.get(sessionKey);
  return { client, target, drafts, read, unmount };
}

test("sends bytes to the leaf and finishes on the original draft after unmount, preserving edits", async () => {
  const gate = Promise.withResolvers<typeof saved>();
  const { client, target, drafts, read, unmount } = leaf(() => gate.promise);
  const pending = uploadComposerFile(file(), target);
  expect(read()?.uploadId).toBeTruthy();
  await uploadComposerFile(file(), target);
  drafts.editComposerDraft(sessionKey, { text: "Typed during upload" });
  unmount();
  gate.resolve(saved);
  await pending;
  expect(client.calls("upload_prompt_file")).toEqual([
    expect.objectContaining({
      args: {
        environmentId: "worker",
        filename: "notes.md",
        base64Data: "AP+A",
      },
    }),
  ]);
  expect(read()?.uploadId).toBeUndefined();
  expect(read()?.attachments).toEqual([
    expect.objectContaining({ type: "file", name: saved.name, path: saved.path }),
  ]);
  const prompt = firstPromptFromDraft(read()!, "agent", serializeMentionsForLLM);
  expect(prompt).toContain("Typed during upload");
  expect(prompt).toContain(saved.path);
});

test("a document for an image-only provider becomes a mention with the returned workspace path", async () => {
  const { target, drafts, read } = leaf(saved);
  drafts.editComposerDraft(sessionKey, { text: "Read @notes.md and" });
  await uploadComposerFile(file(), { ...target, files: false });
  expect(read()?.attachments).toEqual([]);
  expect(firstPromptFromDraft(read()!, "agent", serializeMentionsForLLM).trim()).toBe(
    `Read @notes.md and [@notes.md](${saved.relativePath})`,
  );
});

test("clearing a session while uploading cannot recreate the closed draft", async () => {
  const { target, drafts, read } = leaf(saved);
  const pending = uploadComposerFile(file(), target);
  drafts.clearSession(sessionKey);
  await pending;
  expect(read()).toBeUndefined();
});

test("oversize files never reach a node and a failed write preserves the draft and unlocks Send", async () => {
  const { target, client, drafts, read } = leaf(() => {
    throw new Error("Unavailable");
  });
  const huge = file();
  Object.defineProperty(huge, "size", { value: MAX_EXTERNAL_FILE_BYTES + 1 });
  drafts.editComposerDraft(sessionKey, { text: "Keep" });
  await uploadComposerFile(huge, target);
  expect(client.calls("upload_prompt_file")).toHaveLength(0);
  expect(mockToastError).toHaveBeenCalledWith("File too large", expect.anything());
  await uploadComposerFile(file(), target);
  expect(read()?.text).toBe("Keep");
  expect(read()?.attachments).toEqual([]);
  expect(read()?.uploadId).toBeUndefined();
  expect(mockToastError).toHaveBeenCalledWith("Could not upload file", {
    description: "Unavailable",
  });
});
