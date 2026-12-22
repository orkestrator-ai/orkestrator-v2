import { useState } from "react";
import { NativeMessage } from "../../apps/web/src/components/chat/NativeMessage";
import { normalizeNativeMessages } from "../../apps/web/src/lib/chat/native-message-adapters";

export function NativeMessageSpacingFixture() {
  const [dismissed, setDismissed] = useState<string>();
  return (
    <main className="mx-auto max-w-3xl p-4">
      {[
        { id: "two-paragraphs", content: "First paragraph.\n\nSecond paragraph." },
        { id: "single-paragraph", content: "Single paragraph." },
      ].map(({ id, content }) => (
        <section key={id} data-testid={id}>
          <NativeMessage
            message={{
              id,
              role: "user",
              content,
              createdAt: "2026-10-28T12:00:00Z",
              parts: [{ type: "text", content }],
            }}
          />
        </section>
      ))}
      <section data-testid="progress-note">
        {normalizeNativeMessages([
          {
            id: "progress-note",
            role: "assistant",
            content: "",
            createdAt: "2026-10-28T12:00:00Z",
            parts: [
              {
                type: "thinking",
                content: "Deciding whether to answer now or after the next edit.",
              },
              {
                type: "text",
                summarized: true,
                content:
                  "The warning is a limit on the Coordinator's record list, not on disk or tokens. Records for workers on other machines stay in the list after you delete them.",
              },
              {
                type: "tool-invocation",
                content: "Bash",
                toolName: "Bash",
                toolUseId: "progress-note-call",
                toolArgs: { command: "bun test" },
                toolState: "success",
              },
            ],
          },
        ]).map((message) => (
          <NativeMessage key={message.id} assistantLabel="Claude" message={message} />
        ))}
      </section>
      {["summary-json", "original-json"].map((id) => (
        <section key={id} data-testid={id}>
          <NativeMessage
            assistantLabel="Claude"
            message={{
              id,
              role: "assistant",
              content: "",
              createdAt: "2026-10-28T12:00:00Z",
              parts: [
                {
                  type: "text",
                  content: JSON.stringify({ status: "Complete", records: 2000 }),
                  summarized: id === "summary-json",
                },
              ],
            }}
          />
        </section>
      ))}
      <section data-testid="question-column" className="flex">
        <div className="min-w-0 flex-1">
          <NativeMessage
            assistantLabel="Codex"
            message={{
              id: "wide-options",
              role: "assistant",
              content: "",
              createdAt: "2026-10-28T12:00:00Z",
              parts: [
                {
                  type: "async-question",
                  content: "",
                  asyncQuestion: {
                    itemId: "wide-options",
                    questions: [
                      {
                        id: "branch",
                        title: "Which branch should be deployed?",
                        options: [
                          "Deploy the most recent successful build from the staging branch after confirming all required checks have passed.",
                          "feature/" + "a".repeat(140),
                        ],
                      },
                    ],
                  },
                },
              ],
            }}
          />
        </div>
      </section>
      <section data-testid="dismiss-batch">
        <NativeMessage
          assistantLabel="Codex"
          respondToAsyncQuestion={async () => {}}
          dismissAsyncQuestion={async (id) => setDismissed(id)}
          asyncQuestionResponses={
            dismissed
              ? [
                  {
                    itemId: dismissed,
                    requestId: "async-question:pending-batch",
                    state: "dismissed",
                  },
                ]
              : []
          }
          message={{
            id: "pending-batch",
            role: "assistant",
            content: "",
            createdAt: "2026-10-28T12:00:00Z",
            parts: [
              {
                type: "async-question",
                content: "",
                asyncQuestion: {
                  itemId: "pending-batch",
                  questions: [
                    { id: "label", title: "What should the placeholder say?", options: [] },
                    {
                      id: "scope",
                      title: "Where should the change apply?",
                      options: ["Main chat only", "All chats"],
                    },
                  ],
                },
              },
            ],
          }}
        />
      </section>
      <section data-testid="answered-batch">
        <NativeMessage
          assistantLabel="Codex"
          asyncQuestionResponses={[
            {
              itemId: "answered-batch",
              requestId: "async-question:answered-batch",
              state: "sent",
              selections: [0, null, 1, 0],
            },
          ]}
          message={{
            id: "answered-batch",
            role: "assistant",
            content: "",
            createdAt: "2026-10-28T12:00:00Z",
            parts: [
              {
                type: "async-question",
                content: "",
                asyncQuestion: {
                  itemId: "answered-batch",
                  questions: [
                    'Run this?\n```sh\nfor host in one two; do\n  echo "$host"\ndone\n```',
                    "Strategy",
                    "Window",
                    "Rollback",
                  ].map((title, index) => ({
                    id: String(index),
                    title,
                    // A provider option can read like the custom-answer control.
                    options: ["First", "Write my own answer"],
                  })),
                },
              },
            ],
          }}
        />
      </section>
    </main>
  );
}
