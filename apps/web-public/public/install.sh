#!/usr/bin/env bash
set -euo pipefail

# The release this script runs: the newest Stable release when the site was last
# deployed. `mise run release:pin-installer` stamps it after each Stable release.
PINNED_RELEASE="2.40.0"

# Beta and Unstable users pick their own, as an npm tag or a version:
#   curl -fsSL https://orkestrator.dev/install.sh | ORKESTRATOR_INSTALL_VERSION=alpha bash
SPEC="${ORKESTRATOR_INSTALL_VERSION:-${PINNED_RELEASE}}"
PACKAGE="orkestrator@${SPEC}"

# The Bun this script installs when the host has none: the version `mise.toml`
# pins, and the SHA-256 of each archive that Bun release publishes (its
# SHASUMS256.txt). tests/unit/version-drift.test.ts keeps them in step with
# mise.toml and scripts/download-bun.sh.
PINNED_BUN="1.5.0"
BUN_SHA256_DARWIN_AARCH64="f194c2c97c18cf3b1e55b5be86bcc6f31d8fb614e196da266986df44027e6e67"
BUN_SHA256_DARWIN_X64="02fc11bf84ae4fc0ff8b63e744f4e25599a277109e144f65b0e2f491bc9e29d5"
BUN_SHA256_DARWIN_X64_BASELINE="4a680c67c2534ead464546ef32f541a74de6559790ff9876e029e937d0dfc4ec"
BUN_SHA256_LINUX_AARCH64="24f0230bcb70747cf48920197a22ba4e057d67636381a3a764b6a77f7062f159"
BUN_SHA256_LINUX_AARCH64_MUSL="b5f0ded586b0df8b01e6ed6747c7e34fe3deed2f3e2a5600c5c43172b2af2d43"
BUN_SHA256_LINUX_X64="a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e"
BUN_SHA256_LINUX_X64_BASELINE="95e57eecbe15d4570b0353bad0e9eee33656c8a4e533aee867781adbe2da701d"
BUN_SHA256_LINUX_X64_MUSL="f8fbc2b0bdb495733e70306a627e4ea86d82ae6d4193b7f0a1c941a7c33f7d71"
BUN_SHA256_LINUX_X64_MUSL_BASELINE="a68553da0160d45be95d8eca6d4a34320877edf6e5b81286d69080cd956bfa74"

# Everything below runs from `main` on the last line, so a download cut short
# runs nothing. Keep it to bash 3.2, the bash macOS ships.

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

# The archive Bun's own installer would choose for this host.
bun_target() {
  local target cpu
  case "$(uname -s) $(uname -m)" in
    "Darwin x86_64")
      target="darwin-x64"
      # A shell under Rosetta 2 reports x86_64 on Apple Silicon.
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = "1" ]; then
        target="darwin-aarch64"
      fi
      ;;
    "Darwin arm64" | "Darwin aarch64") target="darwin-aarch64" ;;
    "Linux aarch64" | "Linux arm64") target="linux-aarch64" ;;
    "Linux x86_64" | "Linux amd64") target="linux-x64" ;;
    *) return 1 ;;
  esac
  case "${target}" in
    linux-*)
      if [ -f /etc/alpine-release ]; then
        target="${target}-musl"
      fi
      ;;
  esac
  # Without AVX2 the default x64 build stops on an illegal instruction.
  case "${target}" in
    darwin-x64)
      cpu="$(sysctl -n machdep.cpu.features machdep.cpu.leaf7_features 2>/dev/null || true)"
      case "${cpu}" in
        *AVX2*) ;;
        *) target="${target}-baseline" ;;
      esac
      ;;
    linux-x64*)
      cpu=""
      if [ -r /proc/cpuinfo ]; then
        cpu="$(< /proc/cpuinfo)"
      fi
      case "${cpu}" in
        *avx2*) ;;
        *) target="${target}-baseline" ;;
      esac
      ;;
  esac
  printf '%s\n' "${target}"
}

bun_sha256() {
  case "$1" in
    darwin-aarch64) printf '%s\n' "${BUN_SHA256_DARWIN_AARCH64}" ;;
    darwin-x64) printf '%s\n' "${BUN_SHA256_DARWIN_X64}" ;;
    darwin-x64-baseline) printf '%s\n' "${BUN_SHA256_DARWIN_X64_BASELINE}" ;;
    linux-aarch64) printf '%s\n' "${BUN_SHA256_LINUX_AARCH64}" ;;
    linux-aarch64-musl) printf '%s\n' "${BUN_SHA256_LINUX_AARCH64_MUSL}" ;;
    linux-x64) printf '%s\n' "${BUN_SHA256_LINUX_X64}" ;;
    linux-x64-baseline) printf '%s\n' "${BUN_SHA256_LINUX_X64_BASELINE}" ;;
    linux-x64-musl) printf '%s\n' "${BUN_SHA256_LINUX_X64_MUSL}" ;;
    linux-x64-musl-baseline) printf '%s\n' "${BUN_SHA256_LINUX_X64_MUSL_BASELINE}" ;;
    *) return 1 ;;
  esac
}

sha256_of() {
  local output
  if command -v sha256sum >/dev/null 2>&1; then
    output="$(sha256sum "$1")"
  elif command -v shasum >/dev/null 2>&1; then
    output="$(shasum -a 256 "$1")"
  else
    return 1
  fi
  printf '%s\n' "${output%% *}"
}

# Installs the pinned Bun into $1 from its release archive, refusing any archive
# whose SHA-256 is not the one stated above. Nothing reaches $1 unless it matched
# and reports the pinned version.
install_bun() {
  local directory="$1" target expected archive actual unpacked staged version url
  target="$(bun_target)" || fail "Bun publishes no build for $(uname -s) $(uname -m)."
  expected="$(bun_sha256 "${target}")" || fail "No SHA-256 is stated for bun-${target}."
  command -v unzip >/dev/null 2>&1 || fail "unzip is required to install Bun."

  url="https://github.com/oven-sh/bun/releases/download/bun-v${PINNED_BUN}/bun-${target}.zip"
  archive="${WORK}/bun-${target}.zip"
  printf 'Bun was not found; installing Bun %s (bun-%s) into %s.\n' \
    "${PINNED_BUN}" "${target}" "${directory}" >&2
  curl -fsSL --proto '=https' --tlsv1.2 -o "${archive}" "${url}" ||
    fail "Could not download ${url}."
  actual="$(sha256_of "${archive}")" ||
    fail "sha256sum or shasum is required to check the Bun download."
  if [ "${actual}" != "${expected}" ]; then
    fail "The Bun download does not match its stated SHA-256 (expected ${expected}, got ${actual}); nothing was installed."
  fi

  unpacked="${WORK}/bun-archive"
  unzip -oq "${archive}" -d "${unpacked}"
  [ -f "${unpacked}/bun-${target}/bun" ] || fail "The Bun archive has no bun-${target}/bun."
  mkdir -p "${directory}"
  staged="${directory}/.bun-install.$$"
  cp "${unpacked}/bun-${target}/bun" "${staged}"
  chmod 755 "${staged}"
  version="$("${staged}" --version 2>/dev/null || true)"
  if [ "${version}" != "${PINNED_BUN}" ]; then
    rm -f "${staged}"
    fail "The downloaded Bun reports version '${version}', not ${PINNED_BUN}; nothing was installed."
  fi
  mv -f "${staged}" "${directory}/bun"
  ln -sf bun "${directory}/bunx"
  printf 'Installed Bun %s. Add %s to PATH to run bun yourself.\n' "${PINNED_BUN}" "${directory}" >&2
}

# Removes $2 once process $1 has exited. The CLI replaces this script's process,
# so nothing else is left to clean up after it.
remove_after_exit() {
  (
    trap '' HUP INT TERM
    while kill -0 "$1" 2>/dev/null; do
      sleep 1
    done
    rm -rf "$2"
  ) </dev/null >/dev/null 2>&1 &
}

main() {
  case "$(uname -s)" in
    Darwin | Linux) ;;
    *) fail "Orkestrator supports macOS and Linux only." ;;
  esac

  case "${SPEC}" in
    "" | [!A-Za-z0-9]* | *[!A-Za-z0-9._+-]*)
      fail "ORKESTRATOR_INSTALL_VERSION must be an npm tag or a version, not '${SPEC}'."
      ;;
  esac

  WORK="$(mktemp -d "${TMPDIR:-/tmp}/orkestrator-install.XXXXXX")"
  trap 'rm -rf "${WORK}"' EXIT

  local bun_directory="${BUN_INSTALL:-${HOME}/.bun}/bin" bun
  if bun="$(command -v bun 2>/dev/null)"; then
    :
  elif [ -x "${bun_directory}/bun" ]; then
    bun="${bun_directory}/bun"
  else
    install_bun "${bun_directory}"
    bun="${bun_directory}/bun"
  fi
  if [ "${bun}" = "${bun_directory}/bun" ]; then
    # So the CLI, and anything it starts by name, finds the same Bun.
    PATH="${bun_directory}:${PATH}"
    export PATH
  fi

  # What the standalone service does for an update (`installRelease`): the first
  # install exists only to fetch the package. It resolves dependencies afresh,
  # so it runs no scripts and everything but the package is discarded. A frozen
  # install of the lockfile the release publishes then supplies the
  # dependencies. Each install has its own fresh cache.
  local fetch="${WORK}/fetch" release="${WORK}/release" package runtime entry
  mkdir -p "${fetch}"
  printf '{"name":"orkestrator-install","private":true,"dependencies":{"orkestrator":"%s"}}\n' \
    "${SPEC}" >"${fetch}/package.json"
  printf 'Fetching %s…\n' "${PACKAGE}" >&2
  (
    cd "${fetch}"
    BUN_INSTALL_CACHE_DIR="${fetch}/.cache" "${bun}" install --production --linker=hoisted \
      --ignore-scripts --cache-dir "${fetch}/.cache" --no-progress
  ) >&2 || fail "Could not fetch ${PACKAGE}."
  package="${fetch}/node_modules/orkestrator"
  runtime="${package}/resources/release-runtime"
  [ -f "${package}/package.json" ] || fail "Fetching ${PACKAGE} produced no package."

  if [ ! -d "${runtime}" ]; then
    # A release older than the published lockfile runs as it always did.
    rm -rf "${WORK}"
    trap - EXIT
    exec "${bun}" x "${PACKAGE}" "$@"
  fi

  # `--frozen-lockfile` only freezes a lockfile that exists; without one Bun
  # would resolve afresh, so a runtime that lost it is refused.
  [ -f "${runtime}/bun.lock" ] || fail "${PACKAGE} publishes no bun.lock; refusing to resolve its dependencies afresh."
  mkdir -p "${release}"
  cp "${runtime}/package.json" "${runtime}/bun.lock" "${release}/"
  printf 'Installing the dependencies %s was published with…\n' "${PACKAGE}" >&2
  (
    cd "${release}"
    BUN_INSTALL_CACHE_DIR="${release}/.cache" "${bun}" install --frozen-lockfile \
      --cache-dir "${release}/.cache" --production --linker=hoisted --ignore-scripts --no-progress
  ) >&2 || fail "Could not install the locked dependencies of ${PACKAGE}."
  rm -rf "${package}/node_modules"
  mkdir -p "${release}/node_modules"
  mv "${package}" "${release}/node_modules/orkestrator"
  rm -rf "${fetch}" "${release}/.cache"
  entry="${release}/node_modules/orkestrator/bin/orkestrator.js"
  [ -f "${entry}" ] || fail "${PACKAGE} has no bin/orkestrator.js."

  # The CLI takes over this process, keeping its signals and terminal.
  trap - EXIT
  remove_after_exit "$$" "${WORK}"
  exec "${bun}" "${entry}" "$@"
}

main "$@"
