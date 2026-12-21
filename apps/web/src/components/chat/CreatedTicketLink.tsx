import { Ticket } from "lucide-react";
import type { NativeToolInvocationPart } from "@/lib/chat/native-message-types";
import { useRichTranscriptScope } from "@/lib/chat/rich-identity";
import { createdTicket } from "@/lib/chat/ticket-creation";
import { useNodeScope } from "@/lib/node-scope/providers";
import { openTicketOnScopeBoard } from "@/lib/open-ticket-on-board";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useToolDetails } from "./NativeMessage.shared";

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function CreatedTicketLink({ part }: { part: NativeToolInvocationPart }) {
  const scope = useNodeScope();
  const environmentId = useRichTranscriptScope()?.environmentId;
  // The environment-scoped tool omits projectId. A coordinator can target a
  // different project, so prefer the project returned by its tool.
  const environmentProject = useEnvironmentStore(
    (state) => state.environments.find((env) => env.id === environmentId)?.projectId,
  );
  const { details } = useToolDetails(part.detailRef, true);
  if (details?.toolError) return null;
  const ticket = createdTicket(details?.toolOutput ?? part.toolOutput);
  if (!ticket) return null;
  const { id, ticketNumber: number, title } = ticket;
  const projectId = ticket.projectId || text(part.toolArgs?.projectId) || environmentProject;
  if (!projectId || (!number && !title)) return null;
  return (
    <button
      type="button"
      role="link"
      className="flex w-full px-3 py-2 items-baseline gap-2 rounded-sm text-left text-sm text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
      title="Open ticket on the Kanban board"
      onClick={() => openTicketOnScopeBoard(scope, projectId, id)}
    >
      <Ticket aria-hidden="true" className="size-4 shrink-0 self-start mt-0.5" />
      <span className="min-w-0 wrap-anywhere">
        {number && <strong>{number}</strong>}
        {number && title && " — "}
        {title}
      </span>
    </button>
  );
}
