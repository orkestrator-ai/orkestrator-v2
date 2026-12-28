# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config and host_path are its own.

# The helper restarts, is killed or cannot work. As in helper-checks.sh, this
# part names the socket in Docker calls on purpose.
# shellcheck disable=SC2034 # Read by safe in check.sh.
names_socket=yes
# A reboot brings the helper back by its restart policy. It starts no worker.
with_helper 2.43.0-beta
"$command" stop >output 2>&1
: >calls
docker restart-policy "$(helper_id)"
asleep
has c.ork-worker exited
lacks calls 'start '
await one_helper 1
# A helper that is gone or old returns with the next run on the host.
docker rm -f "$(helper_id)"
"$command" >output 2>&1
await one_helper 1
"$command" helper off >output 2>&1
has output 'The update helper is off. The worker was not changed.'
no_helper
[ ! -e runtime/helper/status ] || abort 'the worker still sees a helper'
has c.ork-worker running
for leftover in "$config/helper-request" "$config/helper-runs"; do [ ! -e "$leftover" ] || abort "$leftover"; done
"$command" helper off >output 2>&1
"$command" update >output 2>&1
no_helper
# An interrupted turn-off is finished by the next run.
"$command" helper on >output 2>&1
echo off >"$config/helper"
"$command" >output 2>&1
no_helper
echo 'ok - the helper survives a restart, starts no stopped worker and turns off completely'

# Killed while it only prepares: the worker was never touched.
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
serving=$(helper_id)
kill_at 3 before
ask one no
counted() { [ ! -f killat ]; }
await counted
await_killed
docker restart-policy "$serving"
await reported one failed
case $(reason) in 'The update helper was interrupted.'*) ;; *) abort "reason: $(reason)" ;; esac
lacks calls 'stop '
set_clock 60
ask two no
await reported two ready
echo 'ok - a helper killed while it prepares reports that and serves the next request'

# Killed after a call: the call is finished first, however long it takes.
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
ask one no
await_ready one
serving=$(helper_id)
touch slowcall
: >calls
kill_at 1 after stop
ask one yes
await counted
has c.ork-worker ' running '
rm slowcall
await_killed
has calls 'stop '
has c.ork-worker ' exited '
[ ! -e survived ] || abort 'a killed helper is still running'
docker restart-policy "$serving"
await reported one failed
await one_helper 1
on_release 1 2.43.0-beta
settled
echo 'ok - a helper killed after a slow call has finished that call'

# The same kill by a call from outside the helper, while a step has the lock.
for when in before after; do
  with_helper 2.43.0-beta
  serving=$(helper_id)
  group=$(cat "p.$serving")
  ln -s "helper.$serving.step" "$config/lock"
  kill_at 1 "$when"
  status=0
  docker stop "$(cid)" >output 2>&1 || status=$?
  # Without waiting: the call returns only once the helper has ended.
  alive "$group" >output
  [ ! -s output ] || abort "a helper killed $when a call from outside still runs"
  [ ! -e survived ] || abort "a helper killed $when a call from outside counts as a survivor"
  case $when:$status in
    before:1) has c.ork-worker ' running ' ;;
    after:0) has c.ork-worker ' exited ' ;;
    *) abort "a call from outside exited $status after a kill $when it" ;;
  esac
  rm "$config/lock"
done
echo 'ok - a helper killed by a call from outside it has ended and is no survivor'

# A question to the worker that is still open when the worker is replaced ends with
# the old one: it neither stops the new one from starting nor reaches it.
with_helper 2.43.0-beta
"$command" helper off >output 2>&1
publish release 2 '2.43.1-beta full'
touch heldexec
docker exec "$(cid)" worker-helper 0 - late ready - '' >late 2>&1 &
late=$!
await [ -f execheld ]
"$command" update >output 2>&1 || abort 'an open question stopped the update'
on_release 2 2.43.1-beta
rm heldexec
wait "$late" || abort 'the open question failed'
if [ -e runtime/helper/status ]; then abort 'a question to the old worker reached the new one'; fi
"$command" stop >output 2>&1
if docker exec "$(cid)" worker-helper 0 - late ready - '' >output 2>&1; then abort 'a stopped worker answered'; fi
echo 'ok - a question that outlives its worker does not touch the next one'

# A new release whose helper cannot work keeps the current helper.
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
touch "badhelper.$(printf '%064d' 2)"
old=$(helper_id)
ask one no
await reported one ready
ask one yes
await reported one succeeded
await grep -qF 'does not work here. Keeping the current one.' helper-log
# It says so while it still holds the lock.
await one_helper 1
[ "$(helper_id)" = "$old" ] || abort 'a broken helper took over'
# This installer also puts a plain file in place of the link.
sh "$installer" >output 2>&1
[ -L "$command" ] || abort 'the command was not linked again'
echo 'ok - a helper that would not work does not take over'
# shellcheck disable=SC2034 # Read by safe in check.sh.
names_socket=
