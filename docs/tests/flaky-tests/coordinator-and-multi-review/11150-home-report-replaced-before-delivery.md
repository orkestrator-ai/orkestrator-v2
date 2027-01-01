# Home report dropped because the test replaced the home conversation before delivery

- **ID:** 11150
- **Status:** resolved
- **Date observed:** 2027-01-01
- **Base commit:** `30259eb0c`, on pull request #3212, whose diff touches neither the test, its helper nor the home report code
- **Test:** `a report Orkestrator will never accept leaves the leaf outbox; a transient failure stays queued`
- **File:** `apps/backend/src/core/commands/registry-home-updates.test.ts`
- **Original command:** GitHub Actions run 53190843175, job `Tests (backend)`
- **Worker configuration:** the job's parallel backend suite
- **Failure:** line 91 expected the home conversation to have received `["Working"]` and got `[]`, after 592 ms.
- **Isolated rerun:** the job's own rerun of the file alone passed (3.3 s, "PASSED ALONE").

## Resolution (2027-01-01)

- **Root cause:** the test, not the product. Collecting a report only puts it in
  the home inbox; the mail drain, woken in the background, delivers it. The test
  then gave every home conversation a new mailbox identity and called
  `deliver()` only at the end. Two things raced: the background drain, and the
  mailbox sync that `AgentMailService` runs 250 ms after a coordinator change,
  which copies the new identity onto the inbox. When the sync came first, the
  waiting report was still addressed to the old identity, so
  `beginAgentMailInject` refused to claim it and no later drain could deliver it.
- **Why the product is right:** a report answers the conversation that delegated
  the work. Its successor never sent the request, does not list the task and
  cannot answer its question, so a waiting report is dropped, not handed over
  ([agent-messaging.md](../../../architecture/agent-messaging.md#delegated-work-in-orkestrator)).
- **Fix:** the test delivers the first report, and checks that it arrived, before
  it replaces the conversation. No assertion was removed and no wait was
  added. Two new tests in the same file replace the home main for real (closed,
  and kept as a side agent) while a report waits, and check that neither
  conversation receives it and that the old inbox keeps it as `undeliverable`.
  Review then added the same two cases for a waiting question, which also check
  that the new main cannot answer it, and ended the home turn in the fixed test
  so that a wrongly accepted later report would be delivered and seen. The runs
  below predate those additions.
- **Reproduced:** yes, by holding back the command node's
  `listPendingAgentMailInjects`, the drain's first read of the queue, in
  temporary copies of the old test:

  | Condition | Old test |
  | --- | --- |
  | Drain held until the identity changed and the mailboxes synced | failed 20 of 20, `[]` at the recorded assertion; the report stayed `pending-inject` under the old identity |
  | Drain held until the identity changed, no sync yet | passed 20 of 20 |
  | Drain held, mailboxes synced, identity not changed | passed 20 of 20 |
  | Every drain 300 ms late, nothing else touched | failed 10 of 10 |

  The fixed test passed 10 of 10 with every drain 300 ms late.
- **Not reproduced by load alone:** the old test passed 40 of 40 under
  `scripts/test-under-contention.ts` with 8 burners.
- **Still proves its point:** keeping a refused report in the outbox, and dropping
  a report on a transient failure, each fail the fixed test. Letting a waiting
  report move to the new main fails both tests of a waiting progress report.
- **Stress:** the fixed file under `bun scripts/test-under-contention.ts -- bun test <file> --rerun-each=20`
  (one core shared with 6 burners) passed 20 of 20, 360 tests in all.
