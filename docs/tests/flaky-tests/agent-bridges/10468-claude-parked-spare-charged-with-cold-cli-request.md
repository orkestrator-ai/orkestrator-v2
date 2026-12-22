# Claude first-turn probe: a parked spare was charged with the closed CLI's request

- **ID:** 10468
- **Status:** resolved
- **Date observed:** 2026-12-21
- **Test:** `a parked spare calls no model, keeps a session id and refuses a resume`
- **File:** `bridges/claude-bridge/src/services/claude-first-turn.live.test.ts`
- **Failure:** `parkedRequests` was expected to be empty and held
  `POST /v1/messages`.
- **Original command:** the CI `Tests (root-bridges)` shard, runs 50844816598,
  50861656486, 50877815677, 50916228227 and 50921651507. The file passed when
  rerun alone each time.
- **Not [10054](10054-claude-first-turn-probe-no-model-request.md):** same
  test, but there a bridge sent no request at all.

## Resolution (2026-12-22)

- **Root cause:** the probe counted every request its endpoint received while
  a spare was parked. The cold CLI closed just before it still had its session
  title request in flight, and under load that arrived in the parked window. In
  a traced run on base `2dd4df2d8`, five of six probes failed and all five late
  requests carried the cold CLI's session id; the parked spare sent none. It is a
  test problem, and no product code parks a session.
- **Fix:** each CLI has a base URL of its own, so a request counts against the
  CLI that sent it. A request outside every such URL still counts against the
  spare. The new test `a spare that calls the model is reported, and a closed
  CLI's late call is not` sends one request to the parked spare's URL and one
  to the closed CLI's, on different paths, before the real parked snapshot, and
  expects only the spare's. It fails when that snapshot is empty, is taken
  after the claim, or credits the other CLI.
- **Reproduced:** yes — with three CPU burners on four cores, 9 of 12 probe
  runs on the base saw the request.
- **Stress:** the whole file passed 12 of 12 under the same contention, seven
  tests each time. Everything ran against a loopback endpoint with a fake key.
