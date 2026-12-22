# Portable worker smoke: the kill misses the activation lock under load

- **ID:** 10466
- **Status:** resolved
- **Test:** `lock_checks` ("Recovery took over the lock of a killed step")
- **File:** `docker/portable/smoke.sh`

## Observation (2026-12-22)

Linux arm64 portable worker, 18 cores, Docker 29.10.2 (rootless), base
`2dd4df2d8`. The branch adds `zip` and `python3` to the worker image and to
the smoke check's tool list; it does not touch `lock_checks` or
`worker-admin`.

`bash docker/portable/smoke.sh IMAGE`, run beside two other smoke runs and a
container running six test files, exited 1. Every other part passed. The lock
part printed:

```text
Error response from daemon: cannot kill container: <id> is not running
find: '/home/bun/worker/backend/.activation-lock': No such file or directory
The step was not killed inside the lock
```

The same command on the same image, run alone, passed in 94 s ("Recovery took
over the lock of a killed step in 2 s").

## Hypothesis

A race in the check, not in the product. `lock_checks` starts
`worker-admin activate one` detached, then waits for the lock directory with
`docker exec` and kills the container with a separate `docker kill`. When
either call is slow, the activation finishes and releases its lock first, so
the container has already exited and there is no abandoned lock to recover.
Holding the step inside the lock until the kill arrives would remove the
window. Not reproduced deliberately at the time.

## Resolution (2026-12-22)

- **Root cause:** a race in the check, as the hypothesis says. The step was
  still running when it was seen to hold the lock, so it could finish before
  `docker kill` arrived.
- **Fix:** #2976 (`eecab82e1`) loads a preload into the step that stops it at
  the moment it holds the lock. It waits there until it is killed.
- **Reproduced:** yes, on Linux x64 (16 cores, Docker 29.9.2) with a 3 s delay
  put before `docker kill`. The case from before #2976 (`6689e7dbd`) failed 3
  of 3 times with the output above. The current case passed 3 of 3 times with
  the same delay.

## Related gap: a broken recovery could pass (2026-12-22)

Not a flake of a correct image, but found in the same case. With the recovery
(`clearAbandonedActivationLock`) removed from the image, the full smoke test
still passed 2 of 3 times. The lock names its holder's PID, and the ordinary
lock code reclaims a lock whose PID is not alive. The step's PID differs from
container to container (6, 7 or 8 in 20 starts), so the next step sometimes
found the holder dead and never needed the recovery.

The case now makes the abandoned lock name PID 1, which every container has,
and fails if it cannot. With the recovery removed, the case alone then failed
24 of 24 times and the full smoke test failed once in one run, all at the first
`worker-admin restore` after the kill. With the recovery in place, the case
passed 12 of 12 times and the full smoke test passed once.
