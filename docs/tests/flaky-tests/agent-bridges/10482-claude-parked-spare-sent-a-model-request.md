# Claude first-turn probe: a parked spare sent a model request

- **ID:** 10482
- **Status:** open
- **Test:** `a parked spare calls no model, keeps a session id and refuses a resume`
- **File:** `bridges/claude-bridge/src/services/claude-first-turn.live.test.ts`

## Observation (2026-12-22)

macOS arm64, merge base `222101322`. The branch changes nothing under
`bridges/` or `packages/`.

`mise run test:logged -- --name full-tests -- mise run test:full` failed the
case after 6,376 ms in the contention-sensitive bridges group (1,042 pass,
1 fail, 5 skip across 46 files). One SDK variant's requests while parked were
`["POST /v1/messages"]` where none is expected. The same command had passed
this file an hour earlier on the same host.

`mise run test:files -- bridges/claude-bridge/src/services/claude-first-turn.live.test.ts`
then passed alone: 6 pass, 8.5 s.

## Hypothesis

None established. The probe talks to a local scripted model, so no paid call
was made. Either the CLI really sent a request while it was parked, which would
be a product finding, or the probe counted a request from after the prompt as
parked. The report does not record when the request arrived; that is the first
thing to capture. [10054](10054-claude-first-turn-probe-no-model-request.md)
is the same test with a different failure (no request at all).
