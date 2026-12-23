/**
 * The two side-by-side text comparisons (a file tab's save conflict and a
 * file sync's preview), as one on-demand chunk: each is about 2 KB over the
 * same Monaco modules, too little for a request of its own.
 */
export { FileSyncDiffPreview } from "@/components/files-panel/file-sync/FileSyncDiffPreview";
export { FileConflictDiff } from "./FileConflictDiff";
