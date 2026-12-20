/** Ordered for display. Priority is independent of the ticket's column and manual order. */
export const TICKET_PRIORITIES = [
  "critical",
  "very-high",
  "high",
  "medium",
  "low",
  "very-low",
] as const;
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];
export const DEFAULT_TICKET_PRIORITY: TicketPriority = "medium";

export const TICKET_PRIORITY: Record<TicketPriority, { label: string; criteria: string }> = {
  critical: { label: "Critical", criteria: "Active outage, data loss or security breach." },
  "very-high": { label: "Very high", criteria: "Core work blocked with no workaround." },
  high: { label: "High", criteria: "Major disruption with a costly workaround." },
  medium: { label: "Medium", criteria: "Routine fix or planned improvement." },
  low: { label: "Low", criteria: "Minor friction with an easy workaround." },
  "very-low": { label: "Very low", criteria: "Optional polish with no impact on work." },
};

export function isTicketPriority(value: unknown): value is TicketPriority {
  return typeof value === "string" && TICKET_PRIORITIES.some((priority) => priority === value);
}

export const TICKET_PRIORITY_GUIDANCE = TICKET_PRIORITIES.map(
  (priority) =>
    `${priority}${priority === DEFAULT_TICKET_PRIORITY ? " (default)" : ""} — ${TICKET_PRIORITY[priority].criteria}`,
).join(" ");
