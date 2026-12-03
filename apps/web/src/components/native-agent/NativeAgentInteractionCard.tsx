import { useMemo, useState, type KeyboardEvent } from "react";
import { ExternalLink, Server, UserRound } from "lucide-react";
import {
  AGENT_INTERACTION_HUMAN_REQUIRED_TEXT,
  agentInteractionSourceScopeLabel,
  agentInteractionToolHintTag,
  type AgentInteractionApplyOutcome,
  type AgentInteractionRequest,
  type AgentInteractionResolution,
  type AgentInteractionSource,
} from "@orkestrator/protocol/agent-interactions";
import { BlockingPromptCard } from "@/components/chat/BlockingPromptCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MessageMarkdown } from "@/components/chat/MessageMarkdown";
import { usePromptDeadline } from "@/hooks/usePromptDeadline";
import { usePromptHold, type PromptHoldHandler } from "@/hooks/usePromptHold";
import { openInBrowser } from "@/lib/backend";
import { isSubmitShortcut } from "@/lib/keyboard-shortcuts";
import { nativeAgentInteractionDraftKey, usePromptDraftField } from "@/stores/promptDraftStore";
import { useInteractionResolver } from "@/components/native-agent/use-interaction-resolver";
import { RememberRulePanel } from "@/components/native-agent/RememberRulePanel";
import { InteractionFileChanges } from "@/components/native-agent/InteractionFileChanges";
import type { PermissionRuleChoiceInput } from "@/lib/backend/permission-rules";
import { cn } from "@/lib/utils";

type Answer = { optionIds: string[]; freeText: string };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function safeExternalUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Which MCP server asked. The name is the server's configured key, untrusted
 * text, so it is only ever rendered as text; the scope says where its
 * definition came from, which is what helps judge a request.
 */
function InteractionSourceLine({ source }: { source: AgentInteractionSource }) {
  const scope = agentInteractionSourceScopeLabel(source.scope);
  return (
    <p
      className="flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground"
      data-testid="interaction-source"
    >
      <Server className="mt-px size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0">
        Requested by MCP server{" "}
        <span className="break-all font-mono font-medium text-foreground" title={source.name}>
          {source.name}
        </span>
        {scope ? <span> · from {scope}</span> : null}
      </span>
    </p>
  );
}

const TOOL_HINT_TAGS = {
  "read-only": {
    label: "Read-only",
    className: "border-border/60 bg-muted/40 text-muted-foreground",
  },
  destructive: { label: "Destructive", className: "border-failure/30 bg-failure/10 text-failure" },
} as const;

/**
 * What the MCP server says its tool does. The server declares it itself, so
 * the tag says so on hover and is never styled as a safety guarantee: a
 * read-only claim stays neutral rather than green.
 */
function ToolHintTag({ tag }: { tag: keyof typeof TOOL_HINT_TAGS }) {
  const { label, className } = TOOL_HINT_TAGS[tag];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border px-1.5 py-px text-[11px] leading-4 font-medium",
        className,
      )}
      title={`The MCP server describes this tool as ${tag}. Servers declare this themselves; it is not verified.`}
      data-testid="interaction-tool-hint"
    >
      {label}
    </span>
  );
}

/** Why the card offers no way to remember the answer. */
function HumanRequiredLine() {
  return (
    <p
      className="flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground"
      data-testid="interaction-human-required"
    >
      <UserRound className="mt-px size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0">{AGENT_INTERACTION_HUMAN_REQUIRED_TEXT}</span>
    </p>
  );
}

export function coerceNativeFormFieldValue(raw: string, type: unknown): string | number {
  if (type !== "number" && type !== "integer") return raw;
  if (raw === "") return "";
  const value = Number(raw);
  return Number.isFinite(value) ? value : "";
}

export function NativeAgentInteractionCard({
  interaction,
  onResolve,
  onHold,
  onApproveAndRemember,
  planContent,
}: {
  interaction: AgentInteractionRequest;
  planContent?: string;
  onResolve: (resolution: AgentInteractionResolution) => Promise<AgentInteractionApplyOutcome>;
  /** Pauses or resumes the countdown where the provider enforces it. */
  onHold?: PromptHoldHandler;
  /**
   * Approves once and saves an Orkestrator permission rule (todo 0723 (retired)). The
   * option shows only when the backend offered it on this request.
   */
  onApproveAndRemember?: (
    choice: PermissionRuleChoiceInput,
  ) => Promise<AgentInteractionApplyOutcome>;
}) {
  const draftKey = nativeAgentInteractionDraftKey(interaction.sessionId, interaction.id);
  const [answers, setAnswers] = usePromptDraftField<Record<string, Answer>>(
    draftKey,
    "answers",
    () => ({}),
  );
  const [form, setForm] = usePromptDraftField<Record<string, unknown>>(
    draftKey,
    "form",
    () => ({}),
  );
  const [feedback, setFeedback] = usePromptDraftField<string>(draftKey, "feedback", () => "");
  const [secretAnswers, setSecretAnswers] = useState<Record<string, Answer>>({});
  const [secretForm, setSecretForm] = useState<Record<string, unknown>>({});
  const { expired } = usePromptDeadline(interaction.expiresAt);
  const hold = usePromptHold(interaction.hold, onHold);
  const questions = interaction.presentation.questions;
  const externalUrl = safeExternalUrl(interaction.presentation.url);
  const mcpQuestion = interaction.kind === "mcp-form" ? questions[0] : undefined;
  const mcpSchemaText = mcpQuestion?.description;
  const schema = useMemo(() => {
    if (!mcpSchemaText) return {};
    try {
      return record(JSON.parse(mcpSchemaText));
    } catch {
      return {};
    }
  }, [mcpSchemaText]);
  const properties = record(schema.properties);
  const requiredFields = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((value): value is string => typeof value === "string")
      : [],
  );
  const resolvedForm = useMemo(() => ({ ...form, ...secretForm }), [form, secretForm]);
  const isSensitiveField = (key: string, definition: Record<string, unknown>) =>
    definition.writeOnly === true ||
    (typeof definition.format === "string" && /password|secret|token/i.test(definition.format)) ||
    /password|secret|token/i.test(key);
  const answerFor = (questionId: string, secret: boolean): Answer =>
    (secret ? secretAnswers : answers)[questionId] ?? { optionIds: [], freeText: "" };
  const canSubmit =
    interaction.kind === "mcp-form"
      ? [...requiredFields].every((key) => {
          const value = resolvedForm[key];
          return value !== undefined && value !== "";
        })
      : questions.every((question) => {
          if (!question.required) return true;
          const answer = answerFor(question.id, question.secret);
          return Boolean(answer.optionIds.length || answer.freeText.trim());
        });

  const { submitting, error, setError, resolve } = useInteractionResolver({
    interaction,
    draftKey,
    onResolve,
    blocked: expired,
    buildAnswers: () =>
      interaction.kind === "mcp-form" && mcpQuestion
        ? [{ questionId: mcpQuestion.id, freeText: JSON.stringify(resolvedForm) }]
        : questions.flatMap((question) => {
            const answer = answerFor(question.id, question.secret);
            const freeText = answer.freeText.trim();
            if (!answer.optionIds.length && !freeText) return [];
            return [
              {
                questionId: question.id,
                ...(answer.optionIds.length ? { optionIds: answer.optionIds } : {}),
                ...(freeText ? { freeText } : {}),
              },
            ];
          }),
  });

  // A request a person must answer offers nothing that remembers the answer,
  // whatever the presentation carries; the backend withholds both as well.
  const humanRequired = interaction.humanRequired === true;
  const ruleOffer = humanRequired ? undefined : interaction.presentation.ruleOffer;
  const approveForSessionLabel = humanRequired
    ? undefined
    : interaction.presentation.approveForSessionLabel;
  const toolHintTag = agentInteractionToolHintTag(interaction.toolHints);
  const [remembering, setRemembering] = useState(false);
  const [rememberBusy, setRememberBusy] = useState(false);
  const approveAndRemember = async (choice: PermissionRuleChoiceInput) => {
    if (!onApproveAndRemember || rememberBusy || submitting || expired) return;
    setRememberBusy(true);
    setError(null);
    try {
      const outcome = await onApproveAndRemember(choice);
      if (outcome.result === "applied") {
        setRemembering(false);
      } else if (outcome.result === "stale" || outcome.result === "already-resolved") {
        setRemembering(false);
        setError("This request was already answered, so no rule was saved.");
      } else {
        setError(
          outcome.result === "rejected"
            ? "The agent rejected that response. No rule was saved."
            : "The agent is temporarily unavailable. No rule was saved; it is safe to retry.",
        );
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRememberBusy(false);
    }
  };

  const setQuestionAnswer = (
    questionId: string,
    secret: boolean,
    update: (answer: Answer) => Answer,
  ) => {
    const setter = secret ? setSecretAnswers : setAnswers;
    setter((current) => ({
      ...current,
      [questionId]: update(current[questionId] ?? { optionIds: [], freeText: "" }),
    }));
  };

  const canAnswer =
    !submitting &&
    !rememberBusy &&
    !expired &&
    canSubmit &&
    !interaction.presentation.confirmDisabled;
  /**
   * ⌘↵ / Ctrl+Enter in a typed field. Only the fields hold it, never the
   * card: on an approval a focused button must not turn the chord into an
   * approval the user did not click.
   */
  const onSubmitShortcut = (action: () => void) => (event: KeyboardEvent<HTMLElement>) => {
    if (!isSubmitShortcut(event)) return;
    event.preventDefault();
    event.stopPropagation();
    action();
  };
  const answerOnShortcut = onSubmitShortcut(() => {
    if (canAnswer) void resolve("answer");
  });
  // The feedback box asks what to change, so sending it requests changes.
  const requestChangesOnShortcut = onSubmitShortcut(() => {
    if (!submitting && !expired && feedback.trim()) void resolve("decline", feedback);
  });

  const actions = (
    <>
      {interaction.kind === "plan-approval" ? (
        <>
          <Button
            size="sm"
            variant="ghost"
            disabled={submitting || expired}
            onClick={() => {
              void resolve("deny");
            }}
          >
            Dismiss
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={submitting || expired}
            onClick={() => {
              void resolve("decline", feedback);
            }}
          >
            Request changes
          </Button>
        </>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={submitting || expired}
          onClick={() => {
            void resolve("deny");
          }}
        >
          {interaction.presentation.declineLabel ?? "Deny"}
        </Button>
      )}
      {interaction.kind === "command-approval" ||
      interaction.kind === "file-approval" ||
      interaction.kind === "permission" ||
      interaction.kind === "mcp-form" ||
      interaction.kind === "mcp-url" ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={submitting || expired}
          onClick={() => {
            void resolve("cancel");
          }}
        >
          Cancel turn
        </Button>
      ) : null}
      {approveForSessionLabel ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={submitting || expired || interaction.presentation.confirmDisabled}
          onClick={() => {
            void resolve("approve-for-session");
          }}
        >
          {approveForSessionLabel}
        </Button>
      ) : null}
      {ruleOffer && onApproveAndRemember ? (
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={remembering}
          disabled={
            submitting || rememberBusy || expired || interaction.presentation.confirmDisabled
          }
          onClick={() => setRemembering((open) => !open)}
        >
          Approve and remember…
        </Button>
      ) : null}
      <Button
        size="sm"
        disabled={!canAnswer}
        onClick={() => {
          void resolve("answer");
        }}
      >
        {interaction.presentation.confirmLabel ?? "Continue"}
      </Button>
    </>
  );

  return (
    /*
     * The same shell every blocking prompt has used since the three provider
     * cards were unified: one amber treatment, one arrival announcement for
     * screen readers, and one place that renders expiry and retry.
     */
    <BlockingPromptCard
      state={
        submitting || rememberBusy
          ? "submitting"
          : expired
            ? "expired"
            : error
              ? "retryable-error"
              : "pending"
      }
      error={error ?? hold.error}
      title={interaction.presentation.title}
      description={
        interaction.kind === "plan-approval" && interaction.presentation.planAvailable
          ? undefined
          : interaction.presentation.body
      }
      expiresAt={interaction.expiresAt}
      deadline={{
        hold: interaction.hold,
        held: hold.held,
        pending: hold.pending,
        onToggle: hold.toggle,
        provider: interaction.provider,
      }}
      arrivalAnnouncement={`${interaction.presentation.title} needs a response.`}
      role="group"
      actions={actions}
    >
      <div className="px-4 py-3 text-sm">
        {interaction.source || toolHintTag ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {interaction.source ? <InteractionSourceLine source={interaction.source} /> : null}
            {toolHintTag ? <ToolHintTag tag={toolHintTag} /> : null}
          </div>
        ) : null}
        {humanRequired ? (
          <div className={interaction.source || toolHintTag ? "mt-1.5" : undefined}>
            <HumanRequiredLine />
          </div>
        ) : null}
        {remembering && ruleOffer ? (
          <RememberRulePanel
            offer={ruleOffer}
            provider={interaction.provider}
            disabled={rememberBusy || submitting || expired}
            onConfirm={(choice) => void approveAndRemember(choice)}
            onCancel={() => setRemembering(false)}
          />
        ) : null}
        {interaction.kind === "plan-approval" && planContent ? (
          <details open className="mt-3 rounded-md border border-border/60 bg-muted/20">
            <summary className="cursor-pointer px-3 py-2 text-xs font-medium">
              Implementation plan
            </summary>
            <MessageMarkdown
              content={planContent}
              className="border-t border-border/60 px-3 py-2 text-xs"
            />
          </details>
        ) : null}
        {interaction.presentation.fileChanges || interaction.presentation.fileChangesOmitted ? (
          <InteractionFileChanges
            changes={interaction.presentation.fileChanges ?? []}
            omitted={interaction.presentation.fileChangesOmitted}
          />
        ) : null}
        {interaction.presentation.url ? (
          externalUrl ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="mt-3 gap-2"
              onClick={() =>
                void openInBrowser(externalUrl).catch(() =>
                  setError("Could not open the authorization page."),
                )
              }
            >
              Open authorization page <ExternalLink className="size-3.5" />
            </Button>
          ) : (
            <p className="mt-2 text-xs text-failure">The authorization URL is invalid.</p>
          )
        ) : null}

        {interaction.kind === "mcp-form" ? (
          <div className="mt-3 max-h-72 space-y-3 overflow-y-auto">
            {Object.entries(properties).map(([key, rawDefinition]) => {
              const definition = record(rawDefinition);
              const sensitive = isSensitiveField(key, definition);
              const value = (sensitive ? secretForm : form)[key];
              const options = Array.isArray(definition.enum)
                ? definition.enum.filter((item): item is string => typeof item === "string")
                : [];
              const setValue = (next: unknown) => {
                const setter = sensitive ? setSecretForm : setForm;
                setter((current) => ({ ...current, [key]: next }));
              };
              return (
                <label key={key} className="block space-y-1.5">
                  <span className="text-xs font-medium">
                    {typeof definition.title === "string" ? definition.title : key}
                    {requiredFields.has(key) ? " *" : ""}
                  </span>
                  {typeof definition.description === "string" ? (
                    <span className="block text-xs text-muted-foreground">
                      {definition.description}
                    </span>
                  ) : null}
                  {definition.type === "boolean" ? (
                    <input
                      aria-label={typeof definition.title === "string" ? definition.title : key}
                      type="checkbox"
                      checked={value === true}
                      disabled={submitting || expired}
                      onChange={(event) => setValue(event.target.checked)}
                    />
                  ) : options.length ? (
                    <select
                      aria-label={typeof definition.title === "string" ? definition.title : key}
                      className="h-9 w-full rounded-md border border-border/70 bg-input-surface px-3 text-sm"
                      value={String(value ?? "")}
                      disabled={submitting || expired}
                      onChange={(event) => setValue(event.target.value)}
                    >
                      <option value="">Select…</option>
                      {options.map((option) => (
                        <option key={option}>{option}</option>
                      ))}
                    </select>
                  ) : (
                    <Input
                      aria-label={typeof definition.title === "string" ? definition.title : key}
                      type={
                        sensitive
                          ? "password"
                          : definition.type === "number" || definition.type === "integer"
                            ? "number"
                            : "text"
                      }
                      value={String(value ?? "")}
                      disabled={submitting || expired}
                      onKeyDown={answerOnShortcut}
                      onChange={(event) =>
                        setValue(coerceNativeFormFieldValue(event.target.value, definition.type))
                      }
                    />
                  )}
                  {sensitive ? (
                    <span className="block text-[11px] text-muted-foreground">
                      Secret input is discarded when you leave this tab.
                    </span>
                  ) : null}
                </label>
              );
            })}
          </div>
        ) : (
          questions.map((question) => {
            const answer = answerFor(question.id, question.secret);
            return (
              <fieldset key={question.id} className="mt-3 space-y-2">
                <legend className="text-xs font-medium">{question.prompt}</legend>
                {question.description ? (
                  <p className="text-xs text-muted-foreground">{question.description}</p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  {question.options.map((option) => {
                    const selected = answer.optionIds.includes(option.id);
                    return (
                      <div key={option.id} className="max-w-full space-y-1">
                        <Button
                          type="button"
                          size="sm"
                          variant={selected ? "default" : "outline"}
                          disabled={submitting || expired}
                          aria-pressed={selected}
                          onClick={() =>
                            setQuestionAnswer(question.id, question.secret, (current) => ({
                              ...current,
                              optionIds: question.multiple
                                ? selected
                                  ? current.optionIds.filter((id) => id !== option.id)
                                  : [...current.optionIds, option.id]
                                : [option.id],
                              ...(!question.multiple ? { freeText: "" } : {}),
                            }))
                          }
                        >
                          {option.label}
                        </Button>
                        {option.description ? (
                          <p className="max-w-md text-xs text-muted-foreground">
                            {option.description}
                          </p>
                        ) : null}
                        {option.preview ? (
                          <pre
                            data-testid="interaction-option-preview"
                            className="max-h-48 max-w-md overflow-auto whitespace-pre rounded border border-border/40 bg-black/20 p-2 font-mono text-[11px] leading-snug text-muted-foreground"
                          >
                            {option.preview}
                          </pre>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
                {question.allowFreeText ? (
                  question.secret ? (
                    <Input
                      type="password"
                      autoComplete="off"
                      value={answer.freeText}
                      disabled={submitting || expired}
                      aria-label={`${question.prompt} response`}
                      onKeyDown={answerOnShortcut}
                      onChange={(event) =>
                        setQuestionAnswer(question.id, true, (current) => ({
                          ...current,
                          freeText: event.target.value,
                          ...(!question.multiple && event.target.value ? { optionIds: [] } : {}),
                        }))
                      }
                    />
                  ) : (
                    <textarea
                      value={answer.freeText}
                      disabled={submitting || expired}
                      aria-label={`${question.prompt} response`}
                      rows={3}
                      className="w-full resize-y rounded-md border border-border/70 bg-input-surface px-3 py-2 text-xs outline-none focus-hairline"
                      onKeyDown={answerOnShortcut}
                      onChange={(event) =>
                        setQuestionAnswer(question.id, false, (current) => ({
                          ...current,
                          freeText: event.target.value,
                          ...(!question.multiple && event.target.value ? { optionIds: [] } : {}),
                        }))
                      }
                    />
                  )
                ) : null}
              </fieldset>
            );
          })
        )}

        {interaction.kind === "plan-approval" ? (
          <label className="mt-3 block space-y-1.5">
            <span className="text-xs font-medium">What changes would you like? (optional)</span>
            <textarea
              value={feedback}
              disabled={submitting || expired}
              aria-label="Plan revision feedback"
              rows={3}
              className="w-full resize-y rounded-md border border-border/70 bg-input-surface px-3 py-2 text-xs outline-none focus-hairline"
              onKeyDown={requestChangesOnShortcut}
              onChange={(event) => setFeedback(event.target.value)}
            />
          </label>
        ) : null}
      </div>
    </BlockingPromptCard>
  );
}
