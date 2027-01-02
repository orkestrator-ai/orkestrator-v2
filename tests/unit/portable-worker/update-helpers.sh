# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture and the helpers.
# shellcheck disable=SC2154 # command, config, repo and host_path are its own.

# publish TAG NUMBER RELEASE: a tag, the digest it names and what that holds.
publish() {
  printf '%064d\n' "$2" >"t.$1"
  echo "$3" >"r.$(printf '%064d' "$2")"
}
image() { printf 'sha256:%064d' "$1"; }
# The checks after every round read files of one line, and do so in this shell: a
# process for each would be a good part of their work. In such a file:
holds() {
  held=
  IFS= read -r held <"$1" || abort "no line in $1"
  case $held in *"$2"*) ;; *) abort "missing $2 in $1" ;; esac
}
# A worker on image 1 that is signed in and paired, with two environments.
workers=0
installed() {
  # Shows that the checks still make progress. The number tells apart the steps of
  # a part that start from the same release.
  workers=$((workers + 1))
  echo "- a worker on $1, number $workers"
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
  on_image=$(image "$1")
  holds c.ork-worker running
  holds c.ork-worker "$repo@$on_image"
  holds "$config/settings" "$on_image"
  IFS= read -r on_backend <backend
  [ "$on_backend" = "$2" ] || abort "backend is $on_backend, not $2"
}
kept_access() {
  cmp -s token token.before || abort 'the gateway token changed'
  if [ ! -f signin ] || [ ! -f paired ]; then abort 'the sign-in or pairing was lost'; fi
}
# Exactly these two, in either order. Byte for byte, as a padded ID names another
# environment.
environments_run() {
  inner_1='' inner_2='' inner_3=''
  { IFS= read -r inner_1 && IFS= read -r inner_2 && ! IFS= read -r inner_3; } <inner || inner_3=another
  case "$inner_1 $inner_2$inner_3" in
    'env-a env-b'|'env-b env-a') ;;
    *) abort 'environments not running' ;;
  esac
}
unlocked() { [ ! -L "$config/lock" ]; }
# Kill the holder of the lock before or after its Nth Docker call from now on,
# or its Nth call of the Docker command $3.
# In one step: a call that read a half-written file would lose the count. The
# count is padded, so that the fake docker can write a lower one over it.
kill_at() {
  printf '%-4s %s %s\n' "$1" "$2" "${3:-}" >killat.new
  mv killat.new killat
}
# Runs that go side by side write to files of their own. Say how many rounds they
# have done, and how often a wait inside of one went on, so that whoever set the
# time limit can tell slow from stuck.
round() {
  # shellcheck disable=SC2034 # Read by unexplained in check.sh.
  round_at=$1
  echo round >>"$fixture/rounds"
}
count_rounds() {
  running=
  : >"$fixture/rounds"
  (
    before='0 rounds, 0 signs of progress in them'
    # finish waits for this one too, and removes bin first.
    while [ -d "$bin" ]; do
      /bin/sleep 1 >/dev/null 2>&1
      now=$(awk '{ n[$1]++ } END { print n["round"] + 0 " rounds, " n["wait"] + 0 " signs of progress in them" }' \
        "$fixture/rounds") || exit 0
      [ "$now" = "$before" ] || echo "... $now"
      before=$now
    done
  ) 2>/dev/null &
  counter=$!
}
# beside NAME COMMAND...: start such a run, with its output in a file NAME.
beside() {
  run=$1
  shift
  (
    trap run_ended EXIT
    "$@"
  ) >"$fixture/$run" 2>&1 &
  running="$running $!:$run"
}
# The trap of check.sh does not hold in these runs, and what explains a failure is
# in the directory of the run.
run_ended() {
  status=$?
  trap - EXIT
  set +e
  PATH=$host_path
  if [ "$status" != 0 ] && ! grep -q '^FAILED: ' "$fixture/$run"; then unexplained "$status"; fi
  exit "$status"
}
# Wait for all runs since count_rounds.
finish_beside() {
  for run in $running; do
    wait "${run%%:*}" || run_failed "${run#*:}"
  done
  kill "$counter"
  wait "$counter" 2>/dev/null || :
  rm "$fixture/rounds"
}
# Runs that share the Docker calls to kill at write a line for each of their rounds
# to one file: the number of the call, and then how the recovery went, "forward" or
# "back", or "none" when there was no such call to kill at.
# every_call FILE GROUPS: that they left out no call, took none twice and went on
# to the end. In each of GROUPS, which take the calls in turn, some recovery must
# have finished the change and some must have rolled it back.
every_call() {
  wrong=$(awk -v groups="$2" '
    $2 == "none" { none[$1 + 0] = 1; next }
    { times[$1 + 0]++; went[($1 - 1) % groups + 1, $2] = 1; if ($1 + 0 > last) last = $1 + 0 }
    END {
      for (call = 1; call <= last; call++)
        if (times[call] != 1) { print "call " call " was killed " times[call] + 0 " times"; exit }
      if (!((last + 1) in none)) { print "no round tried call " last + 1; exit }
      for (group = 1; group <= groups; group++)
        if (!((group, "forward") in went) || !((group, "back") in went)) {
          print "group " group " of " groups " never both finished and rolled back"
          exit
        }
    }' "$fixture/$1") || wrong='no record of the rounds'
  [ -z "$wrong" ] || abort "$1: $wrong"
}
# The live processes of group $1.
alive() { ps -A -o pgid= -o stat= -o args= | awk -v group="$1" '$1 == group && $2 !~ /^Z/'; }
# Most often nothing is left of it. Only when something is, it takes ps to tell a
# process from a zombie.
ended() { ! kill -s 0 -- "-$1" 2>/dev/null || [ -z "$(alive "$1")" ]; }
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
# time alone says how far a busy machine let it get. While it makes progress, say
# so every five seconds. Together that is less than a check may be silent, so a
# helper that hangs is named here, also after it was slow.
patience=45
# These lines name no step: a failure is found by the one before them.
goes_on() {
  echo "... $*"
  # What a run beside this script writes is only read once it has failed.
  [ ! -f "$fixture/rounds" ] || echo wait >>"$fixture/rounds"
}
await() {
  tries=0
  since=
  said=
  before=
  until "$@"; do
    tries=$((tries + 1))
    # Only now and then, as reading the clock takes a process.
    if [ "$((tries % 10))" = 0 ]; then
      now=$(/bin/date +%s)
      after=$(progress)
      if [ "$after" != "$before" ]; then
        before=$after
        since=$now
        said=${said:-$now}
        if [ "$((now - said))" -ge 5 ]; then
          goes_on "still waiting for: $*"
          said=$now
        fi
      fi
      if [ "$((now - since))" -ge "$patience" ]; then
        for each in helper-log "$config/helper-request" runtime/helper/status; do
          if [ -s "$each" ]; then echo "--- ${each##*/}"; folded "$each"; fi
        done
        abort "waited for: $*"
      fi
    fi
    /bin/sleep 0.1
  done
  # Several long waits in a row are progress too.
  [ "$tries" -lt 10 ] || goes_on "$* after $tries tries"
  # shellcheck disable=SC2034 # Read by unexplained in check.sh.
  did=$*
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
