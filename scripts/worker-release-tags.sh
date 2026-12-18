#!/usr/bin/env bash
# Tag selection for .github/workflows/publish-worker.yml, kept here so
# tests/unit/publish-container-workflow.test.ts can run it.
#
#   worker-release-tags.sh version
#     Reads GITHUB_EVENT_NAME, GITHUB_REF_NAME and GITHUB_SHA. Prints the
#     release version for a release tag, nothing for a manual run or an exact
#     `worker-test-<full sha>` tag, and fails for anything else or when a
#     package manifest in the working directory names another version.
#
#   worker-release-tags.sh newest-release
#     Includes prereleases for the portable worker installer.
#
#   worker-release-tags.sh newest-stable
#     Prints the highest stable release version among the repository's tags
#     (`1.2.3` or `v1.2.3`), or nothing when there is none.
set -euo pipefail

case ${1:-} in
  version)
    if [[ $GITHUB_EVENT_NAME == workflow_dispatch ]]; then exit 0; fi
    # Allow an explicit pre-merge build without giving it a release tag.
    if [[ $GITHUB_REF_NAME == worker-test-* ]]; then
      if [[ $GITHUB_REF_NAME != "worker-test-$GITHUB_SHA" || ! $GITHUB_SHA =~ ^[a-f0-9]{40}$ ]]; then
        echo "A worker test tag must name its full commit" >&2
        exit 1
      fi
      exit 0
    fi
    version=${GITHUB_REF_NAME#v}
    if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-(beta|alpha)(\.[0-9]+)?)?$ ]]; then
      echo "Invalid worker release tag" >&2
      exit 1
    fi
    for manifest in package.json packages/cli/package.json; do
      if ! jq -e --arg version "$version" '.version == $version' "$manifest" >/dev/null; then
        echo "$manifest does not name version $version" >&2
        exit 1
      fi
    done
    echo "$version"
    ;;
  newest-release)
    # Numeric components, then alpha < beta < stable, with a bare prerelease
    # before its numbered successors. Ignore manual builds and test tags.
    git tag --list | jq -Rrs '
      split("\n") | map(ltrimstr("v") |
        select(test("^[0-9]+[.][0-9]+[.][0-9]+(-(alpha|beta)([.][0-9]+)?)?$"))) |
      max_by(split("-") as $parts | ($parts[1] // "stable" | split(".")) as $suffix |
        [($parts[0] | split(".") | map(tonumber)), $suffix[0], ($suffix[1] // "-1" | tonumber)])
      // empty'
    ;;
  newest-stable)
    git tag --list | sed -nE 's/^v?([0-9]+\.[0-9]+\.[0-9]+)$/\1/p' | sort -t. -k1,1n -k2,2n -k3,3n |
      tail -n 1
    ;;
  *)
    echo "usage: worker-release-tags.sh version|newest-stable|newest-release" >&2
    exit 2
    ;;
esac
