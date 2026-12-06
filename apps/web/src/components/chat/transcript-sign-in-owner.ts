import { createContext, useContext } from "react";

/**
 * Whether the transcript's host shows the sign-in for its latest failure
 * itself. A pipeline step does: its one sign-in card sits under the failure
 * and retries the step afterwards, so rows do not add a second sign-in of
 * their own (Claude's card under a terminal error row, OpenCode's action in a
 * credential error row). Absent a host, rows keep theirs.
 */
export const TranscriptSignInOwnerContext = createContext<string | undefined>(undefined);

export function useHostOwnsSignIn(rowId: string): boolean {
  return useContext(TranscriptSignInOwnerContext) === rowId;
}
