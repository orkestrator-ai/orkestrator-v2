import {
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleHelp,
  Eye,
  FilePenLine,
  Hourglass,
} from "lucide-react";
import type { KanbanStatus } from "@/stores/kanbanStore";
import { cn } from "@/lib/utils";

export type TicketState = KanbanStatus | "draft" | "loading" | "unavailable";
export const ticketStatuses = {
  backlog: {
    label: "Backlog",
    icon: CircleDashed,
    color: "text-muted-foreground",
    accent: "bg-status-stopped",
  },
  "in-progress": {
    label: "In progress",
    icon: CircleDot,
    color: "text-primary",
    accent: "bg-primary",
  },
  review: { label: "Review", icon: Eye, color: "text-amber-400", accent: "bg-amber-500" },
  done: { label: "Done", icon: CircleCheck, color: "text-success", accent: "bg-success" },
  draft: {
    label: "Draft",
    icon: FilePenLine,
    color: "text-muted-foreground",
    accent: "bg-foreground/10",
  },
  loading: {
    label: "Loading…",
    icon: Hourglass,
    color: "text-muted-foreground",
    accent: "bg-foreground/10",
  },
  unavailable: {
    label: "Ticket unavailable",
    icon: CircleHelp,
    color: "text-failure",
    accent: "bg-failure",
  },
} satisfies Record<
  TicketState,
  { label: string; icon: typeof CircleCheck; color: string; accent: string }
>;

export function TicketStatus({
  status,
  heading = false,
}: {
  status: TicketState;
  heading?: boolean;
}) {
  const { icon: Icon, label, color } = ticketStatuses[status];
  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5",
        !heading && "text-xs font-medium text-muted-foreground",
      )}
    >
      <Icon aria-hidden className={cn("size-4 shrink-0", color)} />
      {label}
    </span>
  );
}
