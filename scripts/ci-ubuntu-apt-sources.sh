#!/bin/bash
# Limits APT on a GitHub-hosted Ubuntu runner to Ubuntu's own package sources.
#
# The runner images also list third-party sources (Microsoft's, for one). APT
# fails a whole `update` when any listed source refuses a request, so a 429 or
# 403 from a source no job installs from stopped jobs before their tests. Run
# this before a workflow's first `apt-get update` or `playwright install
# --with-deps`: the setting is a configuration file, so it also covers the
# update Playwright runs by itself. It loosens nothing for Ubuntu's sources.
#
# Usage: bash scripts/ci-ubuntu-apt-sources.sh
# The optional argument replaces /etc/apt for the tests.

set -euo pipefail

# Package sources may change only on a disposable hosted runner, never on a
# developer's or a build machine.
if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_ENVIRONMENT:-}" != github-hosted ]]; then
  echo "ci-ubuntu-apt-sources: refusing to change package sources outside a GitHub-hosted runner" >&2
  exit 1
fi

apt_dir="${1:-/etc/apt}"
sources="$apt_dir/sources.list.d/ubuntu.sources"

# APT only warns about a missing source list and then updates nothing with exit
# 0, which would leave cached packages checked against stale lists.
if ! grep -qsE '^URIs:[[:space:]]*[^[:space:]]' "$sources"; then
  echo "::error title=Ubuntu package sources not found::$sources names no package source. The runner image may have moved it; update scripts/ci-ubuntu-apt-sources.sh."
  exit 1
fi

# "-" names no directory, so APT reads no other source file.
printf 'Dir::Etc::sourcelist "%s";\nDir::Etc::sourceparts "-";\n' "$sources" \
  | sudo tee "$apt_dir/apt.conf.d/99orkestrator-ci-ubuntu-sources" >/dev/null
echo "APT reads only $sources"
