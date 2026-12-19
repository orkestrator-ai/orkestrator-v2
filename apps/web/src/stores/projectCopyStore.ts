import type { BackendId } from "@orkestrator/protocol/federation";
import { create } from "zustand";

/**
 * The open "Copy project to machine" dialog, if any. Any project menu opens
 * it (this machine's projects and other machines'), and so does a
 * coordinator's request to copy its project, which the user approves there.
 */
export interface ProjectCopyDialogRequest {
  source: { nodeId: string; projectId: string };
  /** Preselected (and, for a coordinator's request, fixed) target machine. */
  targetNodeId?: string;
  location?: string;
  /** Paths to tick in addition to the suggested ones. */
  paths?: string[];
  /** The coordinator request this copy approves. */
  actionRequestId?: string;
  owner?: BackendId;
  /**
   * The owner's authoritative list no longer holds the request (another
   * window decided it, or the machine left the fleet). Never set while this
   * window's own decision is in flight or the owner is merely disconnected.
   */
  settled?: boolean;
  /**
   * Starts this window's decision on the request: the queue stops offering it
   * until the returned `finish` reconciles the owner's list.
   */
  beginDecision?: () => () => void;
  reason?: string;
}

interface ProjectCopyStore {
  request: ProjectCopyDialogRequest | null;
  open: (request: ProjectCopyDialogRequest) => void;
  close: () => void;
}

export const useProjectCopyStore = create<ProjectCopyStore>((set) => ({
  request: null,
  open: (request) => set({ request }),
  close: () => set({ request: null }),
}));
