import {
  AlertOctagon,
  ChevronDown,
  ChevronUp,
  ChevronsDown,
  ChevronsUp,
  Equal,
} from "lucide-react";
import {
  DEFAULT_TICKET_PRIORITY,
  isTicketPriority,
  TICKET_PRIORITIES,
  TICKET_PRIORITY,
  type TicketPriority,
} from "@orkestrator/protocol/ticket-priority";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const marks = {
  critical: [AlertOctagon, "text-failure"],
  "very-high": [ChevronsUp, "text-orange-400"],
  high: [ChevronUp, "text-amber-400"],
  medium: [Equal, "text-muted-foreground"],
  low: [ChevronDown, "text-sky-400"],
  "very-low": [ChevronsDown, "text-muted-foreground"],
} as const;

function PriorityLabel({ value }: { value: TicketPriority }) {
  const [Icon, color] = marks[value];
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium">
      <Icon aria-hidden className={cn("size-3.5", color)} />
      {TICKET_PRIORITY[value].label}
    </span>
  );
}

/** The same criteria are published to agents and shown alongside each option for touch users. */
export function TicketPriorityBadge({
  priority,
  onChange,
  disabled,
}: {
  priority?: TicketPriority;
  onChange?: (priority: TicketPriority) => void;
  /** While a save is in flight, so a newer choice cannot be lost when it lands. */
  disabled?: boolean;
}) {
  const value = priority ?? DEFAULT_TICKET_PRIORITY;
  const { label, criteria } = TICKET_PRIORITY[value];
  const hint = (
    <TooltipContent
      side={onChange ? "top" : "bottom"}
      sideOffset={5}
      collisionPadding={8}
      className="max-w-60"
    >
      <span className="font-semibold">{label} priority</span>
      <p>{criteria}</p>
    </TooltipContent>
  );
  if (!onChange) {
    return (
      <Tooltip disableHoverableContent>
        <TooltipTrigger asChild>
          <span className="inline-flex text-muted-foreground" data-testid="ticket-priority">
            <span className="sr-only">Priority </span>
            <PriorityLabel value={value} />
          </span>
        </TooltipTrigger>
        {hint}
      </Tooltip>
    );
  }
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (isTicketPriority(next)) onChange(next);
      }}
    >
      <Tooltip disableHoverableContent>
        <TooltipTrigger asChild>
          <SelectTrigger size="sm" aria-label="Ticket priority" className="gap-1.5 px-2 text-xs">
            <span className="text-muted-foreground">Priority</span>
            <SelectValue>
              <PriorityLabel value={value} />
            </SelectValue>
          </SelectTrigger>
        </TooltipTrigger>
        {hint}
      </Tooltip>
      <SelectContent
        position="popper"
        align="start"
        collisionPadding={12}
        className="w-80 max-w-[calc(100vw-1.5rem)]"
      >
        {TICKET_PRIORITIES.map((level) => (
          <SelectItem key={level} value={level} textValue={TICKET_PRIORITY[level].label}>
            <span className="flex flex-col items-start gap-0.5">
              <PriorityLabel value={level} />
              <span className="text-xs text-muted-foreground">
                {TICKET_PRIORITY[level].criteria}
              </span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
