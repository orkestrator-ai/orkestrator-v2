# Preview escape control loses its page while asking it to navigate

- **ID:** 10536
- **Status:** open
- **Date observed:** 2026-12-22
- **Test:** `credential isolation and resource escape > control: an unrestricted page reaches every sink and carries the cookie canary`
- **File:** `apps/backend/src/core/transcript-artifacts/preview-escape.test.ts:421`
- **Branch and base:** `network-access-block-204e4a932e76-r1` on `main` at `27af89592`.
- **Original command:** the preview escape and print files together with
  `bun test --parallel` in `apps/backend`, on a macOS arm64 host.
- **Failure:** `evaluate: Execution context was destroyed, most likely because
  of a navigation` (2,091 ms).
- **Suite counts:** 14 passed, 2 skipped (no container worker image), 1 failed.
- **Isolated rerun:** the file alone passed twice.
- **Not the branch's code:** this control opens a plain page without the preview
  worker, so nothing the branch changed runs in it.
- **Hypothesis (not reproduced):** the control's `page.evaluate` starts a navigation
  itself. When the navigation commits before the evaluate call has returned, Playwright
  rejects the call although the page did what was asked.
- **Next step:** start the navigation without waiting for that call's result
  and wait for the sink instead; reproduce first with
  `scripts/test-under-contention.ts`.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The hypothesis was measured on its own: a page asked by `evaluate` to navigate itself
rejected the call 0 of 210 times, and 0 of 538 with ten busy processes on its core.
The suggested change (start the navigation later) also gave 0 of 209, so it would
fix nothing that can be shown. The failure was on macOS. Needs a Mac.
