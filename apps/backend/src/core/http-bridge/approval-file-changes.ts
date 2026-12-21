import { AGENT_INTERACTION_LIMITS } from "@orkestrator/protocol/agent-interactions";
import { ProviderUnavailableError } from "../agent-provider-contract.js";
import { asRecord, nonEmptyString, truncatedText } from "../agent-provider-runtime.js";

const MAX_RENDERED_FILE_CHANGES = 48;
const MAX_RENDERED_FILE_CHANGE_TEXT_LENGTH = 256;

/** The first file paths an approval names, each bounded for a card body. */
export function renderedFilePaths(paths: readonly unknown[]): string[] {
  return paths
    .slice(0, MAX_RENDERED_FILE_CHANGES)
    .map((path) => truncatedText(path, "File", MAX_RENDERED_FILE_CHANGE_TEXT_LENGTH));
}

/**
 * The `kind: path` lines of a tool approval's file changes (Codex, Pi, Cursor
 * and older ACP bridges), with how many more changes the card leaves out.
 * A change without a path is a malformed request.
 */
export function renderedFileChanges(rawChanges: readonly unknown[]): {
  changes: string[];
  hiddenChangeCount: number;
} {
  const changes = rawChanges.slice(0, MAX_RENDERED_FILE_CHANGES).map((rawChange) => {
    const change = asRecord(rawChange);
    const path = nonEmptyString(change?.path);
    if (!change || !path) {
      throw new ProviderUnavailableError("Bridge returned a malformed file change");
    }
    const changeKind = nonEmptyString(change.kind) ?? "update";
    return truncatedText(
      `${changeKind}: ${path}`,
      "File change",
      // A single change can show its entire path in the card body.
      rawChanges.length === 1
        ? AGENT_INTERACTION_LIMITS.maxFileChangePathLength + 16
        : MAX_RENDERED_FILE_CHANGE_TEXT_LENGTH,
    );
  });
  return { changes, hiddenChangeCount: rawChanges.length - changes.length };
}
