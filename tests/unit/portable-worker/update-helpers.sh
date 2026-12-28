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
  # Shows that the checks still make progress.
  echo "- a worker on $1"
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
unlocked() { [ ! -L "$config/lock" ]; }
# Kill the holder of the lock before or after its Nth Docker call from now on,
# or its Nth call of the Docker command $3.
# In one step: a call that read a half-written file would lose the count.
kill_at() {
  echo "$1 $2 ${3:-}" >killat.new
  mv killat.new killat
}
# Runs that go side by side write to files of their own. Say how many rounds they
# have done, so that whoever set the time limit can tell slow from stuck.
round() { echo >>"$fixture/rounds"; }
count_rounds() {
  : >"$fixture/rounds"
  (
    before=0
    # finish waits for this one too, and removes bin first.
    while [ -d "$bin" ]; do
      /bin/sleep 1 >/dev/null 2>&1
      now=$(wc -l <"$fixture/rounds") || exit 0
      [ "$now" = "$before" ] || echo "- $((now)) rounds"
      before=$now
    done
  ) 2>/dev/null &
  counter=$!
}
stop_counting() {
  kill "$counter"
  wait "$counter" 2>/dev/null || :
}
# The live processes of group $1.
alive() { ps -A -o pgid= -o stat= -o args= | awk -v group="$1" '$1 == group && $2 !~ /^Z/'; }
ended() { [ -z "$(alive "$1")" ]; }
# Wait until the helper that kill_at chose has ended by itself. Stopping it from
# here could cut off the call that it may still finish.
await_killed() {
  read -r group <killed || abort 'nothing was killed'
  await ended "${group#-}"
}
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
  [ ! -e survived ] || abort 'a killed helper is still running'
  [ ! -e wrongprofile ] || abort 'a worker started with the seccomp policy of another image'
}

# The update helper. The backend's side: ask for an update, and read how it goes.
# Save standard input as the request in one step, like the backend: the helper
# polls that file, and the start of a bad request can be a good one.
put_request() {
  mkdir -p runtime/helper
  cat >runtime/helper/.request.new
  mv -f runtime/helper/.request.new runtime/helper/request
}
ask() { printf 'update=%s restart=%s\n' "$1" "$2" | put_request; }
# Put the clock $1 seconds after the time at which with_helper stopped it. It
# stands still in between: the helper serves nothing for 30 seconds after a
# request and counts down minutes, which on a busy machine really pass. In one
# step: the helper keeps reading it.
set_clock() {
  echo "$((clock_start + $1))" >clock.new
  mv -f clock.new clock
}
# What shows that the helper gets on: its log, its request and its calls, except
# for those that it repeats while it waits.
progress() {
  cat helper-log "$config/helper-request" runtime/helper/status 2>/dev/null || :
  grep -cv -e ' worker-helper ' -e '^container inspect' -e '^ps -a' calls || :
}
# Wait for the helper, which runs beside this script, until it has made no
# progress for 45 seconds by the host's clock: neither a number of tries nor the
# time alone says how far a busy machine let it get. That is less than a check may
# be silent, so a helper that hangs is named here.
patience=45
await() {
  tries=0
  since=
  before=
  until "$@"; do
    tries=$((tries + 1))
    # Only now and then, as reading the clock takes a process.
    if [ "$((tries % 20))" = 0 ]; then
      now=$(/bin/date +%s)
      after=$(progress)
      if [ "$after" != "$before" ]; then
        [ -z "$since" ] || [ "$((now - since))" -lt 5 ] || echo "- still going, waiting for: $*"
        before=$after
        since=$now
      fi
      if [ "$((now - since))" -ge "$patience" ]; then
        for each in helper-log "$config/helper-request" runtime/helper/status; do
          if [ -s "$each" ]; then echo "--- ${each##*/}"; folded "$each"; fi
        done
        abort "waited for: $*"
      fi
    fi
    /bin/sleep 0.05
  done
  # Several long waits in a row are progress too.
  [ "$tries" -lt 20 ] || echo "- $* after $tries tries"
}
# The state as the backend reads it inside the worker. Without a process of its
# own, like one_helper: what waits for the helper must not keep it from running.
# Byte for byte, as the backend ignores a report whose ID or state is padded.
reported() {
  [ -f runtime/helper/status ] || return 1
  { IFS= read -r id_line && IFS= read -r state_line; } 2>/dev/null <runtime/helper/status || return 1
  [ "$id_line" = "$1" ] && [ "$state_line" = "$2" ]
}
reason() { sed -n 4p runtime/helper/status; }
helper_id() { read -r value _ <c.ork-worker-helper && echo "$value"; }
# One helper, of the release that is saved, with nothing half done around it.
one_helper() {
  if [ -e c.ork-worker-helper-next ] || [ ! -f c.ork-worker-helper ] || [ -L "$config/lock" ]; then return 1; fi
  { read -r _ helper_state _ helper_image _ <c.ork-worker-helper; } 2>/dev/null || return 1
  [ "$helper_state" = running ] && [ "$helper_image" = "$repo@$(image "$1")" ]
}
no_helper() {
  for each in c.ork-worker-helper c.ork-worker-helper-next "$config/helper"; do
    [ ! -e "$each" ] || abort "$each exists"
  done
}
with_helper() {
  installed "$1"
  # Commands of two releases that differ, as in the images.
  for number in 1 2; do sed "2a\\
# from image $number" "$command" >"cmd.$(printf '%064d' "$number")"; done
  cp "cmd.$(printf '%064d' 1)" "$command"
  clock_start=$(/bin/date +%s)
  set_clock 0
  "$command" helper on >output 2>&1 || abort 'helper on'
  await one_helper 1
  # Its container runs before it does. At its start it clears a lock in its own
  # name, and only then it reports.
  await reported - -
  : >calls
}
# An update is reported as ready by a step that still holds the lock.
await_ready() {
  await reported "$1" ready
  await unlocked
}
asleep() { /bin/sleep 0.3; }
