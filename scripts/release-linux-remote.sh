#!/usr/bin/env bash
# Runs on the Linux release builder, sent over SSH by release-linux-remote.ts
# (`bash -s -- <mode> <checkout> <commit> <version> [release-desktop build flags]`).
# Kept as one script so every mode shares the same environment.
set -euo pipefail
mode="$1"; checkout="$2"; commit="$3"; version="$4"; shift 4
# What cleanup acts on. Emptied first: the environment may have these names too.
partial="" lock="" lock_handed_over="" claim=""
# The checkout a builder gets for releases only (DEFAULT_LINUX_BUILDER_CHECKOUT
# in release-linux-builders.ts). It is the one path `build` may create; any
# other checkout is somebody's choice and must already exist.
# shellcheck disable=SC2088
release_checkout="~/release-builds/orkestrator-v2"
asked_checkout="$checkout"
# The checkout arrives unexpanded, so a leading ~ means this account's home.
# shellcheck disable=SC2088
case "$checkout" in "~") checkout="$HOME" ;; "~/"*) checkout="$HOME/${checkout#"~/"}" ;; esac
# Arch keeps shasum, which scripts/download-bun.sh needs, in core_perl; an SSH
# command's PATH does not include it.
export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH:/usr/bin/core_perl"
# GitHub over HTTPS with gh's credential, for this process tree only.
export GIT_CONFIG_COUNT=3
export GIT_CONFIG_KEY_0='url.https://github.com/.insteadOf' GIT_CONFIG_VALUE_0='git@github.com:'
export GIT_CONFIG_KEY_1='credential.https://github.com.helper' GIT_CONFIG_VALUE_1=''
export GIT_CONFIG_KEY_2='credential.https://github.com.helper' GIT_CONFIG_VALUE_2='!gh auth git-credential'
export GIT_TERMINAL_PROMPT=0
repository_url=https://github.com/orkestrator-ai/orkestrator-v2.git
host="$(uname -n)"
# How often follow checks for the result; tests shorten it.
poll="${ORKESTRATOR_RELEASE_POLL_SECONDS:-5}"
say() { printf '[%s] %s\n' "$host" "$*"; }
die() { say "$*" >&2; exit 1; }
# Exit codes release-linux-remote.ts tells apart while no build has started:
# this machine cannot build, a release build already holds the checkout, or
# another checkout or machine holds the claim on this version.
exit_not_ready=3
exit_busy=4
exit_claimed=5

# The checkout's top-level directory with symlinks resolved, or nothing when
# it is not the root of a Git working tree. A linked worktree (whose .git is a
# file) counts.
checkout_root() {
  local real top
  real="$(cd "$checkout" 2>/dev/null && pwd -P)" || return 0
  top="$(git -C "$real" rev-parse --show-toplevel 2>/dev/null)" || return 0
  [ "$top" = "$real" ] && printf '%s\n' "$real"
  return 0
}

# Each checkout has its own state directory, so two checkouts on one builder
# never share a log, a result or a lock.
state_for() {
  printf '%s/.cache/orkestrator-release/%s\n' "$HOME" "$(printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_')"
}

lock_holder() { readlink "$lock" 2>/dev/null || true; }
# Release the checkout lock only while this process still holds it: once the
# build has started it belongs to the build.
release_lock() {
  [ -z "$lock_handed_over" ] || return 0
  if [ -n "$lock" ] && [ "$(lock_holder)" = "pid:$$" ]; then rm -f "$lock"; fi
}

# One build of a version at a time, whichever computer or account starts it:
# before it builds, a checkout creates this ref on origin, which only one can,
# and the build deletes it once it has its result. The ref is neither a branch
# nor a tag, so it starts no workflow and no clone fetches it. Anyone can still
# read it, so its commit says only when the build started, never where.
claim_ref="refs/orkestrator/linux-release/$version"

# Git that gives up on a stalled connection, since the build waits for it.
claim_git() { git -c http.lowSpeedLimit=1 -c http.lowSpeedTime=30 "$@"; }

# The commit the claim's ref names on origin, or nothing when there is none.
claim_on_origin() {
  local line
  line="$(claim_git ls-remote origin "$claim_ref" 2>/dev/null)" || return 1
  printf '%s\n' "${line%%[[:space:]]*}"
}

# drop_claim <commit>: delete the claim if it is still that one. The detached
# build runs this too, so it uses only what is carried over to it below.
drop_claim() {
  local now
  for _ in 1 2 3; do
    if now="$(claim_on_origin)" && [ "$now" != "$1" ]; then return 0; fi
    claim_git push --quiet --no-verify --force-with-lease="$claim_ref:$1" origin ":$claim_ref" 2>/dev/null && return 0
    sleep "$poll"
  done
  echo "could not delete $claim_ref on origin; until it is gone, only this checkout can build $version again"
}

# Take the claim, or leave with the reason. What this checkout claimed is kept
# in $attempts/claim: a claim left by a build that died here is taken up again,
# which is safe because the checkout's lock is held.
take_claim() {
  local held new token
  held="$(claim_on_origin)" || die "could not ask origin whether another machine is building $version"
  if [ -n "$held" ] && [ "$held" = "$(cat "$attempts/claim" 2>/dev/null || true)" ]; then
    claim="$held"
    return 0
  fi
  if [ -z "$held" ]; then
    # Two builders can claim in the same second, and below each knows its own
    # claim by its commit, so the commits must differ. $RANDOM cannot promise
    # that: scripts started together can get the same numbers from it.
    token="$(od -An -N16 -tu4 /dev/urandom | tr -d '[:space:]')"
    [ -n "$token" ] || die "could not read random numbers for the claim on $version"
    new="$(GIT_AUTHOR_NAME=release GIT_AUTHOR_EMAIL=release@localhost \
      GIT_COMMITTER_NAME=release GIT_COMMITTER_EMAIL=release@localhost \
      git commit-tree "$commit^{tree}" -p "$commit" \
      -m "Linux release build since $(date -u +%Y-%m-%dT%H:%M:%SZ) ($token)")"
    printf '%s\n' "$new" >"$attempts/claim"
    # Set before the push: one whose answer is lost may have worked.
    claim="$new"
    if claim_git push --quiet --no-verify --force-with-lease="$claim_ref:" origin "$new:$claim_ref"; then return 0; fi
    held="$(claim_on_origin)" || die "could not claim $version on origin"
    [ "$held" != "$new" ] || return 0
    claim=""
    [ -n "$held" ] || die "could not claim $version on origin; can gh's account here write to the repository?"
  fi
  say "another machine or account claimed $version: $(git fetch --quiet origin "$claim_ref" 2>/dev/null && git log -1 --format=%s FETCH_HEAD || echo "start time unknown")" >&2
  say "the one that did has $held in ~/.cache/orkestrator-release/*/release-desktop-$version/claim" >&2
  say "no second one is started. If that machine died, building there again takes the claim up; once you know nothing is running there, \`git push origin :$claim_ref\` frees it" >&2
  exit "$exit_claimed"
}

cleanup() {
  # A clone this run did not finish, in a directory this run made.
  [ -z "$partial" ] || rm -rf "$partial"
  if [ -n "$claim" ] && [ -z "$lock_handed_over" ]; then drop_claim "$claim" || true; fi
  release_lock
}
trap cleanup EXIT
# A dropped connection hangs up on this shell; exit through the trap so the
# log follower and the lock are cleaned up. The build itself ignores hangups.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Take the checkout's lock: a symlink created atomically whose target names
# the holder. Nothing may check, change or build the checkout without it. A
# lock whose holder has died is moved aside, and only if it is still the same
# dead holder's.
acquire_lock() {
  local holder aside
  for _ in 1 2 3; do
    if ln -s "pid:$$" "$lock" 2>/dev/null; then return 0; fi
    holder="$(lock_holder)"
    [ -n "$holder" ] || continue
    if kill -0 "${holder#pid:}" 2>/dev/null; then
      say "another release build holds $checkout (pid ${holder#pid:}); follow it with attach, or wait for it to finish" >&2
      exit "$exit_busy"
    fi
    aside="$lock.stale.$$"
    mv "$lock" "$aside" 2>/dev/null || continue
    if [ "$(readlink "$aside" 2>/dev/null || true)" != "$holder" ]; then
      # Another start took the lock in between; give it back.
      mv "$aside" "$lock" 2>/dev/null || true
      die "another release start is taking the lock on $checkout; try again"
    fi
    rm -f "$aside"
    say "removed a stale lock left by pid ${holder#pid:}"
  done
  die "could not take the lock on $checkout ($lock)"
}

# Whether `build` may create the checkout: only the releases' own, and only
# where nothing is yet.
may_create_checkout() {
  [ "$asked_checkout" = "$release_checkout" ] && [ ! -e "$checkout" ] && [ ! -L "$checkout" ]
}

# What check found wrong. release-linux-remote.ts reads these lines as the
# reasons a machine was not used.
unfit() { say "not ready: $*"; ready=1; }

# need_tool <command> <Arch package> [version flag]: the command exists and
# starts; one whose libraries are missing is on PATH all the same.
need_tool() {
  local error
  if ! command -v "$1" >/dev/null 2>&1; then
    unfit "$1 is missing; install $2 (sudo pacman -S $2)"
  elif ! error="$("$1" "${3:---version}" 2>&1 >/dev/null </dev/null)"; then
    unfit "$1 does not start ($(printf '%s' "$error" | tail -n 1)); reinstall $2 or what it needs"
  else
    say "ok: $1"
  fi
}

# The Arch package that has a shared library.
library_package() {
  case "$1" in
    libcrypt.so.1) echo libxcrypt-compat ;;
    libz.so.1) echo zlib ;;
    libstdc++.so.* | libgcc_s.so.*) echo gcc-libs ;;
    libc.so.* | libm.so.* | libdl.so.* | librt.so.* | libpthread.so.*) echo glibc ;;
  esac
}

# The tools electron-builder downloads to package a Linux release, pinned as in
# the app-builder-lib this repository uses
# (tests/unit/release/release-linux-agreement.test.ts compares them).
fpm_release=fpm@2.1.4
fpm_x64=fpm-1.17.0-ruby-3.4.3-linux-amd64.7z
fpm_x64_sha=44b0ec6025c14ec137f56180e62675c0eae36233cdce53d0953d9c73ced8989f
fpm_arm64=fpm-1.17.0-ruby-3.4.3-linux-arm64v8.7z
fpm_arm64_sha=338b50cfa7f12d745a997d1a3d000bcd0410008050fa7d8c4476a78a61c0564e
appimage_release=appimage@1.0.3
appimage_file=appimage-tools-runtime-20251108.tar.gz
appimage_sha=84021a78ee214ae6fd33a2d62a92ba25542dd10bc86bf117a9b2d0bba44e7665
sevenzip_release=7zip@1.0.0
sevenzip_x64=7zip-linux-x64.tar.gz
sevenzip_x64_sha=d151bb44b2a9d9bfc52813ce4cac042916394a0ab8a56bd5d221a5dc9ef8d5d7
sevenzip_arm64=7zip-linux-arm64.tar.gz
sevenzip_arm64_sha=5aff5034206b78f8261249ceb922b5c7e04c9bdb733784d8f5b6df9732cf1f79

has_checksum() { [ -f "$2" ] && shasum -a 256 -c - >/dev/null 2>&1 <<<"$1  $2"; }

# unpack_tool <release> <file> <sha256> <name>: put one tool into $probe/<name>,
# from the archive an earlier build left in electron-builder's cache or from a
# download that goes away with $probe.
unpack_tool() {
  local cache="${ELECTRON_BUILDER_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/electron-builder}"
  local archive="$cache/$1/$2"
  if ! has_checksum "$3" "$archive"; then
    archive="$probe/$2"
    if ! curl -fsSL --retry 2 --connect-timeout 20 --max-time 90 -o "$archive" \
      "https://github.com/electron-userland/electron-builder-binaries/releases/download/$1/$2" 2>"$probe/log"; then
      unfit "cannot download the packaging tool $2: $(tail -n 1 "$probe/log")"
      return 1
    fi
    if ! has_checksum "$3" "$archive"; then
      unfit "the packaging tool $2 does not have its pinned checksum"
      return 1
    fi
  fi
  mkdir "$probe/$4"
  if ! bsdtar --no-same-owner -xf "$archive" -C "$probe/$4" 2>"$probe/log"; then
    unfit "cannot unpack the packaging tool $2: $(tail -n 1 "$probe/log")"
    return 1
  fi
}

# explain_tool <what> <binary> <its own libraries>: say why a tool that was
# just run failed, naming the package for each library it lacks.
explain_tool() {
  local library package missing
  missing="$({
    sed -n 's/.*error while loading shared libraries: \([^:]*\):.*/\1/p' "$probe/log"
    LD_LIBRARY_PATH="$3" ldd "$2" 2>/dev/null | awk '/not found/ { print $1 }'
  } | sort -u)"
  if [ -z "$missing" ]; then
    unfit "$1 does not work: $(tail -n 3 "$probe/log" | tr '\n' ' ')"
    return 0
  fi
  for library in $missing; do
    package="$(library_package "$library")"
    if [ -n "$package" ]; then
      unfit "$1 needs $library; install $package (sudo pacman -S $package)"
    else
      unfit "$1 needs $library; install the package \`pacman -F $library\` names"
    fi
  done
}

# Prove the packaging tools work by using them the way electron-builder does,
# on a file of a few bytes. Being installed is not enough: fpm brings its own
# Ruby, which starts only when the machine has the libraries it was built for.
# A subshell, so its temporary directory goes however it ends.
check_packaging() (
  ready=0
  probe="$(mktemp -d)"
  trap 'rm -rf "$probe"' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  case "$(uname -m)" in
    x86_64) fpm_file=$fpm_x64 fpm_sha=$fpm_x64_sha sevenzip_file=$sevenzip_x64 sevenzip_sha=$sevenzip_x64_sha arch=x64 ;;
    aarch64 | arm64) fpm_file=$fpm_arm64 fpm_sha=$fpm_arm64_sha sevenzip_file=$sevenzip_arm64 sevenzip_sha=$sevenzip_arm64_sha arch=arm64 ;;
    *) unfit "no packaging tools for $(uname -m)"; exit "$ready" ;;
  esac
  mkdir "$probe/files"
  echo probe >"$probe/files/probe"

  if unpack_tool "$fpm_release" "$fpm_file" "$fpm_sha" fpm; then
    if "$probe/fpm/fpm" -s dir --force -t pacman --pacman-compression xz -n probe -v 1 \
      -p "$probe/probe.pacman" "$probe/files/probe=/usr/share/probe" >"$probe/log" 2>&1; then
      say "ok: fpm makes a pacman package"
    else
      explain_tool "the pacman packaging (fpm's Ruby)" \
        "$(echo "$probe"/fpm/ruby-*/bin/ruby)" "$(echo "$probe"/fpm/ruby-*/lib)"
    fi
  fi
  if unpack_tool "$appimage_release" "$appimage_file" "$appimage_sha" appimage; then
    if "$probe/appimage/mksquashfs" "$probe/files" "$probe/probe.squashfs" -no-progress >"$probe/log" 2>&1; then
      say "ok: mksquashfs packs an AppImage"
    else
      explain_tool "the AppImage packaging (mksquashfs)" \
        "$probe/appimage/linux/$arch/mksquashfs" "$probe/appimage/linux/$arch/lib"
    fi
  fi
  if unpack_tool "$sevenzip_release" "$sevenzip_file" "$sevenzip_sha" sevenzip; then
    if "$probe/sevenzip/7zip/bin/7za" i >"$probe/log" 2>&1; then
      say "ok: 7za starts"
    else
      explain_tool "electron-builder's 7za" "$probe/sevenzip/7zip/bin/7za" ""
    fi
  fi
  exit "$ready"
)

# Everything a release build needs, without building, installing or changing
# anything. Returns 1 when something is missing.
check() {
  local creds="" holder
  ready=0
  need_tool git git
  need_tool mise mise
  need_tool gh github-cli
  need_tool bsdtar libarchive
  need_tool curl curl
  need_tool unzip unzip -v
  need_tool xz xz
  need_tool shasum perl
  if gh auth status >/dev/null 2>&1; then say "ok: gh is signed in"; else unfit "gh is not signed in (run gh auth login on $host)"; fi
  # The rewrite and the credential are checked without the network:
  # --get-url only expands the URL, and the helper is asked directly.
  if [ "$(git ls-remote --get-url git@github.com:orkestrator-ai/orkestrator-v2.git 2>/dev/null || true)" = "https://github.com/orkestrator-ai/orkestrator-v2.git" ]; then
    say "ok: git@github.com: URLs go over HTTPS"
  else
    unfit "git@github.com: URLs are not rewritten to HTTPS"
  fi
  creds="$(printf 'protocol=https\nhost=github.com\n\n' | git credential fill 2>/dev/null || true)"
  case "$creds" in
    *password=?*) say "ok: git gets GitHub credentials from gh" ;;
    *) unfit "git gets no GitHub credentials from gh auth git-credential (run gh auth login on $host)" ;;
  esac
  creds=""
  if [ -n "$(checkout_root)" ]; then
    say "ok: checkout $checkout"
    if git -C "$checkout" ls-remote --exit-code origin HEAD >/dev/null 2>&1; then
      say "ok: GitHub over HTTPS"
    else
      unfit "cannot reach origin over HTTPS from $checkout"
    fi
    holder="$(lock_holder)"
    if [ "$(build_state)" = running ]; then
      say "note: the Linux build of $version is running here; follow it with attach"
    elif [ "$holder" != "pid:$$" ] && lock_is_held; then
      unfit "another release build holds $checkout (pid ${holder#pid:})"
    elif [ -n "$(git -C "$checkout" status --porcelain 2>&1)" ]; then
      unfit "$checkout has uncommitted changes, which are left as they are"
    fi
  elif may_create_checkout; then
    say "ok: no checkout at $checkout yet; build makes a clean one"
    if git ls-remote --exit-code "$repository_url" HEAD >/dev/null 2>&1; then
      say "ok: GitHub over HTTPS"
    else
      unfit "cannot reach $repository_url"
    fi
  elif [ -e "$checkout" ]; then
    unfit "no checkout at $checkout (something else is there)"
  else
    unfit "no checkout at $checkout (clone it with gh repo clone orkestrator-ai/orkestrator-v2)"
  fi
  if bsdtar --version >/dev/null 2>&1 && curl --version >/dev/null 2>&1 && shasum --version >/dev/null 2>&1; then
    check_packaging || ready=1
  else
    say "the packaging tools were not tried: that takes a working bsdtar, curl and shasum"
  fi
  return "$ready"
}

lock_is_held() {
  local holder
  holder="$(lock_holder)"
  [ -n "$holder" ] && kill -0 "${holder#pid:}" 2>/dev/null
}

# What this machine knows of this version's build: none, running, succeeded,
# failed, or busy when something else holds the checkout.
build_state() {
  local name pid
  name="$(current_attempt)"
  if [ -n "$name" ] && [ ! -s "$attempts/$name.exit" ]; then
    pid="$(cat "$attempts/$name.pid" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo running; return 0; fi
  fi
  if lock_is_held; then echo busy; return 0; fi
  if [ -z "$name" ]; then echo none; return 0; fi
  if [ "$(cat "$attempts/$name.exit" 2>/dev/null || true)" = 0 ]; then echo succeeded; else echo failed; fi
}

# The line release-linux-builders.ts reads to compare machines. The five-minute
# load: long enough to ignore a spike, short enough to notice a test run.
report_state() {
  local load
  if [ -r /proc/loadavg ]; then
    load="$(cut -d ' ' -f 2 /proc/loadavg)"
  else
    load="$(LC_ALL=C uptime | sed 's/.*averages*: *//' | tr ',' ' ' | awk '{ print $2 }')"
  fi
  say "builder-state: load=$load cores=$(getconf _NPROCESSORS_ONLN) build=$(build_state) attempt=$(current_attempt)"
}

running() { [ -s "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; }

# Each build start is an attempt with its own log, result and PID files, named
# once and never reused, so a follower reading one attempt cannot pair its log
# with a later retry's result. `current` names the attempt attach follows.
use_attempt() {
  attempt="$1"
  log="$attempts/$attempt.log"
  status="$attempts/$attempt.exit"
  pidfile="$attempts/$attempt.pid"
}

current_attempt() { cat "$current" 2>/dev/null || true; }

# Older attempts of this version are removed once their build has ended,
# keeping the newest few so a follower still reading one finds its result.
prune_attempts() {
  local keep=3 name pid
  while IFS= read -r name; do
    pid="$(cat "$attempts/$name.pid" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then continue; fi
    rm -f "$attempts/$name.log" "$attempts/$name.exit" "$attempts/$name.pid"
  done < <(
    for file in "$attempts"/*.log; do
      [ -e "$file" ] || continue
      name="${file##*/}"
      printf '%s\n' "${name%.log}"
    done | sort -r | tail -n +"$((keep + 1))"
  )
}

follow() {
  # Resolve the attempt once; a retry started later does not change it.
  local name writer code
  name="$(current_attempt)"
  { [ -n "$name" ] && [ -f "$attempts/$name.log" ]; } ||
    die "no build log for $version from $checkout in $attempts; start one with build"
  use_attempt "$name"
  writer="$(cat "$pidfile" 2>/dev/null || true)"
  say "following $log"
  # Keep the read position across polls. The writer records its result after
  # its last write, so one final drain after seeing the result is sufficient.
  exec 3<"$log"
  while [ ! -s "$status" ]; do
    cat <&3
    if ! running; then
      sleep "$poll"
      if [ ! -s "$status" ]; then
        [ "$(current_attempt)" = "$attempt" ] ||
          die "build attempt $attempt of $version was replaced by a newer build and its result is no longer kept; see the newer build with attach"
        die "the build process ended without recording a result; see $log"
      fi
    fi
    sleep "$poll"
  done
  cat <&3
  exec 3<&-
  code="$(cat "$status")"
  # The writer releases the checkout lock just after recording its result.
  # Return only once it has, so a build started straight after this one is
  # not refused. Only this attempt's writer is waited for.
  if [ -n "$writer" ]; then
    while [ "$(lock_holder)" = "pid:$writer" ]; do
      if ! kill -0 "$writer" 2>/dev/null; then
        [ "$(lock_holder)" = "pid:$writer" ] || break
        say "the build process $writer exited without releasing the lock on $checkout; the next build removes it as stale" >&2
        break
      fi
      sleep 0.1
    done
  fi
  say "release-desktop build exited with $code"
  exit "$code"
}

# Paths for the checkout this run is about. One that does not exist yet has a
# path too, so that two first builds cannot both create it.
root="$(checkout_root)"
if [ -z "$root" ] && may_create_checkout; then
  if [ "$mode" = build ]; then mkdir -p "$(dirname "$checkout")"; fi
  parent="$(cd "$(dirname "$checkout")" 2>/dev/null && pwd -P || true)"
  root="${parent:-$(dirname "$checkout")}/$(basename "$checkout")"
fi
state="$(state_for "${root:-$checkout}")"
attempts="$state/release-desktop-$version"
current="$attempts/current"
lock="$state/lock"

say "connected to the release builder"
report_state
if [ "$mode" != check ] && [ -z "$root" ]; then
  if [ -e "$checkout" ]; then why="something else is there"; else why="clone it with gh repo clone orkestrator-ai/orkestrator-v2"; fi
  unfit "no checkout at $checkout ($why)" >&2
  exit "$exit_not_ready"
fi

case "$mode" in
  check)
    code=0
    check || code=$?
    # Said again, because the check can take minutes: the last one counts.
    report_state
    exit "$code"
    ;;
  attach) follow ;;
  build)
    mkdir -p "$state"
    acquire_lock
    # This attempt replaces the version's previous one for attach, so a start
    # refused below leaves nothing for attach to replay as if it were this
    # build. A follower already reading an earlier attempt keeps reading it.
    rm -f "$current"
    report="$(check 2>&1)" || {
      printf '%s\n' "$report"
      say "the builder is not ready" >&2
      exit "$exit_not_ready"
    }
    if [ ! -e "$root" ]; then
      say "making a clean checkout at $root"
      partial="$(mktemp -d "$root.partial.XXXXXX")" || die "could not make a directory next to $root"
      git clone --quiet "$repository_url" "$partial/checkout" || die "could not clone $repository_url"
      mv "$partial/checkout" "$root"
      rmdir "$partial"
      partial=""
    fi
    cd "$root"
    [ -z "$(git status --porcelain)" ] || die "$checkout has uncommitted changes"
    git fetch --quiet origin
    git cat-file -e "$commit^{commit}" 2>/dev/null || die "commit $commit is not on origin; push and merge it first"
    git checkout --quiet --detach "$commit"
    say "checked out $(git rev-parse --short HEAD) in $checkout"
    mkdir -p "$attempts"
    # A rehearsal uploads nothing, so it needs no claim.
    case " $* " in *" --no-publish "*) ;; *) take_claim ;; esac
    use_attempt "$(date -u +%Y%m%dT%H%M%SZ).$$"
    : >"$log"
    # The build takes the lock over (re-pointing it at itself) and releases it
    # once its result is written, so the checkout stays locked until then even
    # when this connection drops. The inner script expands its own arguments:
    # $0 is the status file. The claim goes with the lock, and what deletes it
    # is carried over as text, so the build's environment stays as it was.
    carried="$(declare -p claim claim_ref poll version; declare -f claim_git claim_on_origin drop_claim)"
    lock_handed_over=1
    # mise refuses a new checkout's configuration until it is trusted.
    export MISE_TRUSTED_CONFIG_PATHS="$root${MISE_TRUSTED_CONFIG_PATHS:+:$MISE_TRUSTED_CONFIG_PATHS}"
    # shellcheck disable=SC2016
    ORKESTRATOR_RELEASE_LOCK="$lock" nohup bash -c "$carried"'
      ln -s "pid:$$" "$ORKESTRATOR_RELEASE_LOCK.$$" && mv -f "$ORKESTRATOR_RELEASE_LOCK.$$" "$ORKESTRATOR_RELEASE_LOCK"
      mise exec -- bun scripts/release-desktop.ts build "$@"
      echo $? >"$0"
      [ -z "$claim" ] || drop_claim "$claim"
      [ "$(readlink "$ORKESTRATOR_RELEASE_LOCK")" = "pid:$$" ] && rm -f "$ORKESTRATOR_RELEASE_LOCK"
      exit 0' "$status" "$@" >>"$log" 2>&1 </dev/null &
    writer=$!
    echo "$writer" >"$pidfile"
    # Published once the PID is recorded, so attach never finds an attempt
    # whose build it cannot check on.
    printf '%s\n' "$attempt" >"$current.$$"
    mv -f "$current.$$" "$current"
    prune_attempts
    say "started the Linux release build (pid $writer)"
    follow
    ;;
  *) die "unknown mode $mode" ;;
esac
