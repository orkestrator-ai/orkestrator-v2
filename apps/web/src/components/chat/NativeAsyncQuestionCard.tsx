import {
  InlineQuestionLocation,
  NativeInteractionAnchor,
} from "@/components/native-agent/NativeInteractionAnchor";
import { useContext, useEffect, useId, useMemo, useState } from "react";
import { MessageCircleQuestion } from "lucide-react";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { isSubmitShortcut } from "@/lib/keyboard-shortcuts";
import { cn } from "@/lib/utils";
import type { NativeAsyncQuestionPart } from "@/lib/chat/native-message-types";
import { useNodeScope } from "@/lib/node-scope/providers";
import {
  nativeAsyncQuestionDraftKey,
  promptDraftStore,
  usePromptDraftField,
} from "@/stores/promptDraftStore";
import { AsyncQuestionResponseContext } from "./NativeMessage.shared";
import { QuestionText } from "./QuestionText";
import { questionPlainText } from "@/lib/chat/question-text";
import { TextPart } from "./NativeMessage.file-parts";

interface Answer {
  optionIndex: number | null;
  freeText: string;
  reviewed?: boolean;
}

export function serializeAsyncQuestionAnswers(
  questions: NativeAsyncQuestionPart["asyncQuestion"]["questions"],
  answers: Record<string, Answer>,
): string {
  return [
    "Answers to your questions:",
    "",
    ...questions.map((question) => {
      const answer = answers[question.id];
      const option = answer?.optionIndex == null ? undefined : question.options[answer.optionIndex];
      return `- ${question.title}: ${option ?? answer?.freeText.trim() ?? ""}`;
    }),
  ].join("\n");
}

const normalizeWhitespace = (text: string) => text.trim().replace(/\s+/g, " ");

/**
 * Codex fills the message text with a plain-text fallback of its structured
 * questions (`title\n- option\n- option`). Returns true when the text holds
 * nothing beyond that restatement, so the card can rely on its own controls.
 */
export function asyncQuestionContentRepeatsQuestions(
  content: string,
  questions: NativeAsyncQuestionPart["asyncQuestion"]["questions"],
): boolean {
  let remaining = normalizeWhitespace(content);
  // Prefer full titles/options over shorter candidates sharing a word prefix.
  const candidates = questions
    .map((question) => ({
      title: normalizeWhitespace(question.title),
      options: question.options.map(normalizeWhitespace).sort((a, b) => b.length - a.length),
    }))
    .sort((a, b) => b.title.length - a.title.length);
  const consume = (token: string) => {
    if (!token || !remaining.startsWith(token)) return false;
    const rest = remaining.slice(token.length);
    if (rest && !rest.startsWith(" ")) return false;
    remaining = rest.trimStart();
    return true;
  };
  while (remaining) {
    const question = candidates.find((candidate) => consume(candidate.title));
    if (!question) return false;
    let consumedOption = true;
    while (consumedOption) {
      consumedOption = question.options.some((option) =>
        ["-", "*", "•"].some((bullet) => consume(`${bullet} ${option}`)),
      );
    }
  }
  return true;
}

const CUSTOM_ANSWER_LABELS = ["Write my own answer", "Write a different answer"];

/**
 * Label for the radio that opens the free-text editor. Provider options are
 * arbitrary strings, so one of them can read "Write my own answer": the
 * editor's control then takes a label no option uses, so the two stay
 * distinguishable by sight and by accessible name.
 */
export function asyncQuestionCustomAnswerLabel(options: readonly string[]): string {
  const taken = new Set(options.map((option) => normalizeWhitespace(option).toLowerCase()));
  const free = CUSTOM_ANSWER_LABELS.find((label) => !taken.has(label.toLowerCase()));
  if (free) return free;
  let suffix = 2;
  while (taken.has(`write my own answer (${suffix})`)) suffix += 1;
  return `Write my own answer (${suffix})`;
}

export function NativeAsyncQuestionCard({ part }: { part: NativeAsyncQuestionPart }) {
  const location = useContext(InlineQuestionLocation);
  const { draftScope } = useContext(AsyncQuestionResponseContext);
  const draftKey = draftScope
    ? nativeAsyncQuestionDraftKey(draftScope, part.asyncQuestion.itemId)
    : undefined;
  const form = (
    <QuestionForm key={draftKey ?? part.asyncQuestion.itemId} part={part} draftKey={draftKey} />
  );
  return location ? (
    <NativeInteractionAnchor
      {...location}
      interactionId={`async-question:${part.asyncQuestion.itemId}`}
    >
      {form}
    </NativeInteractionAnchor>
  ) : (
    form
  );
}

interface Attempt {
  dismissing: boolean;
  /** Local attempt ID. For answers, the backend echoes the accepted one. */
  id: string;
  answers: Record<string, Answer>;
  /** The submission and the session read that follows it have both resolved. */
  acknowledged: boolean;
  /** A current session-state read has shown a response for this question. */
  seen: boolean;
}

function QuestionForm({ part, draftKey }: { part: NativeAsyncQuestionPart; draftKey?: string }) {
  const { responses, current = true, dismiss, respond } = useContext(AsyncQuestionResponseContext);
  const questions = part.asyncQuestion.questions;
  // Show only context the agent added beyond restating the questions and options.
  const showContent =
    part.content.trim().length > 0 &&
    !asyncQuestionContentRepeatsQuestions(part.content, questions);
  const [answers, setAnswers] = usePromptDraftField<Record<string, Answer>>(
    draftKey,
    "answers",
    () =>
      Object.fromEntries(
        questions.map((question) => [
          question.id,
          { optionIndex: question.options.length ? 0 : null, freeText: "" },
        ]),
      ),
  );
  const formId = useId();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const defaults = questions.filter(
    ({ id }) => answers[id]?.optionIndex != null && !answers[id]?.reviewed,
  ).length;
  const drafts = useNodeScope().store(promptDraftStore);
  const live = responses.find((candidate) => candidate.itemId === part.asyncQuestion.itemId);
  // Without a current state read (a transcript that arrived first, or a failed
  // read) an absent response is unknown, not a removal: keep the last one seen.
  const [retained, setRetained] = useState(live);
  const response = live ?? (current ? undefined : retained);
  if (response !== retained) setRetained(response);
  const unknown = !current && !response;
  // The submission promise and the session snapshot can arrive in either order.
  // The attempt keeps the submitted form across draft cleanup, including local
  // free text, and scopes the promise's completion to this submission.
  const [form, setForm] = useState<{ attempt: Attempt | null; error: string | null }>({
    attempt: null,
    error: null,
  });
  const attempt = form.attempt;
  if (current && attempt) {
    if (response && !attempt.seen) {
      setForm({ ...form, attempt: { ...attempt, seen: true } });
    } else if (!response && (attempt.seen || attempt.acknowledged)) {
      // A queued answer was removed, or a read made after the enqueue no longer
      // has it (another window removed it first): reopen the form.
      setForm({ attempt: null, error: null });
    }
  }
  const canSubmit = questions.every((question) => {
    const answer = answers[question.id];
    return answer?.optionIndex != null || Boolean(answer?.freeText.trim());
  });
  // Two windows can answer under one request id. Only the accepted submission
  // may show its own typed text; anyone else's stays a placeholder.
  const owned = Boolean(response?.attempt && attempt && response.attempt === attempt.id);
  const answeredElsewhere = Boolean(response?.attempt && attempt && !owned);
  const status = useMemo(() => {
    if (!response || response.state === "dismissed") return null;
    const subject = answeredElsewhere ? "the answer from another window" : "your answer";
    const Subject = subject[0]!.toUpperCase() + subject.slice(1);
    if (response.state === "queued") return `${Subject} is queued for Codex.`;
    if (response.state === "dispatching") return `Sending ${subject} to Codex…`;
    if (response.state === "sent") return `${Subject} was sent to Codex.`;
    return `${Subject} could not be sent. Use the queued-prompts recovery controls to retry.`;
  }, [answeredElsewhere, response]);
  const disabled = Boolean(response || attempt || unknown);

  const submit = (dismissing = false) => {
    if (disabled) return;
    const id = crypto.randomUUID();
    const request = dismissing
      ? dismiss?.(part.asyncQuestion.itemId)
      : canSubmit &&
        respond?.(
          part.asyncQuestion.itemId,
          serializeAsyncQuestionAnswers(questions, answers),
          questions.map((question) => answers[question.id]?.optionIndex ?? null),
          id,
        );
    if (!request) return;
    setForm({
      attempt: {
        id,
        dismissing,
        answers: dismissing ? {} : answers,
        acknowledged: false,
        seen: false,
      },
      error: null,
    });
    // A removal can reopen the form before this settles. A stale completion
    // must not touch the next attempt, and the draft is cleared only once a
    // response is visible (the effect below), never on resolution alone.
    void request.then(
      () =>
        setForm((previous) =>
          previous.attempt?.id === id
            ? { ...previous, attempt: { ...previous.attempt, acknowledged: true } }
            : previous,
        ),
      (reason: unknown) => {
        const message =
          reason instanceof Error
            ? reason.message
            : dismissing
              ? "Failed to dismiss questions"
              : "Failed to queue answer";
        setForm((previous) =>
          previous.attempt?.id === id ? { attempt: null, error: message } : previous,
        );
      },
    );
  };

  useEffect(() => {
    if (response && draftKey) drafts.getState().clearDraft(draftKey);
  }, [draftKey, drafts, response]);

  if (response?.state === "dismissed") {
    return (
      <details className="my-2 rounded-lg border border-border p-3 text-sm text-muted-foreground [overflow-wrap:anywhere]">
        <summary className="cursor-pointer">
          {questions.length === 1 ? "Codex question dismissed" : "Codex questions dismissed"}
        </summary>
        {showContent && (
          <div className="mt-2">
            <QuestionText text={part.content} questionId={part.asyncQuestion.itemId} />
          </div>
        )}
        {questions.map((question) => (
          <div key={question.id} className="mt-2">
            <QuestionText text={question.title} questionId={question.id} />
            {/* The choices Codex offered, read-only: the card's content may omit them. */}
            {question.options.length > 0 && (
              <ul className="mt-1 list-disc pl-5">
                {question.options.map((option, index) => (
                  <li key={index}>{option}</li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </details>
    );
  }

  return (
    // ⌘↵ / Ctrl+Enter anywhere in the card (the text field or a picked
    // option) sends the answer, as the button does.
    <div
      className="my-2 min-w-0 [overflow-wrap:anywhere] rounded-lg border border-primary/25 bg-primary/[0.035] p-3"
      onKeyDown={(event) => {
        // React bubbles events from portals (a code block's viewer dialog)
        // through this card; only a shortcut pressed in the card itself sends.
        if (!isSubmitShortcut(event) || !event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        event.stopPropagation();
        submit();
      }}
    >
      <div className="mb-3 flex items-center gap-2 text-sm font-medium">
        <MessageCircleQuestion className="size-4 text-primary" />
        {questions.length === 1 ? "Codex has a question" : "Questions from Codex"}
        {questions.length > 1 && (
          <span className="ml-auto text-xs text-muted-foreground">
            {questions.length} decisions
          </span>
        )}
      </div>
      {showContent ? (
        <div className="mb-3">
          <TextPart
            content={part.content}
            showCopy={false}
            expansionKey={`async-question:${part.asyncQuestion.itemId}`}
          />
        </div>
      ) : null}
      <div className="divide-y divide-border">
        {questions.map((question, index) => {
          const selection = response?.selections?.[index];
          let selectedIndex: number | null | undefined;
          let freeText = "";
          if (!response || (owned && !response.selections)) {
            // The pending submission, or the editable draft. An unknown state
            // shows neither, so no default option looks chosen.
            const local =
              attempt?.answers[question.id] ?? (unknown ? undefined : answers[question.id]);
            selectedIndex = local?.optionIndex;
            freeText = local?.freeText ?? "";
          } else {
            selectedIndex = selection;
            if (selection === null && owned)
              freeText = attempt?.answers[question.id]?.freeText ?? "";
          }
          const id = `${formId}-${index}`;
          const multiple = questions.length > 1;
          // Names stay plain words: no fence markers, toolbar labels or command body.
          const plainTitle = questionPlainText(question.title, `Question ${index + 1}`);
          const open =
            !multiple || (expanded[question.id] ?? (questions.length <= 3 || index === 0));
          const isDefault = !disabled && selectedIndex != null && !answers[question.id]?.reviewed;
          const summary =
            selectedIndex == null
              ? freeText.trim() ||
                (response && selection === null
                  ? "Custom answer"
                  : disabled
                    ? "Answer unavailable"
                    : "Answer needed")
              : question.options[selectedIndex];
          const choose = (optionIndex: number | null) => {
            setAnswers((current) => ({
              ...current,
              [question.id]: {
                optionIndex,
                freeText: current[question.id]?.freeText ?? "",
                reviewed: true,
              },
            }));
          };
          return (
            <div key={question.id} className="min-w-0 py-3">
              {/* Block content cannot live in a legend. Keep its controls usable
                  even when the submitted answer fieldset is disabled. */}
              <div className="flex items-baseline gap-2 text-sm font-semibold [&_figure]:font-normal">
                {multiple && <span className="text-muted-foreground">{index + 1}.</span>}
                <div className="min-w-0 flex-1">
                  <QuestionText text={question.title} questionId={question.id} />
                </div>
                {multiple && (
                  <button
                    type="button"
                    className="focus-hairline rounded px-1 py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                    aria-expanded={open}
                    aria-controls={id + "-body"}
                    aria-label={`${open ? "Collapse" : disabled ? "Expand" : "Edit"} ${plainTitle}`}
                    onClick={() => setExpanded((current) => ({ ...current, [question.id]: !open }))}
                  >
                    {open ? "Collapse" : disabled ? "Expand" : "Edit"}
                  </button>
                )}
              </div>
              <fieldset
                disabled={disabled}
                // Not labelled by the visible title: its code block would put
                // toolbar labels and the command into the group's name.
                aria-label={plainTitle}
                className="min-w-0 pt-2"
                id={id + "-body"}
              >
                {!open ? (
                  <p className="whitespace-pre-wrap text-sm text-muted-foreground">
                    {isDefault && (
                      <span className="mr-2 text-xs font-medium text-foreground">Default</span>
                    )}
                    {summary}
                  </p>
                ) : (
                  <>
                    {question.options.length > 0 &&
                      [...question.options, asyncQuestionCustomAnswerLabel(question.options)].map(
                        (option, position) => {
                          const optionIndex =
                            position === question.options.length ? null : position;
                          const selected = selectedIndex === optionIndex;
                          return (
                            <label
                              key={position}
                              className={cn(
                                "flex min-h-10 items-start gap-3 rounded-md border px-3 py-2 text-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                                !disabled && "cursor-pointer",
                                selected
                                  ? "border-primary/45 bg-primary/15"
                                  : "border-transparent text-foreground/90",
                                !disabled && !selected && "hover:bg-muted",
                              )}
                            >
                              <input
                                type="radio"
                                name={id}
                                checked={selected}
                                className="mt-0.5 size-4 shrink-0 accent-primary"
                                onChange={() => choose(optionIndex)}
                                // Clicking the checked default confirms it. Chromium
                                // sends no click for Space on a checked radio, so
                                // Space confirms it explicitly.
                                onClick={() => {
                                  if (selected && isDefault) choose(optionIndex);
                                }}
                                onKeyUp={(event) => {
                                  if (event.key === " " && selected && isDefault) {
                                    choose(optionIndex);
                                  }
                                }}
                                aria-describedby={
                                  selected && isDefault ? id + "-default" : undefined
                                }
                              />
                              <span className="min-w-0 whitespace-pre-wrap">{option}</span>
                              {selected && isDefault && (
                                <span
                                  id={id + "-default"}
                                  aria-hidden="true"
                                  className="ml-auto shrink-0 text-xs leading-5 text-muted-foreground"
                                >
                                  Default
                                </span>
                              )}
                            </label>
                          );
                        },
                      )}
                    {(!question.options.length || selectedIndex === null) && (
                      <Textarea
                        aria-label={`Custom answer for ${plainTitle}`}
                        value={freeText}
                        placeholder="Custom answer"
                        rows={2}
                        maxLength={16_384}
                        className="mt-1 max-h-48 bg-background"
                        onChange={(event) => {
                          const value = event.target.value;
                          setAnswers((current) => ({
                            ...current,
                            [question.id]: { optionIndex: null, freeText: value, reviewed: true },
                          }));
                        }}
                      />
                    )}
                  </>
                )}
              </fieldset>
            </div>
          );
        })}
      </div>
      {status ? (
        <p role="status" className="mt-3 text-xs text-muted-foreground">
          {status}
        </p>
      ) : null}
      {form.error && !response ? (
        <p role="alert" className="mt-3 text-xs text-failure">
          {form.error}
        </p>
      ) : null}
      {!response ? (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
          {!disabled && defaults > 0 && (
            <span className="mr-auto text-xs text-muted-foreground">
              {defaults} {defaults === 1 ? "default" : "defaults"} unreviewed
            </span>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            {dismiss && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={disabled}
                onClick={() => submit(true)}
              >
                {attempt?.dismissing ? "Dismissing…" : "Dismiss"}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              disabled={!respond || !canSubmit || disabled}
              aria-keyshortcuts="Meta+Enter Control+Enter"
              onClick={() => submit()}
            >
              {attempt && !attempt.dismissing
                ? "Sending…"
                : questions.length > 1
                  ? "Send answers"
                  : "Send answer"}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
