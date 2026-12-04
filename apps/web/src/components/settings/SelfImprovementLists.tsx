import type {
  SelfImprovementMachineResult,
  SelfImprovementRunSummary,
  SelfImprovementTheme,
  SelfImprovementTrackedItem,
} from "@orkestrator/protocol/self-improvement";
import { ArrowUpRight } from "lucide-react";
import { useId } from "react";
import { cn } from "@/lib/utils";
import { SETTINGS_CARD_CLASS, SettingsSectionHeader } from "./SettingsPageLayout";

/** Verdicts and statuses in words a person reads at a glance. */
const VERDICT_TEXT: Record<string, string> = {
  tracking: "Open",
  ignored: "Ignored",
  "awaiting-deploy": "Waiting for a release",
  "awaiting-evidence": "Watching the new version",
  improved: "Fixed",
  "partly-improved": "Partly better",
  unchanged: "Fix did not work",
  holding: "Still fixed",
  regressed: "Came back",
};

const STATUS_TEXT: Record<SelfImprovementTrackedItem["status"], string> = {
  tracking: "Open",
  fixed: "Done, checking",
  verified: "Confirmed fixed",
  ignored: "Ignored",
};

const FIX_WHERE_TEXT: Record<SelfImprovementTheme["fixWhere"], string> = {
  orkestrator: "Fix in Orkestrator",
  instructions: "Fix in instructions",
  provider: "Model behavior",
  unclear: "Unclear",
};

export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function KindBadge({ kind }: { kind: SelfImprovementTrackedItem["kind"] }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[11px] font-medium",
        kind === "insight" ? "bg-violet-500/15 text-violet-300" : "bg-sky-500/15 text-sky-300",
      )}
    >
      {kind === "insight" ? "insight" : "improvement"}
    </span>
  );
}

/**
 * Opens a ticket on its own project's board. `signature` names the tracked
 * problem the ticket belongs to, which is how its owning project is found.
 */
export interface OpenTicket {
  /** Whether the ticket's board is known and can be opened. */
  canOpen: (signature: string | undefined) => boolean;
  open: (ticket: string, signature: string | undefined) => void;
}

function TicketList({
  title,
  items,
  tone = "default",
  onOpenTicket,
}: {
  title: string;
  items: Array<{ ticket: string; label: string; signature?: string }>;
  tone?: "default" | "good" | "warn";
  onOpenTicket?: OpenTicket;
}) {
  if (items.length === 0) return null;
  return (
    <div>
      <p
        className={cn(
          "text-xs font-medium",
          tone === "good" ? "text-success" : tone === "warn" ? "text-amber-400" : "text-foreground",
        )}
      >
        {title}
      </p>
      <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
        {items.map((item) => (
          <li key={`${item.ticket}-${item.label}`} className="flex gap-2">
            {onOpenTicket?.canOpen(item.signature) ? (
              <button
                type="button"
                className="shrink-0 cursor-pointer font-mono text-zinc-400 underline-offset-2 hover:text-foreground hover:underline focus-hairline"
                onClick={() => onOpenTicket.open(item.ticket, item.signature)}
                aria-label={`Open ticket ${item.ticket}: ${item.label}`}
              >
                #{item.ticket}
              </button>
            ) : (
              <span className="shrink-0 font-mono text-zinc-400">#{item.ticket}</span>
            )}
            <span className="min-w-0 break-words">{item.label}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What the last run did, in the order a person acts on it. */
export function LastRunDetails({
  run,
  titles = {},
  onOpenTicket,
}: {
  run: SelfImprovementRunSummary;
  /** Titles of tracked problems by signature, shown in place of the signature. */
  titles?: Record<string, string>;
  /** Makes each listed ticket number open that ticket. */
  onOpenTicket?: OpenTicket;
}) {
  const label = (signature: string) => titles[signature] ?? signature;
  const bySignature = (items: Array<{ ticket: string; signature: string }>) =>
    items.map((item) => ({
      ticket: item.ticket,
      label: label(item.signature),
      signature: item.signature,
    }));
  const conversations = run.conversations;
  const nothing =
    run.created.length +
      run.linked.length +
      run.verified.length +
      run.fixFailed.length +
      run.partly.length +
      run.markedFixed.length +
      run.reopenedFromBoard.length +
      run.ignoredDeleted.length +
      run.wouldCreate.length ===
    0;
  return (
    <div className="space-y-3">
      {run.outcome === "failed" ? (
        <p className="text-xs text-failure">{run.error ?? "The run stopped before it finished."}</p>
      ) : null}
      <TicketList
        onOpenTicket={onOpenTicket}
        title="New tickets"
        items={run.created.map((item) => ({
          ticket: item.ticket,
          label: item.title,
          signature: item.signature,
        }))}
      />
      {run.wouldCreate.length > 0 ? (
        <div>
          <p className="text-xs font-medium text-foreground">Would file (preview)</p>
          <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            {run.wouldCreate.map((item) => (
              <li key={item.signature}>{item.title}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <TicketList
        onOpenTicket={onOpenTicket}
        title="Fixed and confirmed"
        tone="good"
        items={bySignature(run.verified)}
      />
      <TicketList
        onOpenTicket={onOpenTicket}
        title="Fix did not work, moved back to the backlog"
        tone="warn"
        items={run.fixFailed.map((item) => ({
          ticket: item.ticket,
          label: label(item.signature),
          signature: item.signature,
        }))}
      />
      <TicketList
        onOpenTicket={onOpenTicket}
        title="Partly better: your call"
        tone="warn"
        items={bySignature(run.partly)}
      />
      <TicketList
        onOpenTicket={onOpenTicket}
        title="Done on the board, now checking newer versions"
        items={bySignature(run.markedFixed)}
      />
      <TicketList
        onOpenTicket={onOpenTicket}
        title="Reopened on the board"
        items={bySignature(run.reopenedFromBoard)}
      />
      <TicketList
        title="Ticket deleted, ignored from now on"
        items={bySignature(run.ignoredDeleted)}
      />
      <TicketList
        onOpenTicket={onOpenTicket}
        title="Linked to existing tickets"
        items={bySignature(run.linked)}
      />
      {run.outcome === "succeeded" && nothing ? (
        <p className="text-xs text-muted-foreground">Nothing new to file and no fix to judge.</p>
      ) : null}
      {run.machines && run.machines.length > 0 ? (
        <MachineList machines={run.machines} preview={run.trigger === "dry-run"} />
      ) : null}
      <div className="space-y-0.5 text-xs text-muted-foreground">
        {conversations.enabled ? (
          <p>
            Conversations: {run.trigger === "dry-run" ? "found" : "read"} {conversations.read} part
            {conversations.read === 1 ? "" : "s"}
            {run.trigger === "dry-run" ? " to review" : ""}, {conversations.notesAdded} new note
            {conversations.notesAdded === 1 ? "" : "s"}, {conversations.themes} theme
            {conversations.themes === 1 ? "" : "s"} in the last 30 days
            {conversations.waiting > 0
              ? `, ${conversations.waiting} more waiting for the next run`
              : ""}
            {conversations.costUsd > 0
              ? `, about $${conversations.costUsd.toFixed(2)} at list prices`
              : ""}
            .
          </p>
        ) : null}
        {run.heldForTomorrow + conversations.heldForTomorrow > 0 ? (
          <p>
            {run.heldForTomorrow + conversations.heldForTomorrow} more problem(s) worth a ticket are
            waiting for tomorrow&apos;s limit.
          </p>
        ) : null}
        {run.belowBar > 0 ? <p>{run.belowBar} smaller signal(s) left without a ticket.</p> : null}
      </div>
      {conversations.errors.length > 0 ? (
        <ul className="space-y-0.5 text-xs text-amber-400">
          {conversations.errors.map((error) => (
            <li key={error}>Conversation review: {error}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** What a run read from one connected leaf node, in words. */
function machineResultText(machine: SelfImprovementMachineResult, preview: boolean): string {
  if (machine.diagnostics === "needs-update") return "needs an update to take part";
  const parts = [machine.diagnostics === "read" ? "diagnostics" : "diagnostics could not be read"];
  if (machine.conversations === "read") {
    parts.push(
      `${machine.conversationParts} conversation part${machine.conversationParts === 1 ? "" : "s"}${preview ? " to review" : " reviewed"}`,
    );
  } else if (machine.conversations === "failed") {
    parts.push("conversations could not be read");
  } else if (machine.conversations === "needs-update") {
    parts.push("conversations need an update");
  }
  return parts.join(", ");
}

function machineFailed(machine: SelfImprovementMachineResult): boolean {
  return (
    machine.diagnostics !== "read" || ["failed", "needs-update"].includes(machine.conversations)
  );
}

/** The connected leaf nodes a command node's run contacted. */
function MachineList({
  machines,
  preview,
}: {
  machines: readonly SelfImprovementMachineResult[];
  preview: boolean;
}) {
  return (
    <div>
      <p className="text-xs font-medium text-foreground">
        Attempted reads from {machines.length} connected machine{machines.length === 1 ? "" : "s"}
      </p>
      <ul className="mt-1 space-y-0.5 text-xs">
        {machines.map((machine) => (
          <li
            key={machine.nodeId}
            className={machineFailed(machine) ? "text-amber-400" : "text-muted-foreground"}
          >
            <span className="text-foreground">{machine.name}</span>
            {machine.appVersion ? ` (app ${machine.appVersion})` : ""}:{" "}
            {machineResultText(machine, preview)}
          </li>
        ))}
      </ul>
    </div>
  );
}

const TRACKED_ROW_CLASS = "flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5";

function TrackedTicketRow({
  item,
  onOpen,
}: {
  item: SelfImprovementTrackedItem;
  onOpen: (() => void) | null;
}) {
  const createdId = useId();
  const created = formatWhen(item.createdAt);
  const content = (
    <>
      <KindBadge kind={item.kind} />
      <span className="min-w-0 flex-[1_1_14rem] break-words text-sm text-foreground">
        {item.title}
      </span>
      {created ? (
        <time
          id={createdId}
          dateTime={item.createdAt}
          className="text-xs tabular-nums text-zinc-400"
          title={`Created ${created}`}
        >
          <span className="sr-only">Created </span>
          {created}
        </time>
      ) : null}
      <span className="text-xs text-muted-foreground">{STATUS_TEXT[item.status]}</span>
      {item.verdict && item.verdict !== item.status ? (
        <span className="text-xs text-muted-foreground">
          · {VERDICT_TEXT[item.verdict] ?? item.verdict}
        </span>
      ) : null}
      {onOpen ? (
        <ArrowUpRight
          aria-hidden="true"
          className="size-3.5 shrink-0 text-zinc-500 transition-colors group-hover:text-foreground group-focus-visible:text-foreground"
        />
      ) : null}
    </>
  );
  if (!onOpen) return <li className={TRACKED_ROW_CLASS}>{content}</li>;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Open ticket: ${item.title}`}
        aria-describedby={created ? createdId : undefined}
        className={cn(
          TRACKED_ROW_CLASS,
          "group w-full cursor-pointer text-left transition-colors hover:bg-zinc-800/40 focus-visible:bg-zinc-800/40 focus-hairline",
        )}
      >
        {content}
      </button>
    </li>
  );
}

export function TrackedTickets({
  items,
  onOpenTicket,
}: {
  items: SelfImprovementTrackedItem[];
  /** Opens a ticket on its board. Without it the rows are plain text. */
  onOpenTicket?: OpenTicket;
}) {
  return (
    <section className="space-y-3" aria-labelledby="self-improvement-tracked">
      <SettingsSectionHeader title="Tracked tickets" headingId="self-improvement-tracked">
        Every problem with a ticket, when it was filed, and where its fix stands. Select one to open
        it on the board. Move a ticket to Done when its fix merges; delete it to ignore that problem
        from now on.
      </SettingsSectionHeader>
      <div className={SETTINGS_CARD_CLASS}>
        {items.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">
            No tickets yet. Run it to file the first ones.
          </p>
        ) : (
          <ul className="divide-y divide-zinc-800">
            {items.map((item) => {
              const ticket = item.ticket;
              return (
                <TrackedTicketRow
                  key={item.signature}
                  item={item}
                  onOpen={
                    ticket && onOpenTicket?.canOpen(item.signature)
                      ? () => onOpenTicket.open(ticket, item.signature)
                      : null
                  }
                />
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}

export function Themes({ themes, enabled }: { themes: SelfImprovementTheme[]; enabled: boolean }) {
  return (
    <section className="space-y-3" aria-labelledby="self-improvement-themes">
      <SettingsSectionHeader
        title="Themes from your conversations"
        headingId="self-improvement-themes"
      >
        Friction a model found across your conversations: instructions you keep repeating,
        confusion, workarounds, mistakes you had to catch. Themes seen in two conversations, or one
        that blocked you, become insight tickets.
      </SettingsSectionHeader>
      <div className={SETTINGS_CARD_CLASS}>
        {themes.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">
            {enabled
              ? "No themes yet. They appear after a run reads your conversations."
              : "The conversation review is off."}
          </p>
        ) : (
          <ul className="divide-y divide-zinc-800">
            {themes.map((theme) => (
              <li key={theme.slug} className="space-y-1 px-4 py-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="min-w-0 flex-[1_1_14rem] text-sm text-foreground">
                    {theme.title}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {FIX_WHERE_TEXT[theme.fixWhere]}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {theme.conversations} conversation{theme.conversations === 1 ? "" : "s"}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">{theme.summary}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
