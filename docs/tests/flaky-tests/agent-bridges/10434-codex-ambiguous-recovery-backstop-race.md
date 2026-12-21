# Codex coordinator questions: the ambiguous-dispatch backstop settled recovery before the test looked

- **ID:** 10434
- **Status:** resolved
- **Date observed:** 2026-12-21
- **Test:** `a follow-up still recovering settles its questions once recovery
  proves it absent`
  (`bridges/codex-bridge/src/app-server-runtime-coordinator-questions.test.ts`)
- **Observed in:** review validation of branch
  `dismiss-inline-questions-ff7d91a03b04-r1` at `2cd4ea6db`, base
  `689ae27c2059fe5664834304fe7c064b526186fb`. The branch's only change the
  bridge can see is a type-only widening of
  `NativeAgentAsyncQuestionResponse["state"]` in
  `packages/protocol/src/native-agent.ts`.
- **Original command:** `cd '.' && mise run test` (the bridges group ran beside
  the workspace group; the Codex bridge ran `test:bridge` with one Bun worker).
  The run took 1,408.7 s.
- **Failure:** `expect(registry.getThreadForSession(sessionId)?.phase).toBe("recovering")`
  received `"failed"` (56.4 ms), after two `dispatch.reconcile-failed` lines.
- **Isolated rerun:** the owning file passed alone, and passed when the
  backend reran it on the merge base.

## Resolution (2026-12-21)

- **Root cause:** the test starts its runtime with
  `ambiguousRecoveryTimeoutMs: 20`. Once the follow-up dispatch is ambiguous
  and its first reconciliation fails, `scheduleRecoveryBackstop` arms a 20 ms
  timer that restarts app-server and reconciles again. The test asserts the
  thread is still `recovering` only after the prompt call returns. A loaded
  runner that spends more than 20 ms between those points lets the backstop
  restart the child while the test's `thread/read` still refuses, so the
  second reconciliation settles the thread as `failed` before the assertion.
  The sibling test "a targeted answer recovered late from an ambiguous
  dispatch keeps its siblings after a rewind" has the same window.
- **Fix:** the tests hold the backstop's `restartNow` until they make
  `thread/read` readable (`holdBackstopRestart`), then release it. The
  backstop still fires and still restarts the child; only its timing is under
  the test's control. No product code, deadline or other assertion changed.
- **Reproduced:** yes. A temporary 100 ms sleep after the prompt call, before
  the phase assertion, made both `ran` and `absent` variants of the unchanged
  test fail with `Expected: "recovering"`, `Received: "failed"`; with the fix
  the same injection passed.
- **Stress:** `bun test --rerun-each` is not usable here (the file fails its
  second repetition at `HEAD` too, from state shared across reruns). Instead,
  20 separate whole-file runs from `bridges/codex-bridge` under
  `bun ../../scripts/test-under-contention.ts -- bun test ./src/app-server-runtime-coordinator-questions.test.ts --preload ../../tests/setup-node.ts`
  passed 20 of 20.
