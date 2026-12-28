#!/bin/sh
# Run the portable worker tests where sh is dash and ShellCheck is installed, as
# on CI, for a host that lacks either. Run from the repository root. It needs
# Docker, and network for the Debian packages. Arguments go to `bun test`.
set -eu
# The image that docker/Dockerfile pins, so there is no second version to keep.
image=$(awk '$1 == "FROM" { print $2; exit }' docker/Dockerfile)
# With CI set, a missing dash or ShellCheck fails instead of skipping.
exec docker run --rm --init --entrypoint sh -e CI=true -v "$PWD:/repo:ro" -w /repo \
  ${ORK_SESSION:+--label "orkestrator.agent-session=$ORK_SESSION"} "$image" -c '
  { apt-get update && apt-get install -y --no-install-recommends jq perl procps shellcheck; } >/tmp/apt 2>&1 ||
    { cat /tmp/apt; exit 1; }
  exec bun test ./tests/unit/portable-worker*.integration.test.ts "$@"
' sh "$@"
