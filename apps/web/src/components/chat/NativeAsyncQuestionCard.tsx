import { useContext, useEffect, useMemo, useState } from "react";
import { MessageCircleQuestion } from "lucide-react";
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
import { TextPart } from "./NativeMessage.file-parts";

interface Answer {
  optionIndex: number | null;
  freeText: string;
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
      return `- ${question.title}: ${answer?.freeText.trim() || option || ""}`;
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

export function NativeAsyncQuestionCard({ part }: { part: NativeAsyncQuestionPart }) {
  const { draftScope } = useContext(AsyncQuestionResponseContext);
  const draftKey = draftScope
    ? nativeAsyncQuestionDraftKey(draftScope, part.asyncQuestion.itemId)
    : undefined;
  return (
    <QuestionForm key={draftKey ?? part.asyncQuestion.itemId} part={part} draftKey={draftKey} />
  );
}

interface Attempt {
  /** Opaque token sent with the answer; the backend echoes the accepted one. */
  id: string;
  answers: Record<string, Answer>;
  /** The enqueue and the session read that follows it have both resolved. */
  acknowledged: boolean;
  /** A current session-state read has shown a response for this question. */
  seen: boolean;
}

function QuestionForm({ part, draftKey }: { part: NativeAsyncQuestionPart; draftKey?: string }) {
  const { responses, current = true, respond } = useContext(AsyncQuestionResponseContext);
  const questions = part.asyncQuestion.questions;
  // Keep the fieldset legend as the question's accessible label and show only
  // context the agent added beyond restating the questions and options.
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
  const drafts = useNodeScope().store(promptDraftStore);
  const live = responses.find((candidate) => candidate.itemId === part.asyncQuestion.itemId);
  // Without a current state read (a transcript that arrived first, or a failed
  // read) an absent response is unknown, not a removal: keep the last one seen.
  const [retained, setRetained] = useState(live);
  const response = live ?? (current ? undefined : retained);
  if (response !== retained) setRetained(response);
  const unknown = !current && !response;
  // The enqueue promise and the session snapshot can arrive in either order.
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
    if (!response) return null;
    const subject = answeredElsewhere ? "the answer from another window" : "your answer";
    const Subject = subject[0]!.toUpperCase() + subject.slice(1);
    if (response.state === "queued") return `${Subject} is queued for Codex.`;
    if (response.state === "dispatching") return `Sending ${subject} to Codex…`;
    if (response.state === "sent") return `${Subject} was sent to Codex.`;
    return `${Subject} could not be sent. Use the queued-prompts recovery controls to retry.`;
  }, [answeredElsewhere, response]);
  const disabled = Boolean(response || attempt || unknown);

  const submit = () => {
    if (!respond || !canSubmit || disabled) return;
    const id = crypto.randomUUID();
    const selections = questions.map((question) => answers[question.id]?.optionIndex ?? null);
    setForm({ attempt: { id, answers, acknowledged: false, seen: false }, error: null });
    // A removal can reopen the form before this settles. A stale completion
    // must not touch the next attempt, and the draft is cleared only once a
    // response is visible (the effect below), never on resolution alone.
    void respond(
      part.asyncQuestion.itemId,
      serializeAsyncQuestionAnswers(questions, answers),
      selections,
      id,
    ).then(
      () =>
        setForm((previous) =>
          previous.attempt?.id === id
            ? { ...previous, attempt: { ...previous.attempt, acknowledged: true } }
            : previous,
        ),
      (reason: unknown) => {
        const message = reason instanceof Error ? reason.message : "Failed to queue answer";
        setForm((previous) =>
          previous.attempt?.id === id ? { attempt: null, error: message } : previous,
        );
      },
    );
  };

  useEffect(() => {
    if (response && draftKey) drafts.getState().clearDraft(draftKey);
  }, [draftKey, drafts, response]);

  return (
    // ⌘↵ / Ctrl+Enter anywhere in the card (the text field or a picked
    // option) sends the answer, as the button does.
    <div
      className="my-2 rounded-lg border border-primary/25 bg-primary/[0.035] p-3"
      onKeyDown={(event) => {
        if (!isSubmitShortcut(event)) return;
        event.preventDefault();
        event.stopPropagation();
        submit();
      }}
    >
      <div className="mb-3 flex items-center gap-2 text-sm font-medium">
        <MessageCircleQuestion className="size-4 text-primary" />
        Codex has a question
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
      <div className="space-y-4">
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
          return (
            <fieldset key={question.id} disabled={disabled} className="space-y-2">
              <legend className="text-sm text-foreground">{question.title}</legend>
              {question.options.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {question.options.map((option, optionIndex) => (
                    <Button
                      key={`${optionIndex}:${option}`}
                      type="button"
                      size="sm"
                      aria-pressed={selectedIndex === optionIndex}
                      variant={selectedIndex === optionIndex ? "default" : "outline"}
                      onClick={() =>
                        setAnswers((current) => ({
                          ...current,
                          [question.id]: { optionIndex, freeText: "" },
                        }))
                      }
                    >
                      {option}
                    </Button>
                  ))}
                </div>
              ) : null}
              <textarea
                aria-label={`Custom answer for ${question.title}`}
                value={freeText}
                placeholder={selection === null ? "Custom answer" : "Or type your own answer"}
                rows={2}
                maxLength={16_384}
                className={cn(
                  "flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm",
                  "placeholder:text-muted-foreground focus-hairline",
                )}
                onChange={(event) =>
                  setAnswers((current) => ({
                    ...current,
                    [question.id]: { optionIndex: null, freeText: event.target.value },
                  }))
                }
              />
            </fieldset>
          );
        })}
      </div>
      {status ? (
        <p role="status" className="mt-3 text-xs text-muted-foreground">
          {status}
        </p>
      ) : null}
      {form.error ? (
        <p role="alert" className="mt-3 text-xs text-failure">
          {form.error}
        </p>
      ) : null}
      {!response ? (
        <div className="mt-3 flex justify-end">
          <Button
            type="button"
            size="sm"
            disabled={!respond || !canSubmit || disabled}
            aria-keyshortcuts="Meta+Enter Control+Enter"
            onClick={submit}
          >
            {attempt ? "Sending…" : "Send answer"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
