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
#
#   worker-release-tags.sh promote release|beta|latest
#     Reads IMAGE, VERSION and DIGEST. Moves the moving tag to this release
#     unless a newer version in the same channel (every release for
#     `release`, beta and stable for `beta`, stable only for `latest`) is
#     already published. `ork-worker update` reads the tag of its machine's
#     update channel: Unstable, Beta and Stable in that order (Beta compares
#     all three). A newer Git tag whose worker never reached the registry does not hold promotion
#     back. Run it only while holding the channel's promotion lock.
set -euo pipefail

# Release versions from the repository's tags that sort above $1, newest
# first. Numeric components, then alpha < beta < stable, with a bare
# prerelease before its numbered successors. Ignore manual builds and test tags.
newer_versions() {
  git tag --list | jq -Rrs --arg version "$1" --arg channel "$2" '
    def key: split("-") as $parts | ($parts[1] // "stable" | split(".")) as $suffix |
      [($parts[0] | split(".") | map(tonumber)), $suffix[0], ($suffix[1] // "-1" | tonumber)];
    split("\n") | map(ltrimstr("v") |
      select(test("^[0-9]+[.][0-9]+[.][0-9]+(-(alpha|beta)([.][0-9]+)?)?$")) |
      select($channel == "release" or (contains("-") | not) or
        ($channel == "beta" and contains("-beta")))) | unique |
      map(select(key > ($version | key))) | sort_by(key) | reverse | .[]'
}

# The digest a published tag names, nothing when the registry has no such
# tag, and a failure for any other error so an outage never looks like "absent".
published_digest() {
  local out
  if out=$(docker buildx imagetools inspect "$IMAGE:$1" --format '{{json .Manifest}}' 2>&1); then
    jq -er '.digest' <<<"$out"
  elif grep -qiE 'not found|manifest unknown' <<<"$out"; then
    return 0
  else
    echo "Could not read $IMAGE:$1 from the registry." >&2
    return 1
  fi
}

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
  promote)
    channel=${2:-}
    case $channel in
      release) tag=release ;;
      beta) tag=beta ;;
      latest) tag=latest ;;
      *) echo "usage: worker-release-tags.sh promote release|beta|latest" >&2; exit 2 ;;
    esac
    # IMAGE, VERSION and DIGEST come from the workflow job's environment.
    : "${IMAGE:?}" "${VERSION:?}" "${DIGEST:?}"
    [[ $DIGEST =~ ^sha256:[a-f0-9]{64}$ ]] || { echo "Invalid digest" >&2; exit 1; }
    [[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-(beta|alpha)(\.[0-9]+)?)?$ ]] || {
      echo "Invalid version" >&2
      exit 1
    }
    if [[ $channel == latest && $VERSION == *-* ]]; then
      echo "Leaving latest alone: $VERSION is a prerelease."
      exit 0
    fi
    if [[ $channel == beta && $VERSION == *-alpha* ]]; then
      echo "Leaving beta alone: $VERSION is an alpha."
      exit 0
    fi
    candidates=$(newer_versions "$VERSION" "$channel")
    while read -r newer; do
      [[ -n $newer ]] || continue
      found=$(published_digest "$newer")
      if [[ -n $found ]]; then
        echo "Leaving $tag alone: the newer worker $newer is already published."
        exit 0
      fi
      echo "Skipping $newer: no worker was published for it."
    done <<<"$candidates"
    # This release's own version tag must already point at the digest.
    own=$(published_digest "$VERSION")
    if [[ $own != "$DIGEST" ]]; then
      echo "$IMAGE:$VERSION does not name $DIGEST." >&2
      exit 1
    fi
    docker buildx imagetools create --tag "$IMAGE:$tag" "$IMAGE@$DIGEST"
    ;;
  *)
    echo "usage: worker-release-tags.sh version|newest-stable|newest-release|promote" >&2
    exit 2
    ;;
esac
