/**
 * Transcript rows for things that happened *to* the conversation rather than
 * in it: a compaction boundary, a provider retry, a status line, an image.
 *
 * Presentation only, and deliberately provider-neutral — every one of these is
 * populated by an adapter from a different vendor event, and none of them may
 * learn which. A provider with no source for a kind simply never emits it.
 */
import { useContext, useMemo } from "react";
import {
  AlertTriangle,
  CircleStop,
  EyeOff,
  Info,
  RefreshCw,
  Scissors,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import {
  interruptionNoticeText,
  moderationReplacementText,
  moderationTitle,
  type NativeAgentInterruption,
  type NativeAgentModeration,
} from "@orkestrator/protocol/native-agent";
import { cn } from "@/lib/utils";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useMessagePartExpansion } from "@/lib/chat/message-part-expansion";
import { InlineMessageMarkdown, MessageMarkdown } from "@/components/chat/MessageMarkdown";
import { FilePart } from "./NativeMessage.file-parts";
import type { NativeMessagePart } from "@/lib/chat/native-message-types";
import { RichMessageContext } from "@/lib/chat/rich-identity";
import { ProviderFailureAlert } from "./ProviderFailureAlert";
import { AgentPlatformContext } from "./NativeMessage.shared";

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}k`;
  return String(count);
}

/**
 * The point after which the model no longer remembers what is above it.
 *
 * Shown even when the provider supplied no summary text: the boundary itself
 * is the information, and it is the single most confusing thing about a long
 * session when it is invisible.
 */
export function CompactionPart({
  part,
  expansionKey,
}: {
  part: Extract<NativeMessagePart, { type: "compaction" }>;
  expansionKey: string;
}) {
  const [isOpen, setIsOpen] = useMessagePartExpansion(expansionKey);
  const failed = part.toolState === "failure";
  const pending = part.toolState === "pending";
  const Icon = failed ? AlertTriangle : pending ? RefreshCw : Scissors;
  const label = failed ? "Compaction failed" : pending ? "Compacting context" : "Context compacted";
  const summary = part.content.trim();
  const before = part.compactedTokensBefore ?? part.tokenCount;
  const detail =
    part.tokenCountText ?? (before !== undefined ? `${formatTokens(before)} tokens before` : "");

  const header = (
    <div className="flex min-w-0 items-center gap-2">
      <Icon
        className={cn("h-3 w-3 shrink-0", failed ? "text-failure" : "text-muted-foreground")}
        aria-hidden="true"
      />
      <span className={cn("shrink-0 text-xs", failed ? "text-failure" : "text-muted-foreground")}>
        {label}
      </span>
      {detail ? <span className="truncate text-[11px] text-muted-foreground">{detail}</span> : null}
    </div>
  );

  if (!summary) {
    return (
      <div className="my-2 flex items-center gap-3">
        <div className="h-px flex-1 bg-border/60" />
        {header}
        <div className="h-px flex-1 bg-border/60" />
      </div>
    );
  }

  return (
    <Collapsible open={isOpen} onOpenChange={setIsOpen} className="my-2">
      <div className="flex items-center gap-3">
        <div className="h-px flex-1 bg-border/60" />
        <CollapsibleTrigger className="flex min-w-0 items-center gap-2 rounded px-1 py-0.5 hover:bg-elevated-hover">
          {header}
          <span className="shrink-0 text-[11px] text-muted-foreground">
            {failed
              ? isOpen
                ? "Hide details"
                : "Show details"
              : isOpen
                ? "Hide summary"
                : "Show summary"}
          </span>
        </CollapsibleTrigger>
        <div className="h-px flex-1 bg-border/60" />
      </div>
      <CollapsibleContent>
        <div className="mt-1.5 rounded-lg border border-border/60 bg-elevated/40 px-3 py-2 text-xs leading-relaxed">
          <MessageMarkdown content={summary} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * A provider retrying a request.
 *
 * The lifecycle is `toolState`: `pending` while retrying, settled afterwards.
 * A row that stays pending forever is an adapter bug — this kind exists
 * precisely to replace the stale cards that never settled.
 */
export function RetryPart({ part }: { part: Extract<NativeMessagePart, { type: "retry" }> }) {
  const settled = part.toolState === "success" || part.toolState === "failure";
  const failed = part.toolState === "failure";
  const attempt = part.retryAttempt;
  const label = failed
    ? "Retry failed"
    : settled
      ? "Retried"
      : attempt !== undefined
        ? `Retrying (attempt ${attempt})`
        : "Retrying";

  return (
    <div
      className={cn(
        "my-1 flex min-w-0 items-center gap-2 text-[11px]",
        failed ? "text-failure" : "text-muted-foreground",
      )}
    >
      <RefreshCw
        className={cn("h-3 w-3 shrink-0", !settled && "animate-spin")}
        aria-hidden="true"
      />
      <span className="shrink-0">{label}</span>
      {part.content ? <span className="truncate text-muted-foreground">{part.content}</span> : null}
    </div>
  );
}

const STATUS_ICONS = {
  info: Info,
  warning: AlertTriangle,
  error: XCircle,
} as const;

const STATUS_CLASSES = {
  info: "text-muted-foreground",
  warning: "text-amber-400/90",
  error: "text-failure",
} as const;

/**
 * A short provider status line, in the flow rather than in a panel.
 *
 * Deliberately one line and not expandable: anything that needs more room than
 * this is either a message or an error that ended the turn, and both have
 * their own presentation. An error line is the latter, so it renders as the
 * shared failure alert (`ProviderFailureAlert`).
 */
export function StatusPart({ part }: { part: Extract<NativeMessagePart, { type: "status" }> }) {
  if (part.interruption) return <InterruptionLine interruption={part.interruption} />;
  // A reply's own error line is how Codex, Pi and a Claude startup failure
  // say the turn failed: it gets the same presentation as any failed turn.
  if (part.severity === "error") return <TurnFailureStatusPart part={part} />;
  return <StatusLine part={part} />;
}

/**
 * The status line as written, for anything that is not a turn failure, and
 * for an error line nested inside another part (a sub-agent's own failure is
 * its tool's outcome, not the turn's).
 */
export function StatusLine({ part }: { part: Extract<NativeMessagePart, { type: "status" }> }) {
  if (part.interruption) return <InterruptionLine interruption={part.interruption} />;
  const severity = part.severity ?? "info";
  const Icon = STATUS_ICONS[severity];
  const content = useMemo(() => part.content.trim(), [part.content]);
  if (!content) return null;

  return (
    <div
      className={cn("my-1 flex min-w-0 items-start gap-2 text-[11px]", STATUS_CLASSES[severity])}
    >
      <Icon className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
      <div className="min-w-0 leading-relaxed">
        <InlineMessageMarkdown content={content} />
      </div>
    </div>
  );
}

/**
 * An interrupted turn, in the shared wording for whoever stopped it
 * (`interruptionNoticeText`), so a Stop reads the same on every provider. The
 * route the stop took (`via`, e.g. a terminal) follows when the provider named
 * one. The row's own `content` is not shown: it is the same sentence, written
 * for renderers that predate the field.
 */
export function InterruptionLine({ interruption }: { interruption: NativeAgentInterruption }) {
  return (
    <div
      className="my-1 flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground"
      data-interruption-source={interruption.source}
    >
      <CircleStop className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">{interruptionNoticeText(interruption)}</span>
      {interruption.via ? (
        <span className="shrink-0 text-muted-foreground/70">via {interruption.via}</span>
      ) : null}
    </div>
  );
}

/**
 * A reply the provider hid or blocked. Only the notice is shown: the moderated
 * text never reaches the renderer (the backend replaces it), and this row
 * renders nothing from `content` in case an older backend did not. A
 * replacement the provider asked for (a wellbeing helpline prompt) follows in
 * Orkestrator's own words.
 */
export function ModerationNotice({ moderation }: { moderation: NativeAgentModeration }) {
  const blocked = moderation.mode === "block";
  const Icon = blocked ? ShieldAlert : EyeOff;
  const replacement = moderationReplacementText(moderation.replacement);
  return (
    <div
      role="note"
      data-moderation-mode={moderation.mode}
      className={cn(
        "my-1 flex items-start gap-2 rounded-md border px-3 py-2 text-xs",
        blocked
          ? "border-amber-500/25 bg-amber-500/10 text-amber-100/90"
          : "border-border/70 bg-muted/20 text-muted-foreground",
      )}
    >
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-medium text-foreground/90">{moderationTitle(moderation)}</span>
          {moderation.reason ? (
            <span className="rounded border border-current/20 px-1.5 py-px font-mono text-[10px] opacity-80">
              {moderation.reason}
            </span>
          ) : null}
        </div>
        {replacement ? <p className="leading-relaxed text-foreground/80">{replacement}</p> : null}
      </div>
    </div>
  );
}

const IMAGE_SOURCE_LABELS = {
  attachment: "Attached image",
  generated: "Generated image",
  viewed: "Image read",
} as const;

/**
 * An image in the transcript.
 *
 * The rendering, caching and container-aware fetch all already exist on
 * `FilePart`; this adds only the caption and the provenance label, so there is
 * one implementation of "show a picture" rather than two that drift.
 */
export function ImagePart({
  part,
  containerId,
  onUnavailable,
}: {
  part: Extract<NativeMessagePart, { type: "image" }>;
  containerId?: string;
  /**
   * The bytes turned out to be unreadable, so the owner should drop this row.
   *
   * Only a synthesized preview passes this. A transcript that reported the
   * image keeps its caption and provenance label either way.
   */
  onUnavailable?: () => void;
}) {
  const source = part.imageSource ?? "attachment";
  const caption = part.content.trim();
  // A first-class image part is only loadable when it names its bytes. Codex
  // reports a caption-only image (`item.path` absent) with no `fileUrl`, so
  // forcing the image treatment there would render a thumbnail whose eager load
  // cannot succeed and leaves a red "preview unavailable" badge. Without a
  // reference the row is just a caption, not a broken picture.
  const hasBytes = Boolean(part.fileUrl || part.detailRef);
  return (
    <div className="my-1 space-y-1">
      <div className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
        {IMAGE_SOURCE_LABELS[source]}
      </div>
      <FilePart
        path={caption || part.filename || "image"}
        fileUrl={part.fileUrl}
        detailRef={part.detailRef}
        filename={part.filename}
        containerId={containerId}
        pipelineImageRow={part.pipelineImageRow}
        alwaysImage={hasBytes}
        onLoadUnavailable={onUnavailable}
        // Provenance is the reason to show it at all, so it loads without a
        // click — unlike a generic file row, which may be one of many.
        eagerPreview
      />
    </div>
  );
}

function TurnFailureStatusPart({ part }: { part: Extract<NativeMessagePart, { type: "status" }> }) {
  const row = useContext(RichMessageContext);
  const platform = useContext(AgentPlatformContext);
  if (!part.content.trim()) return null;
  return (
    <ProviderFailureAlert
      text={part.content}
      failure={part.failure}
      partId={part.sourcePartId ?? part.content}
      platform={platform}
      placement="inline"
      {...(row ? { failureId: row.messageId, occurredAt: row.createdAt } : {})}
    />
  );
}
