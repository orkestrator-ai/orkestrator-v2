#!/usr/bin/env bash
set -euo pipefail

# The release this script runs: the newest Stable release when the site was last
# deployed. `mise run release:pin-installer` stamps it after each Stable release.
PINNED_RELEASE="2.44.0"

# Beta and Unstable users pick their own, as an npm tag or a version:
#   curl -fsSL https://orkestrator.dev/install.sh | ORKESTRATOR_INSTALL_VERSION=alpha bash
SPEC="${ORKESTRATOR_INSTALL_VERSION:-${PINNED_RELEASE}}"
PACKAGE="orkestrator@${SPEC}"

# The oldest Bun this script accepts, and the one it installs when the host has
# none or only older ones: the version `mise.toml` pins, and the SHA-256 of each archive that Bun release publishes (its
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

# The version the Bun at $1 reports, such as `1.5.0` or `1.5.1-canary.3`. Fails
# when it cannot be read.
bun_version() {
  local output pattern='^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}([-+][0-9A-Za-z.+-]+)?$'
  output="$("$1" --version </dev/null 2>/dev/null)" || return 1
  [[ "${output}" =~ ${pattern} ]] || return 1
  printf '%s\n' "${output}"
}

# The program the Bun at $1 runs as. What PATH finds can be a version manager's
# shim, which may choose another Bun in another directory; the program cannot.
# The empty config keeps a bunfig.toml in the caller's directory out of this.
bun_program() {
  local program
  program="$("$1" --config=/dev/null -e 'process.stdout.write(process.execPath)' \
    </dev/null 2>/dev/null)" || return 1
  case "${program}" in
    /*) printf '%s\n' "${program}" ;;
    *) return 1 ;;
  esac
}

# $1, or where it is when it is relative to the directory the script runs in.
absolute_path() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s\n' "${PWD%/}/$1" ;;
  esac
}

# Whether version $1 is $2 or newer. Compares numbers, so 1.10.0 is newer than
# 1.5.0, and counts a canary build by its version number.
version_at_least() {
  local IFS=. index
  local -a have need
  have=(${1%%[-+]*})
  need=(${2%%[-+]*})
  for index in 0 1 2; do
    if [ "${have[index]}" -gt "${need[index]}" ]; then return 0; fi
    if [ "${have[index]}" -lt "${need[index]}" ]; then return 1; fi
  done
}

# The data directory the CLI will use for the arguments in "$@": `--data-dir`,
# then ORKESTRATOR_DATA_DIR, then the platform default
# (apps/backend/src/data-dir.ts). As there, a value that is set but empty counts,
# and means the directory the script runs in.
data_directory() {
  local directory="${ORKESTRATOR_DATA_DIR-}" chosen="${ORKESTRATOR_DATA_DIR+yes}"
  while [ $# -gt 0 ]; do
    case "$1" in
      --data-dir)
        case "${2---}" in
          --*) ;; # The CLI refuses this one.
          *)
            directory="$2"
            chosen="yes"
            ;;
        esac
        break
        ;;
      --data-dir=*)
        directory="${1#--data-dir=}"
        chosen="yes"
        break
        ;;
    esac
    shift
  done
  if [ -z "${chosen}" ]; then
    case "$(uname -s)" in
      Darwin) directory="${HOME}/Library/Application Support/orkestrator-v2" ;;
      *)
        directory="${XDG_CONFIG_HOME-${HOME}/.config}"
        directory="${directory:+${directory}/}orkestrator-v2"
        ;;
    esac
  fi
  absolute_path "${directory}"
}

# Whether nobody but this user and root can change the file or directory at $1.
# A group counts as this user when it is the user's own, as Linux distributions
# with a umask of 002 set it up. With `sticky` as $2, a directory like /tmp will
# do: others can add to it, but not replace what is this user's.
only_ours() {
  local mode="" links="" uid="" gid="" rest=""
  read -r mode links uid gid rest <<<"$(LC_ALL=C ls -ldn "$1" 2>/dev/null)"
  if [ "${uid}" != "${EUID}" ] && [ "${uid}" != "0" ]; then return 1; fi
  if [ "${2:-}" = "sticky" ]; then
    case "${mode}" in
      d????????[tT]*) return 0 ;;
    esac
  fi
  case "${mode}" in
    ????????w*) return 1 ;; # Others can write.
    ?????w????+*) return 1 ;; # An access list names who else can.
    ?????w*) [ "$(id -un)" = "$(id -gn)" ] && [ "${gid}" = "$(id -g)" ] ;;
  esac
}

# Stops unless the directory $1, a path without symlinks, and every directory
# above it are `only_ours`. $2 goes to the check of $1 itself.
require_only_ours() {
  local directory="$1" allowed="${2:-}"
  while :; do
    only_ours "${directory}" "${allowed}" ||
      fail "Orkestrator's own Bun would go into $1, but other users of this machine can change ${directory}; nothing was set up. Correct its owner or permissions, choose another data directory, or install Bun ${PINNED_BUN} or newer yourself."
    if [ "${directory}" = "/" ]; then break; fi
    directory="${directory%/*}"
    directory="${directory:-/}"
    allowed="sticky"
  done
}

# Sets `private` to the directory for Orkestrator's own Bun, below the data
# directory $1. This script runs what it finds there, so it is created and used
# only where no other user could have put something.
private_bun_directory() {
  local existing="$1/backend/bun/${PINNED_BUN}" missing=""
  private="${existing}"
  while [ ! -d "${existing}" ]; do
    existing="${existing%/*}"
    existing="${existing:-/}"
  done
  missing="${private#"${existing}"}"
  existing="$(cd -P "${existing}" && pwd -P)" || fail "Could not open the data directory $1."
  require_only_ours "${existing}" sticky
  private="${existing%/}/${missing#/}"
  private="${private%/}"
  (
    umask go-w &&
      mkdir -p "${private%/bun/*}" &&
      mkdir -p -m 700 "${private%/*}" "${private}"
  ) || fail "Could not create ${private}."
  # Again, now that all of it exists.
  private="$(cd -P "${private}" && pwd -P)" || fail "Could not open the data directory $1."
  require_only_ours "${private}"
}

# Installs the pinned Bun as $1/bun from its release archive, refusing any
# archive whose SHA-256 is not the one stated above. Nothing reaches $1 unless it
# matched and reports the pinned version. $2 opens the line that announces it.
install_bun() {
  local directory="$1" reason="${2:-Bun was not found}" target expected archive actual unpacked staged version url
  target="$(bun_target)" || fail "Bun publishes no build for $(uname -s) $(uname -m)."
  expected="$(bun_sha256 "${target}")" || fail "No SHA-256 is stated for bun-${target}."
  command -v unzip >/dev/null 2>&1 || fail "unzip is required to install Bun."

  url="https://github.com/oven-sh/bun/releases/download/bun-v${PINNED_BUN}/bun-${target}.zip"
  archive="${WORK}/bun-${target}.zip"
  printf '%s; installing Bun %s (bun-%s) into %s.\n' \
    "${reason}" "${PINNED_BUN}" "${target}" "${directory}" >&2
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

  # The Bun on PATH, then the one in Bun's own directory; the first that is new
  # enough runs Orkestrator. `bun` is the program itself, `found` where it was.
  local bun_directory bun="" version="" found="" in_path=""
  local on_path installed candidate refused="" private=""
  bun_directory="$(absolute_path "${BUN_INSTALL:-${HOME}/.bun}/bin")"
  on_path="$(type -P bun 2>/dev/null || true)"
  if [ -n "${on_path}" ]; then on_path="$(absolute_path "${on_path}")"; fi
  installed="${bun_directory}/bun"
  if [ "${installed}" -ef "${on_path}" ] || [ "${installed}" = "${on_path}" ] ||
    { [ ! -e "${installed}" ] && [ ! -L "${installed}" ]; }; then
    installed="" # The same file, or none.
  fi
  for candidate in "${on_path}" "${installed}"; do
    if [ -z "${candidate}" ]; then continue; fi
    if ! version="$(bun_version "${candidate}")"; then
      refused="${refused:+${refused}; }the version of Bun at ${candidate} cannot be read"
    elif ! version_at_least "${version}" "${PINNED_BUN}"; then
      refused="${refused:+${refused}; }Bun ${version} at ${candidate} is too old"
    elif ! bun="$(bun_program "${candidate}")" || [ "$(bun_version "${bun}" || true)" != "${version}" ]; then
      bun=""
      refused="${refused:+${refused}; }the program behind Bun ${version} at ${candidate} cannot be found"
    else
      found="${candidate}"
      break
    fi
  done
  if [ -n "${refused}" ]; then
    printf 'Orkestrator needs Bun %s or newer: %s.\n' "${PINNED_BUN}" "${refused}" >&2
  fi

  if [ -n "${bun}" ]; then
    if [ -n "${refused}" ]; then
      printf 'Using Bun %s at %s instead.\n' "${version}" "${found}" >&2
    fi
  elif [ -z "${refused}" ]; then
    install_bun "${bun_directory}"
    ln -sf bun "${bun_directory}/bunx"
    printf 'Installed Bun %s. Add %s to PATH to run bun yourself.\n' "${PINNED_BUN}" "${bun_directory}" >&2
    bun="${bun_directory}/bun"
    found="${bun}"
    version="${PINNED_BUN}"
  else
    # Where the standalone service keeps a Bun of its own (`provisionBun`). The
    # service this CLI installs goes on running with it, so it has to outlive
    # this script.
    private="$(data_directory "$@")"
    private_bun_directory "${private}"
    bun="${private}/bun"
    version=""
    if [ -f "${bun}" ] && [ ! -L "${bun}" ] && only_ours "${bun}"; then
      version="$(bun_version "${bun}" || true)"
    fi
    if [ "${version}" = "${PINNED_BUN}" ]; then
      printf 'Your own Bun stays as it is; using Bun %s in %s.\n' "${version}" "${private}" >&2
    else
      install_bun "${private}" "Your own Bun stays as it is"
      version="${PINNED_BUN}"
    fi
  fi
  # So the CLI, and anything it starts by name, finds the same Bun. Not where
  # PATH has an older one: that keeps its place for the user's other programs,
  # and the CLI starts its own parts with the Bun that runs it.
  if [ -n "${found}" ] && [ "${found}" = "${on_path}" ]; then
    in_path="yes"
  elif [ -n "${found}" ] && [ -z "${on_path}" ]; then
    PATH="${bun_directory}:${PATH}"
    export PATH
    in_path="yes"
  fi

  # What the standalone service does for an update (`installRelease`): the first
  # install exists only to fetch the package. It resolves dependencies afresh,
  # so it runs no scripts and everything but the package is discarded. A frozen
  # install of the lockfile the release publishes then supplies the
  # dependencies. Each install has its own fresh cache.
  local fetch="${WORK}/fetch" release="${WORK}/release" package runtime entry needed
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

  # Bun installs a package whatever its `engines.bun` says. Prints the range when
  # the Bun in use does not fit it; a canary build counts by its version number.
  needed="$(
    cd "${fetch}" && "${bun}" -e '
      const { engines } = await Bun.file("node_modules/orkestrator/package.json").json();
      const range = engines?.bun;
      const version = Bun.version.replace(/[-+].*/, "");
      if (typeof range === "string" && !Bun.semver.satisfies(version, range)) console.log(range);
    ' </dev/null
  )" || fail "Could not read the package.json of ${PACKAGE}."
  if [ -n "${needed}" ]; then
    fail "${PACKAGE} needs Bun ${needed}, but the Bun in use is ${version} (${bun}); Orkestrator was not set up. Install a Bun that fits, or choose another release with ORKESTRATOR_INSTALL_VERSION."
  fi

  if [ -d "${runtime}" ]; then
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
    package="${release}/node_modules/orkestrator"
    rm -rf "${fetch}" "${release}/.cache"
  elif [ -n "${in_path}" ]; then
    # A release older than the published lockfile runs as it always did.
    rm -rf "${WORK}"
    trap - EXIT
    exec "${bun}" x "${PACKAGE}" "$@"
  else
    # `bun x` would obey the `#!/usr/bin/env bun` of the CLI and start it with
    # the Bun in PATH that was just refused, so the fetched package runs as it is.
    rm -rf "${fetch}/.cache"
  fi
  entry="${package}/bin/orkestrator.js"
  [ -f "${entry}" ] || fail "${PACKAGE} has no bin/orkestrator.js."

  # The CLI takes over this process, keeping its signals and terminal.
  trap - EXIT
  remove_after_exit "$$" "${WORK}"
  exec "${bun}" "${entry}" "$@"
}

main "$@"
