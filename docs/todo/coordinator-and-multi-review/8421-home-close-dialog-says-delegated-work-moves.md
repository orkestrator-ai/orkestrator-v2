# The home conversation's close dialog says delegated work moves

## Task analysis

Analysed 2027-01-01 against `main` at `6a9b00ca9`. Found while resolving flake 11150; read from the code, not seen in a running app.

### Tasks

1. **Say in Orkestrator's own close and Change agent dialogs that waiting project updates are dropped**: one text for the home conversation. Status: open.

### 1. Say in Orkestrator's own close and Change agent dialogs that waiting project updates are dropped

**Problem.** Closing Orkestrator's home conversation, or changing its agent, shows the project coordinator's text: "open delegations move to it". For home that is untrue. Updates on work it delegated go only to the conversation that asked, so a person who replaces it while work is running gets no further updates there and is not warned.

**Context.** `CoordinatorPanel.tsx` draws the dialog (`pendingMainClose`) for project coordinators and for home alike. The backend drops these updates on purpose ([agent-messaging.md](../../architecture/agent-messaging.md#delegated-work-in-orkestrator)).

**Investigation.** `adoptLiveWork` (`coordinator/closed-conversations.ts`) moves workflow associations. Home's delegated work is kept as action receipts instead, which `list_home_project_work` filters by conversation and mailbox identity. Four tests in `registry-home-updates.test.ts` show that a new home main lists no such task, receives no waiting report and cannot answer a waiting question. `CoordinatorPanel.tabs.test.tsx` and `CoordinatorPanel.outcome.test.tsx` match the dialog's current text.

**Decisions.**

- **Change the text or the behaviour?**
  - **Change the text for home only (recommended).**
    - Pros: small, and true to the documented rule that an update belongs to the conversation that asked.
    - Cons: a person who continues anyway still has to ask each project for its state.
  - **Move open tasks and waiting updates to the new main.**
    - Pros: nothing is missed.
    - Cons: reverses a deliberate boundary. The new conversation would receive untrusted text, and questions it may answer, about requests it never made.

## Related

- [Flake 11150](../../tests/flaky-tests/coordinator-and-multi-review/11150-home-report-replaced-before-delivery.md)
