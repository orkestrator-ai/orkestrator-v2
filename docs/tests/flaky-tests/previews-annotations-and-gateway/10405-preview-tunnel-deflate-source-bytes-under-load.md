# Preview tunnel deflate test: source byte counter short under aggregate load

- **ID:** 10405
- **Status:** resolved
- **Date observed:** 2026-12-20

Test: `tunnel per-frame deflate (network-bytes 3010) > a remote desktop's
text arrives deflated and byte-identical, credit on decoded bytes` in
`apps/desktop/tests/preview-tunnel-deflate.test.ts`.

No existing index entry matched this file; this records a new case, not a
counted recurrence.

## Observation

- **Branch:** `delegated-work-updates-873dcffb3a71-r1` (delegated project
  updates), base `5ecdef1c1`, tested working tree on top of `5dca9f319`. The
  branch does not change the preview tunnel or `apps/desktop/`.
- **Original command:** `mise run test:changed`, the affected-only run, on a
  host shared with other worktrees. The failure was in the workspace group
  (desktop `test:workspace`), which took 312.7 s.
- **Failure:** `expect(source).toBeGreaterThan(1024 * 1024 - 1)` at line
  162: Expected `> 1048575`, Received `1048396` (test duration 50.46 ms).
  The 1 MiB payload itself arrived intact (the earlier length and SHA-256
  assertions passed), so only the `tunnel.deflate_source_bytes` counter was
  179 bytes short when read.
- **Counts:** the workspace group failed with this one failure; every other
  group passed.

## Isolated rerun

The runner's own rerun of the owning file alone passed (415 ms): "PASSED
ALONE … likely a load flake".

## Assessment

Unconfirmed hypothesis: the counter is read as soon as the client has the
whole body, but the sending side may record the last frame's source bytes
after it writes that frame. On a loaded host the read can win, leaving the
final frame (here 179 bytes) uncounted. That would be a test-ordering gap,
not lost data, since the payload's hash matched.

## Next evidence

Rerun the file under `scripts/test-under-contention.ts` with `--rerun-each`,
and check whether the deflate counters are updated before or after the
frame is written. If after, wait for the counter (as the test already does
for `tunnel.deflate_sessions`) or record it before the write.

## Resolution (2026-12-22)

- **Root cause:** not the counter order suspected above; the counters are
  written before the frame is sent. The tunnel sends a data frame under
  `PREVIEW_TUNNEL_DEFLATE_MIN_BYTES` (512) uncompressed and does not count it.
  Under load a socket read can end the payload with such a short piece, here
  179 bytes, and the test assumed that every byte was compressed.
- **Fix:** the test records the uncompressed data frames, requires each to be
  under the minimum, and requires the compressed and uncompressed bytes to add
  up to the whole response. This is stricter than the old lower bound.
- **Reproduced:** yes — with the server's last read cut to 450 bytes, the test
  failed as recorded before the fix (expected more than 1,048,575, received
  1,048,385) and passed after it.
- **Stress:** `bun test --cwd apps/desktop --preload ../../tests/setup-node.ts --isolate --parallel=1 --only-failures ./tests/preview-tunnel-deflate.test.ts --rerun-each=20`
  passed 100 of 100, beside seven other owners' stress runs.
