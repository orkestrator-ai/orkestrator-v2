#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
image=${1:?usage: bash docker/portable/build.sh IMAGE [ARCHIVE] or --context DIRECTORY}
# Do not send a worktree or the developer's Bun cache to the Docker daemon.
context=$(mktemp -d)
trap 'rm -rf -- "$context"' EXIT
bun run --cwd packages/cli build
cp docker/portable/{Dockerfile,install-playwright.sh,start,worker-seed,worker-admin,worker-helper,worker-login,worker-pair,worker-probe,preflight,seccomp.jq} "$context/"
# The ork-worker command that `ork-worker update` installs on the Docker host
# comes from the same verified image as everything else.
sed -n "/<<'WORKER'\$/,/^WORKER\$/p" apps/web-public/public/worker.sh | sed '1d;$d' > "$context/ork-worker"
cp docker/{verify-playwright.cjs,starship.toml,container-git-aliases.zsh,container-zshrc.zsh} "$context/"
mkdir "$context/cli"
cp -R packages/cli/{bin,dist,resources,package.json} "$context/cli/"
# A checkout made under umask 077 has owner-only files, which the image's bun user
# could not read. Give the context the modes of an ordinary checkout.
umask 022
chmod -R u=rwX,go=rX "$context"
# Buildx on the native GitHub runners needs the same minimal path context.
if [[ $image == --context ]]; then
  mkdir -p "${2:?missing destination directory}"
  cp -R "$context/." "$2/"
  exit 0
fi
# Optional portable build input for a target that has only Docker. No host
# binaries or credentials. Docker chooses the target's Linux architecture.
if [[ -n ${2:-} ]]; then
  COPYFILE_DISABLE=1 tar -C "$context" -czf "$2" .
  docker build --tag "$image" - < "$2"
else
  docker build --tag "$image" "$context"
fi
