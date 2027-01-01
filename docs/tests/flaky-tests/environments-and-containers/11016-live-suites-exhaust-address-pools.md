# Live firewall suites use up Docker's address ranges together

- **ID:** 11016
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `DNS rotation > rotated addresses are added, carried ones stay open until they expire, and nothing unlisted ever opens`
- **File:** `apps/backend/tests/container-live-egress-conditions.test.ts`
- **Base commit:** `f6c3deff87`

The pipeline's Test step for the change that resolves
[9833](9833-egress-worker-restart-dns-timeout.md) ran this command on Docker
Desktop (macOS arm64):
`bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./tests/container-live-firewall.test.ts ./tests/container-live-egress-conditions.test.ts --parallel=1`.
The case failed after 142 ms, while creating its network:
`ContainerLifecycleError:resource-exhausted: Docker has no free address range for another environment network.`
The other five cases that ran passed. The same suite had failed the same way
once before on that branch while other suites ran, and passed when run alone.

## Resolution (2026-12-31)

- **Root cause:** each case creates an environment network of its own, and the
  suites removed them only in `afterAll`. The egress name check suite ran at
  the same time (20:36:49 to 20:38:57; the failing command 20:37:40 to
  20:38:52), and by its end held up to ten networks. That branch had added
  four of its ten cases. Docker's default pools hold 31 networks, the default
  bridge included; networks older than this run held 19 of them, so at most 12
  were free for both suites.
- **Fix:** the live firewall, egress condition and egress name check suites
  remove their labelled resources after every case, so each holds one case's
  network at a time. `afterAll` still checks that nothing is left.
- **Reproduced:** no. Filling the pools on purpose would have failed other
  work on the shared daemon. The numbers above come from the run's own times,
  the suites' code and the list of networks right after the run; the networks
  in use at the moment of the failure were not recorded.
- **Stress:** not run when this was written; the pipeline's Test step runs both
  suites again on the fixed commit.
- **Not fixed here:** a daemon whose ranges are all taken by other work still
  fails these suites. Use a
  [disposable daemon](../../../development/container-qualification.md#disposable-docker-daemon)
  there; never remove networks another run created.
