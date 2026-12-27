# Slow links: detection with a changing delay, and coming back to the app

## Task analysis

Analysed 2026-12-27 against `main` at `4db8bb8c3`. Found while measuring slow
links again for ork-1176
([figures](../../development/remote-bandwidth.md#slow-links-measured-again-2026-12-27)).

### Tasks

1. **Notice a slow link whose delay varies.** Status: open.
2. **Show an opened chat sooner after the page is loaded again on a slow link.** Status: open.

### 1. Notice a slow link whose delay varies

**Problem.** On a slow link with a varying delay the app sometimes behaves as on
a fast one and fetches code ahead of use, which holds up what the person asked for.

**Context.** `apps/web/src/lib/link-quality.ts` calls a link slow when the best of
its last 8 round trips is 300 ms or more, or the best of its last 4 downloads over
48 KiB is 700 kbit/s or less
([Slow-link behaviour](../../development/remote-bandwidth.md#slow-link-behaviour)).

**Investigation.** Link: 400 kbit/s, 150 ms each way varying by 100 ms, 2 % loss,
HTTP/1.1. Two of three starts fetched 60 and 54 files instead of 29. Two of three
later page loads fetched 57 and 34 files instead of 10, and a chat opened then
showed its text 15.6 and 15.8 s after loading, against 7.5 s at `6b0d58cc3`. Over
HTTP/2 on the same varying link one of three starts did it (59 files) and no page
load. None of six visits on the fixed link did. The best of eight round trips on this
link is easily under 300 ms, which would explain it, but the app's own judgement
was not read. Why the throughput rule did not catch a 400 kbit/s link was not
found out either; start there. Reproduce with `slow-link-live.spec.ts` and
`ORKESTRATOR_AGENT_TEST_SLOW_LINK_CELLS=lossy`
([how to run it](../../development/agent-testing.md#a-session-over-a-slow-link-loopback-model)).

**Decisions.**

- **How should a varying link be judged?**
  - **Fix the throughput rule for these downloads first (recommended).**
    - Pros: 400 kbit/s is far under its threshold, so it should decide alone; no
      new risk that a busy backend looks like a slow link.
    - Cons: needs the cause found first.
  - **Use a low percentile of more round trips instead of the best one.**
    - Pros: one lucky answer no longer decides.
    - Cons: a busy backend adds time to most answers and would look slow.
  - **Lower the round-trip threshold.**
    - Pros: one number.
    - Cons: calls steady links of 200 ms slow, which are not.

### 2. Show an opened chat sooner after the page is loaded again on a slow link

**Problem.** A phone that discarded the page loads it again. Opening a chat then
takes much longer than switching to it: 4.6 to 4.8 s from the tap over HTTP/1.1
and 0.5 to 1.9 s over HTTP/2, against 0.1 to 0.2 s for switching.

**Context.** The app's files are kept, so little code is fetched. Whether to store
transcripts on the device waits on this task
([The three larger ideas](../../development/remote-bandwidth.md#the-three-larger-ideas)).

**Investigation.** Over HTTP/1.1 `open_environment` was sent only 3.4 to 3.7 s
after the tap: the start's 87 to 94 requests hold the six connections a browser
opens. Over HTTP/2 it was answered up to 1.3 s after the tap and the text showed
about 0.5 s later, while three project-screen files (46 KB: `shell-features`,
`ProjectSearchBar`, `RestartBackendDialog`) were being fetched. They are no longer
fetched ahead on a slow link, so the first session never kept them; before ork-1175
this step was about 1.0 s faster over HTTP/2.

**Decisions.**

- **What goes first?**
  - **Send the opening ahead of waiting start-up reads, and fetch those three files
    once the first session is quiet (recommended).**
    - Pros: addresses both measured waits; no content on the device.
    - Cons: start-up reads finish a little later; 46 KB more in the first session.
  - **Store recent transcripts on the device.**
    - Pros: text without waiting for the opening's answer.
    - Cons: conversation content on the device, and the code still has to arrive.
  - **Put more start-up reads into one request.**
    - Pros: fewer requests in the way on HTTP/1.1.
    - Cons: a batch answers as late as its slowest read; little gain on HTTP/2.

## Constraints and rationale

- Approvals, questions, completions, errors and streaming text are never delayed.
- Detection sends nothing of its own.
- Compare bytes and counts; times on a shared host are noisy.

## Needs verification

- Both on a real phone: the ork-1176 items on the
  [manual-test checklist](../manual-test/7568-manual-test-checklist.md).

## Related

- [Slow links measured again](../../development/remote-bandwidth.md#slow-links-measured-again-2026-12-27)
- [8373](8373-open-environment-agent-and-file-seeds.md), the opening's seeds
