#!/bin/bash
# Builds the component fixture (e2e/fixture) once for a mobile shell CI job
# (.github/workflows/ci.yml, "Build component fixture"). The job's three
# component checks preview this build with ORKESTRATOR_E2E_FIXTURE_SERVER=
# prebuilt, and global setup checks the served entry page against the digest
# written here (docs/development/testing-guide.md, "The fixture server").
#
# Writes `directory` and `digest` to $GITHUB_OUTPUT only after the build has
# completed, so a failed or interrupted build publishes nothing.

set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP must name the private temporary directory of the job}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT must name the step output file}"

repository="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir=$(mktemp -d "$RUNNER_TEMP/component-fixture.XXXXXXXX")
export ORKESTRATOR_E2E_FIXTURE_OUT_DIR="$dir"
# React's development build, which the fixtures' retry paths need.
NODE_ENV=development bun run --cwd "$repository/apps/web" \
  vite build ../../e2e/fixture --config vite.fixture.config.ts
test -s "$dir/index.html"
# Distinguish even two byte-identical builds of the same revision.
printf '\n<!-- fixture %s -->\n' "${dir##*/}" >> "$dir/index.html"
find "$dir" -type f -exec chmod a-w {} +
if command -v sha256sum >/dev/null; then
  digest=$(sha256sum "$dir/index.html")
else
  digest=$(shasum -a 256 "$dir/index.html")
fi
{
  echo "directory=$dir"
  echo "digest=${digest%% *}"
} >> "$GITHUB_OUTPUT"
