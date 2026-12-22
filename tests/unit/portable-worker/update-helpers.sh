# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture and the helpers.
# shellcheck disable=SC2154 # command, config, repo and host_path are its own.

# publish TAG NUMBER RELEASE: a tag, the digest it names and what that holds.
publish() {
  printf '%064d\n' "$2" >"t.$1"
  echo "$3" >"r.$(printf '%064d' "$2")"
}
image() { printf 'sha256:%064d' "$1"; }
# A worker on image 1 that is signed in and paired, with two environments.
installed() {
  fresh
  printf '%064d\n' 1 >sha
  echo "$1 full" >"r.$(printf '%064d' 1)"
  sh "$installer" >output 2>&1 || abort 'setup'
  signed_in
  sed '2a\
# next release' "$command" >released-command
  : >calls
  : >ts-calls
}
# The same worker on an image from before full updates.
legacy() {
  installed "$1"
  echo "$1" >"r.$(printf '%064d' 1)"
  rm -f token signin paired
}
signed_in() {
  echo saved >signin
  touch paired
  printf '%s\n' env-a env-b >inner
  cat token >token.before
}
# Run ork-worker with fixed words as arguments under a terminal.
attended() {
  answer=$1
  expected=$2
  shift 2
  export test_path="$PATH"
  # shellcheck disable=SC2016
  printf '%s\n' '#!/bin/sh' 'PATH=$test_path SHELL=/bin/zsh' 'export PATH SHELL' \
    "\"\$HOME/.local/bin/ork-worker\" $*" 'echo "$?" >status' >run
  in_pty "$answer" run
  [ "$(cat status)" = "$expected" ] || abort "ork-worker $* exited $(cat status)"
  safe
}
# container image, backend and command, as three separate facts.
on_release() {
  has c.ork-worker "running"
  has c.ork-worker "$repo@$(image "$1")"
  has "$config/settings" "$(image "$1")"
  [ "$(cat backend)" = "$2" ] || abort "backend is $(cat backend), not $2"
}
kept_access() {
  cmp -s token token.before || abort 'the gateway token changed'
  if [ ! -f signin ] || [ ! -f paired ]; then abort 'the sign-in or pairing was lost'; fi
}
environments_run() { [ "$(sort inner | tr '\n' ' ')" = 'env-a env-b ' ] || abort 'environments not running'; }
settled() {
  for leftover in c.ork-worker-previous c.ork-worker-task "$config/update" "$config/environments" \
    "$config/reset" "$config/lock"; do
    if [ -e "$leftover" ] || [ -L "$leftover" ]; then abort "$leftover left behind"; fi
  done
  [ ! -e "$config/refresh" ] || abort 'the command refresh is still owed'
  sound
}
# What must hold at every start, also one that a failure or a rollback makes.
sound() {
  [ ! -e shared ] || abort 'two containers shared the volume'
  [ ! -e exposed ] || abort 'a worker started with another SSH setting than the saved one'
  [ ! -e wrongprofile ] || abort 'a worker started with the seccomp policy of another image'
}
