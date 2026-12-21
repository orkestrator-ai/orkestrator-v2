# Codex reports different creation and update seconds before the first turn

- **ID:** 10428
- **Status:** open
- **Date observed:** 2026-12-21
- **Test:** `live thread history > thread/read(includeTurns) answers an unmaterialized thread with no turns`
- **File:** `bridges/codex-bridge/src/app-server/live-contract.test.ts:603`
- **Base:** `689ae27c2059fe5664834304fe7c064b526186fb` on `sdk-interface-updates-bfbfb302342f-r1`

On macOS arm64 with Codex 0.179.0, `RUN_LIVE_CODEX_APP_SERVER=1 CODEX_PROTOCOL_BINARY=$PWD/output/upgrade/codex mise run test:logged -- --name codex-contract -- bun test --cwd bridges/codex-bridge src/app-server/live-contract.test.ts --parallel=1` reported 15 passed, 3 skipped and 1 failed in 6.71 s. The case took 372.09 ms. The empty turn list and blank preview checks passed. The metadata read returned updatedAt 1797811807 and createdAt 1797811806.

The isolated rerun with the same file and one worker (`--name codex-contract2`) exited 0 in 7.4 s. A second boundary during startup could account for the difference. The current server returns an empty turn list directly. Retain the stricter metadata requirement for the older fallback until the timing has been reproduced and its recovery implications verified.
