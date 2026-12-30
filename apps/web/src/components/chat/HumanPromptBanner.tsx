import type { ReactNode } from "react";
import { KeyRound } from "lucide-react";

import { HumanPromptActions, humanPromptHeadline } from "@/components/chat/HumanPromptActions";
import { Button } from "@/components/ui/button";
import { FloatingNotice } from "@/components/ui/floating-notice";
import type { HumanPromptEntry } from "@orkestrator/protocol/human-prompts";

/**
 * Commands waiting on the user, as a floating notice of actionable rows: what
 * is asking, the link to open and the code to enter. Rendered in the tab the
 * command runs in and in the coordinator conversation that owns the worker,
 * from the same backend registry, so both clear when the command moves on.
 *
 * `messages` are other things only the user can act on, drawn by their owner
 * as rows of the same notice, above the commands. A new one opens the card,
 * because what it asks for may expire within minutes.
 */
export function HumanPromptBanner<Entry extends HumanPromptEntry & { nodeId?: string }>({
  prompts,
  messages = [],
  label,
  onOpen,
  canOpen,
}: {
  prompts: readonly Entry[];
  messages?: readonly { id: string; summary: string; row: ReactNode }[];
  /** Where each prompt is, when the banner covers several environments. */
  label?: (entry: Entry) => string | undefined;
  /** Opens the tab a prompt belongs to, when the banner is shown somewhere else. */
  onOpen?: (entry: Entry) => void;
  /** Whether `onOpen` has anywhere to go for this entry; every entry when absent. */
  canOpen?: (entry: Entry) => boolean;
}) {
  const count = prompts.length + messages.length;
  if (count === 0) return null;
  const first = messages[0]?.summary ?? humanPromptHeadline(prompts[0]!.prompt);
  return (
    <FloatingNotice
      tone="warning"
      label="Waiting for you"
      summary={
        count === 1
          ? first
          : messages.length === 0
            ? `${count} commands are waiting for you`
            : `${count} things are waiting for you. ${first}`
      }
      icon={KeyRound}
      openFor={messages[0]?.id}
      pill={count === 1 ? "Waiting for you" : `${count} waiting`}
      role="status"
      aria-live="polite"
      data-human-prompts={count}
    >
      <div className="space-y-3">
        {messages.map(({ id, row }) => (
          <div key={`message:${id}`} className="min-w-0">
            {row}
          </div>
        ))}
        {prompts.map((entry) => {
          const where = label?.(entry);
          return (
            <div
              key={`${entry.nodeId ?? ""}:${entry.environmentId}:${entry.id}`}
              className="min-w-0 space-y-1.5"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
                <span className="font-medium">{humanPromptHeadline(entry.prompt)}</span>
                {where ? <span className="truncate text-muted-foreground">· {where}</span> : null}
                {entry.command ? (
                  <code
                    className="min-w-0 truncate text-[11px] text-muted-foreground"
                    title={entry.command}
                  >
                    {entry.command}
                  </code>
                ) : null}
                {onOpen && (canOpen?.(entry) ?? true) ? (
                  <Button
                    size="sm"
                    variant="outline"
                    className="ml-auto h-6 shrink-0 px-2 text-[11px]"
                    aria-label={`Open ${where ?? "the worker's tab"}`}
                    title="Open the worker's tab"
                    onClick={() => onOpen(entry)}
                  >
                    Open
                  </Button>
                ) : null}
              </div>
              {entry.prompt.url || entry.prompt.code ? (
                <HumanPromptActions prompt={entry.prompt} />
              ) : (
                <div
                  className="truncate font-mono text-[11px] text-muted-foreground"
                  title={entry.prompt.text}
                >
                  {entry.prompt.text}
                  {entry.source === "user-command" ? "" : " (answer it in the worker's tab)"}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </FloatingNotice>
  );
}
