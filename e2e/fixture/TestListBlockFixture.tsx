import { useState } from "react";
import { NativeChatShell } from "../../apps/web/src/components/chat/NativeChatShell";
import { useVirtuosoScrollState } from "../../apps/web/src/hooks/useVirtuosoScrollState";
import type { NativeMessage as Message } from "../../apps/web/src/lib/chat/native-message-types";

// The test list an Address Findings reply ends with, in the real transcript.
// `?state=` picks the list, `?rows=` puts replies around it, and the buttons
// finish a list that is still being written.
const LIST = {
  tests: [
    {
      kind: "file",
      target: "src/components/checkout/CheckoutSummary.test.tsx",
      reason: "Covers the total that the first finding corrects.",
    },
    {
      kind: "file",
      target: `src/${"deeply-nested-folder/".repeat(6)}cart-rounding.test.ts`,
      reason: "Covers rounding for each currency.",
    },
    {
      kind: "command",
      target: 'bun run test:browser -- checkout \\\n  --grep "total  with tax"',
      reason: "Drives the changed screen.",
    },
  ],
  checks: ["bun run format:check", "bun run lint"],
  testFilesCommand: "bun test {files}",
  fullSuiteCommand: "bun run test",
  fullSuiteRequest: null,
  notCovered: ["The printed receipt, which needs a printer."],
  noTestsReason: null,
};

const BODIES: Record<string, string> = {
  list: JSON.stringify(LIST),
  empty: JSON.stringify({
    ...LIST,
    tests: [],
    notCovered: [],
    noTestsReason: "Only a comment in the checkout screen changed.",
  }),
  unreadable: JSON.stringify(LIST).slice(0, 300),
};

const INTRO = "I corrected both findings and committed the change.";

function reply(id: string, content: string): Message {
  return {
    id,
    role: "assistant",
    content: "",
    createdAt: "2026-12-30T10:00:00Z",
    parts: [{ type: "text", content }],
  };
}

export function TestListBlockFixture() {
  const query = new URLSearchParams(window.location.search);
  const state = query.get("state") ?? "list";
  const rows = Number(query.get("rows") ?? 0);
  const [writing, setWriting] = useState(state === "writing");
  const body = BODIES[state] ?? BODIES.list!;
  const block = `\`\`\`orkestrator-test-list\n${body}`;
  const content = `${INTRO}\n\n${writing ? block.slice(0, 200) : `${block}\n\`\`\``}`;
  const filler = (name: string) =>
    Array.from({ length: rows }, (_, index) =>
      reply(`${name}-${index}`, `${name} reply ${index}: a representative row.`),
    );
  // A reply being written is the last row.
  const messages = [
    ...filler("earlier"),
    reply("fix-reply", content),
    ...(state === "writing" ? [] : filler("later")),
  ];
  const { scrollProps, virtuosoRef, isAtBottom, scrollToBottom } = useVirtuosoScrollState();
  return (
    <main className="flex h-dvh flex-col bg-background text-foreground">
      <div className="min-h-0 flex-1">
        <NativeChatShell
          agentLabel="Claude"
          platform="claude"
          agentExpansionScope="test-list-fixture"
          isActive
          connectionState="connected"
          onRetry={() => {}}
          messages={messages}
          isLoading={writing}
          elapsedSeconds={null}
          finalElapsedSeconds={null}
          centerCompose={false}
          composer={
            state === "writing" ? (
              <button type="button" onClick={() => setWriting(false)}>
                Finish the reply
              </button>
            ) : null
          }
          isAtBottom={isAtBottom}
          scrollToBottom={scrollToBottom}
          scrollProps={scrollProps}
          virtuosoRef={virtuosoRef}
        />
      </div>
    </main>
  );
}
