import type { BackendId } from "@orkestrator/protocol/federation";
import { Container, Laptop, Loader2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  useEnvironmentCreateStore,
  type PendingEnvironmentCreate,
} from "@/stores/environmentCreateStore";

export interface PendingEnvironmentTarget {
  nodeId: BackendId;
  projectId: string;
}

/**
 * "Creating…" rows for the environment creates this window has in flight on
 * the given projects (ui-performance 2006, FB-6). A placeholder is a view of a
 * request, not an environment: it is not selectable, sortable or focusable,
 * and its temporary id never leaves the window. The real row replaces it when
 * the backend answers.
 */
export function PendingEnvironmentRows({
  targets,
}: {
  targets: readonly PendingEnvironmentTarget[];
}) {
  const pending = useEnvironmentCreateStore(
    useShallow((state) =>
      state.pending.filter((entry) =>
        targets.some(
          (target) => target.nodeId === entry.nodeId && target.projectId === entry.projectId,
        ),
      ),
    ),
  );
  if (pending.length === 0) return null;
  return (
    <>
      {pending.map((entry) => (
        <PendingEnvironmentRow key={entry.id} entry={entry} />
      ))}
    </>
  );
}

function PendingEnvironmentRow({ entry }: { entry: PendingEnvironmentCreate }) {
  const name = entry.name || "New environment";
  const TypeIcon = entry.environmentType === "local" ? Laptop : Container;
  return (
    <div
      role="status"
      aria-label={`Creating ${name}`}
      data-testid="pending-environment-row"
      className="mx-1 flex cursor-default items-center rounded-lg border border-transparent"
    >
      {/* The grip's width, so the spinner lines up with the other rows' markers. */}
      <span aria-hidden="true" className="h-6 w-4 shrink-0" />
      <div className="flex min-w-0 flex-1 items-center gap-2 py-1 pr-2 text-[13px] text-muted-foreground">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-amber-500" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium leading-4">{name}</span>
            <TypeIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
          </span>
          <span className="truncate text-[11px] font-normal leading-4 text-zinc-500">
            Creating…
          </span>
        </span>
      </div>
    </div>
  );
}
