# Portable worker smoke: the kill misses the activation lock under load

- **ID:** 10466
- **Status:** open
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
window. Not reproduced deliberately yet.
