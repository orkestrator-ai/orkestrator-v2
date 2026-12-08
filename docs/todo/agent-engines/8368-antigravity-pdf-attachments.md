# Antigravity: attachments beyond images and UTF-8 text, PDF first

## Task analysis

Analysed 2026-12-08 against `main` at `c9a58b95e`. From the additional
improvements of the
[2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md#additional-improvements)
(Orkestrator at `1ab38cc`).

### Tasks

1. **Send a PDF attachment as an ACP embedded binary resource** on the ACP bridge, off for every provider until qualified. Status: open.
2. **Turn PDF attachments on for Antigravity** once a signed-in run shows agy's model reads them. Status: open (depends on 1, and on the manual-test checklist item).

### 1. Send a PDF attachment as an ACP embedded binary resource

**Problem.** An Antigravity prompt can carry images and UTF-8 text files
only, so a PDF reaches agy as a path the agent may or may not open.

**Context.** `bridges/acp-bridge/src/prompt-attachments.ts` reads an
attachment inside the workspace (no symlinks, bounded in size, re-checked
after the read) and produces either an ACP `image` block (base64) or a text
resource (`AcpPromptResource`, `type: "file"` with `text`); anything else is
`attachment_unsupported_format`. The prompt route refuses an image the agent
does not declare. agy's recorded `initialize` declares
`promptCapabilities: { image: true, audio: false, embeddedContext: true }`
(`bridges/acp-bridge/src/antigravity-acp.test.ts`), and ACP's embedded
resource can carry a binary `blob` (base64) with a MIME type as well as text.

**Investigation.** Not started. Whether agy forwards an embedded
`application/pdf` blob to its model, refuses it, or ignores it is unknown and
needs a signed-in turn (task 2). The bridge part can be built and tested now
against the fake agent.

**Decisions.**

- **How a PDF is sent.**
  - **An embedded resource with a base64 `blob` and `application/pdf`, only when the agent declares `embeddedContext` and the provider's allowlist names PDF; the same reader bounds as images (recommended).**
    - Pros: the bytes reach the agent natively; one gate per provider; no new trust boundary.
    - Cons: base64 inflates the request by a third, so the size bound must account for it.
  - **Extract the PDF's text in the bridge and send it as a text resource.**
    - Pros: works on any agent that takes text.
    - Cons: loses layout and images, and adds a PDF parser to the bridge.
- **Default before qualification.**
  - **Off for every provider; a PDF stays `attachment_unsupported_format` until its provider is qualified (recommended).**
    - Pros: never claims a capability nobody has seen work.
    - Cons: the feature is invisible until task 2.
  - **On wherever `embeddedContext` is declared.**
    - Pros: available at once.
    - Cons: an agent that drops the blob silently answers without the document.

### 2. Turn PDF attachments on for Antigravity

**Problem.** Task 1 builds the path but leaves it off.

**Context.** The signed-in check (attach a short PDF with a known phrase and
ask for it) is an item in the
[manual-test checklist](../manual-test/7568-manual-test-checklist.md).

**Investigation.** Not started; waits on task 1 and that item.

**Decisions.** None beyond task 1's: turn it on only if the check passes.

## Constraints and rationale

- An attachment path arrives over HTTP: it stays confined to the workspace,
  symlink-free and bounded, exactly as images are.
- Attachment contents never appear in logs or metrics.

## Related

- [2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md)
- [8320](8320-antigravity-live-qualification.md), Antigravity live
  qualification
