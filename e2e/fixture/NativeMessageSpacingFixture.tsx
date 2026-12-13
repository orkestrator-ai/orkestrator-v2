import { NativeMessage } from "../../apps/web/src/components/chat/NativeMessage";

export function NativeMessageSpacingFixture() {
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
    </main>
  );
}
