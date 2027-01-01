#!/usr/bin/env bash
# Run the private-origin browser specs (`mise run test:preview:browser`) with the
# Chromium, Firefox and WebKit builds the pinned Playwright needs.
#
# A set PLAYWRIGHT_BROWSERS_PATH names browsers the caller prepared, so nothing
# is installed then. The private WebKit directory goes to this run only.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [[ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ]]; then
  # --no-remove keeps builds that worktrees on another Playwright version use.
  bunx playwright install --no-remove --no-progress chromium firefox webkit
  # Playwright's WebKit is an Ubuntu build. A distribution without apt (Arch)
  # lacks its libraries, and `playwright install-deps` cannot add them.
  if [[ "$(uname -sm)" == "Linux x86_64" ]] && ! command -v apt-get >/dev/null; then
    PLAYWRIGHT_BROWSERS_PATH="$(bun scripts/playwright-webkit-host-libs.ts --print-path)"
    export PLAYWRIGHT_BROWSERS_PATH
  fi
fi

exec bunx playwright test --config e2e/preview/playwright.preview.config.ts "$@"
