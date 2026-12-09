# Antigravity: attachments beyond images and UTF-8 text, PDF first

## Task analysis

Analysed 2026-12-08 against `main` at `c9a58b95e`. From the additional
improvements of the
[2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md#additional-improvements)
(Orkestrator at `1ab38cc`).

### Tasks

1. **Send a PDF attachment as an ACP embedded binary resource** on the ACP bridge, off for every provider until qualified. Status: done (2026-12-09; see Current state).
2. **Turn PDF attachments on for Antigravity** once a signed-in run shows agy's model reads them. Status: open (task 1 is done; waits on the manual-test checklist item in 7568).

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

**Investigation.** Built on 2026-12-09 (see Current state). Whether agy
forwards an embedded `application/pdf` blob to its model, refuses it, or
ignores it is still unknown and needs a signed-in turn (task 2).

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
The shipped bridge has no switch for it: the check turns PDF on by adding
the Antigravity entry described under Decisions in a local checkout that
runs the disposable profile.

**Investigation.** Not started; task 1 is done, so it waits on that item
only.

**Decisions.** None beyond task 1's: turn it on only if the check passes.
Turning it on is one entry, `antigravity: ["pdf"]`, in
`EMBEDDED_BINARY_ATTACHMENT_FORMATS` (`bridges/acp-bridge/src/acp-provider-config.ts`),
with the provider-config test that pins the table updated to match.

## Current state

Task 1 is built in the ACP bridge (2026-12-09):

- `readPromptContents` (`bridges/acp-bridge/src/prompt-attachments.ts`)
  recognises a `file` attachment whose bytes start with `%PDF-`, checked
  before the text path so an all-ASCII PDF is never sent as `text/plain`. A
  PDF is read as a `blob` content (base64, `application/pdf`) only when the
  caller passes `pdf` in `embeddedBinaryFormats`; otherwise it is
  `attachment_unsupported_format`.
- The prompt route passes the provider's allowlist from
  `embeddedBinaryAttachmentFormats(provider)`
  (`bridges/acp-bridge/src/acp-provider-config.ts`). The table,
  `EMBEDDED_BINARY_ATTACHMENT_FORMATS`, is empty: every shipped provider,
  Antigravity included, still refuses a PDF.
- The route checks `promptCapabilities.embeddedContext` on the ACP child
  receiving the prompt. If the child did not declare support, the route
  refuses text and binary resources (`attachment_invalid`).
- The PDF goes through the same reader as images (workspace containment, no
  symlink components, re-checked after the read). Its bound is on the
  encoded size: `MAX_EMBEDDED_BLOB_BASE64_BYTES` (8MB of base64, so about
  6MB raw), and the prompt's 32MB total counts the encoded size too. Every
  attachment is read and checked before any is sent, so a refusal sends
  nothing.
- The ACP block is built by `acpPromptContentBlock`: `{ type: "resource",
  resource: { uri: <file URL>, mimeType: "application/pdf", blob } }`.
- Tests: `prompt-attachments.test.ts` (blob read and block, refusal when not
  allowed, symlink and outside paths, encoded size and total bounds, the
  `embeddedContext` gate), `acp-provider-config.test.ts` (no shipped provider
  allows PDF) and `acp-prompt.test.ts` (default refusal and exact PDF delivery
  or refusal when the receiving child and a separate probe disagree).

## Constraints and rationale

- An attachment path arrives over HTTP: it stays confined to the workspace,
  symlink-free and bounded, exactly as images are.
- Attachment contents never appear in logs or metrics.

## Assumptions and decisions

### Task 1: where the allowlist lives

Chose a table keyed by provider id in `acp-provider-config.ts`, next to
`UNDECLARED_PROMPT_CAPABILITIES`, rather than a field on the launcher record:
the backend's serialized launcher record replaces the built-in one, so a
field there could be dropped or set by a record nobody qualified. The table
is empty, so nothing is enabled.

### Task 1: how the size bound counts base64

Chose to hold the encoded length of a PDF to the per-image 8MB ceiling
(about 6MB raw) and to charge the encoded length to the prompt's 32MB total.
Images keep their raw-byte bound unchanged. A PDF up to 8MB raw would have
sent nearly 11MB in one block.

### Task 1: which error a PDF gets

A PDF that its provider does not allow is `attachment_unsupported_format`, as
before. A PDF the provider allows but the agent does not declare
`embeddedContext` for gets the existing `attachment_invalid` refusal that a
text file already got, because the gate is shared by every embedded resource.

### Task 1: how the allow path is tested

The route tests preload a fixture entry into the allowlist of a disposable
bridge process. They exercise the same policy lookup and ACP dispatch as
production and cover both outcomes. The shipped table is empty.

### Task 1: which child supplies prompt capabilities

Chose to keep the negotiated prompt capabilities on each `AcpProcess`.
The route checks the same child it uses to send the prompt. A bridge-wide
snapshot reflected whichever child initialized last, so a session-list
probe could change what an already attached child was allowed to receive.

## Related

- [2026-12-07 Antigravity review](../../reports/2026-12-07-antigravity-review.md)
- [8320](8320-antigravity-live-qualification.md), Antigravity live
  qualification
