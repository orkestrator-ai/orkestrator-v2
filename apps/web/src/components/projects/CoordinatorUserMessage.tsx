import { useCallback, useEffect, useMemo, useState } from "react";
import type { Components } from "react-markdown";
import { toast } from "sonner";
import {
  agentMailboxId,
  agentMailOwnText,
  agentMailWaitsOnUser,
  type AgentMailMessageSummary,
} from "@orkestrator/protocol/agent-mail";
import { coordinatorRuntimeId, type CoordinatorSnapshot } from "@orkestrator/protocol/coordinator";
import { formatAgentMailTime, useAgentMailScope } from "@/components/agent-mail/agent-mail-ui";
import {
  isWebAddress,
  mailMarkdownComponents,
} from "@/components/agent-mail/mail-markdown-components";
import { MessageMarkdown } from "@/components/chat/MessageMarkdown";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAgentMailStore } from "@/stores/agentMailStore";

/** Rows drawn at once; dismissing one brings in the next. */
const MAX_SHOWN = 5;

/**
 * The messages this coordinator's workers marked for the user and nobody has
 * dismissed, newest first, whichever open conversation they were sent to. They
 * come from the mailbox itself, so they show whatever the coordinator is doing
 * and however far its own delivery of them has got.
 */
export function useCoordinatorUserMessages(snapshot: CoordinatorSnapshot): {
  shown: AgentMailMessageSummary[];
  hiddenCount: number;
} {
  const { id: workspaceId, conversations } = snapshot.workspace;
  const addresses = useMemo(
    () =>
      conversations
        .filter((conversation) => !conversation.closedAt)
        .map((conversation) => ({
          environmentId: coordinatorRuntimeId(workspaceId, conversation.id),
          tabId: conversation.tabId,
        })),
    [conversations, workspaceId],
  );
  const summary = useAgentMailStore((state) => state.summary);
  const mailboxes = useAgentMailStore((state) => state.mailboxes);
  const requestMailbox = useAgentMailStore((state) => state.requestMailbox);

  // The summary says which mailbox holds something for the user. Once loaded, a
  // mailbox is kept current by the store.
  useEffect(() => {
    for (const { environmentId, tabId } of addresses) {
      if (summary.get(agentMailboxId(environmentId, tabId))?.attentionCount)
        requestMailbox(environmentId, tabId);
    }
  }, [addresses, requestMailbox, summary]);

  return useMemo(() => {
    const waiting = addresses
      .flatMap(
        ({ environmentId, tabId }) =>
          mailboxes.get(agentMailboxId(environmentId, tabId))?.messages ?? [],
      )
      .filter(agentMailWaitsOnUser)
      .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
    return {
      shown: waiting.slice(0, MAX_SHOWN),
      hiddenCount: Math.max(0, waiting.length - MAX_SHOWN),
    };
  }, [addresses, mailboxes]);
}

type LinkNode = { type: string; value?: string; children?: readonly LinkNode[] };

/** A link's words as they read, whatever they are wrapped in (code, emphasis). */
function linkWords(node: LinkNode): string {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(linkWords).join("");
}

/**
 * Mail's link policy, and the address beside any link whose words are not it:
 * the user is asked to act on this link, on an agent's word alone.
 */
const messageComponents: Components = {
  ...mailMarkdownComponents,
  a: (props) => {
    const { href, node } = props;
    const Link = mailMarkdownComponents.a as (link: typeof props) => React.ReactNode;
    const words = node ? linkWords(node) : "";
    return (
      <>
        <Link {...props} />
        {href && isWebAddress(href) && words !== href ? (
          <span className="break-words text-muted-foreground"> ({href})</span>
        ) : null}
      </>
    );
  },
};

type Body = { state: "loading" } | { state: "failed" } | { state: "ready"; text: string };

/** One message, with what the worker wrote. Untrusted, like any worker's mail. */
export function CoordinatorUserMessage({
  message,
  sender,
  onOpen,
}: {
  message: AgentMailMessageSummary;
  sender: string;
  /** Opens the worker's tab; absent when this window cannot reach it. */
  onOpen?: () => void;
}) {
  const { api } = useAgentMailScope();
  const refreshMailbox = useAgentMailStore((state) => state.refreshMailbox);
  const { id, toEnvironmentId, toTabId } = message;
  const [body, setBody] = useState<Body>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [dismissing, setDismissing] = useState(false);

  useEffect(() => {
    let current = true;
    api.getAgentMailMessage(toEnvironmentId, toTabId, id).then(
      (full) => {
        if (current) setBody({ state: "ready", text: agentMailOwnText(full) });
      },
      () => {
        if (current) setBody({ state: "failed" });
      },
    );
    return () => {
      current = false;
    };
  }, [api, attempt, id, toEnvironmentId, toTabId]);

  const dismiss = useCallback(async () => {
    setDismissing(true);
    try {
      await api.markAgentMailSeen(toEnvironmentId, toTabId, id);
      // The mailbox's own change event brings it too, so this only hurries it.
      await refreshMailbox(toEnvironmentId, toTabId).catch(() => undefined);
    } catch (error) {
      toast.error("Could not dismiss the message", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setDismissing(false);
    }
  }, [api, id, refreshMailbox, toEnvironmentId, toTabId]);

  const time = formatAgentMailTime(message.createdAt);
  return (
    <article aria-label={`Message from ${sender}`} data-user-message={id} className="space-y-1.5">
      <p className="flex min-w-0 text-muted-foreground" title={sender}>
        <span className="truncate">{sender}</span>
        {time ? <span className="shrink-0 whitespace-pre"> · {time}</span> : null}
      </p>
      {message.subject ? <p className="font-medium">{message.subject}</p> : null}
      {body.state === "loading" ? (
        <div role="status" aria-label="Loading the message" className="space-y-1.5 py-0.5">
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      ) : body.state === "failed" ? (
        <div role="alert" className="flex items-center gap-2">
          <span>Could not load the message.</span>
          <Button
            size="sm"
            variant="outline"
            className="h-6 px-2 text-[11px]"
            onClick={() => {
              setBody({ state: "loading" });
              setAttempt((count) => count + 1);
            }}
          >
            Retry
          </Button>
        </div>
      ) : (
        <div
          tabIndex={0}
          role="group"
          aria-label="Message text"
          className="max-h-48 overflow-y-auto rounded-md outline-none focus-hairline"
        >
          <MessageMarkdown content={body.text} components={messageComponents} className="text-xs" />
        </div>
      )}
      <div className="flex gap-1.5">
        {onOpen ? (
          <Button
            size="sm"
            variant="outline"
            className="h-6 px-2 text-[11px]"
            aria-label={`Open worker: ${sender}`}
            title="Open the worker's tab"
            onClick={onOpen}
          >
            {/* Not just "Open": the message has a link of its own. */}
            Open worker
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-[11px]"
          aria-label={`Dismiss the message from ${sender}`}
          disabled={dismissing}
          onClick={() => void dismiss()}
        >
          Dismiss
        </Button>
      </div>
    </article>
  );
}
