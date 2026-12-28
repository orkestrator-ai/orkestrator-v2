# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, repo and host_path are its own.

# An update that fails in the helper, and the lock it shares with the host. As in
# helper-checks.sh, this part names the socket in Docker calls on purpose.
# shellcheck disable=SC2034 # Read by safe in check.sh.
names_socket=yes
with_helper 2.43.0-beta
ask one no
await reported one current
printf '%064d\n' 2 >candidatefail
publish release 2 '2.43.1-beta full'
set_clock 60
ask two no
await reported two failed
case $(reason) in *'failed the standard sandbox check (timeout). Keeping your current worker.') ;; *) abort "reason: $(reason)" ;; esac
lacks calls 'stop '
rm candidatefail
echo 2.43.1-beta >backendfail
set_clock 120
ask three no
await reported three ready
ask three yes
await reported three failed
case $(reason) in *'backend did not become ready. Restored the previous worker.') ;; *) abort "reason: $(reason)" ;; esac
on_release 1 2.43.0-beta
kept_access
await one_helper 1
settled
rm backendfail
# Withdrawn before the restart: canceled in Settings, or stopped on the host.
set_clock 9999
ask four no
await_ready four
rm runtime/helper/request
asleep
on_release 1 2.43.0-beta
"$command" stop >output 2>&1
set_clock 99999
asleep
has c.ork-worker exited
echo 'ok - a failed update reports the reason after the previous worker is back, and a withdrawn one does nothing'

# The lock means the same on both sides. The helper gives up on it after 60 waits,
# which must last longer than what is checked meanwhile.
export HELPER_PAUSE=0.2
with_helper 2.43.0-beta
unset HELPER_PAUSE
publish release 2 '2.43.1-beta full'
ln -s "$$.host" "$config/lock"
ask one no
await reported one preparing
asleep
[ "$(readlink "$config/lock")" = "$$.host" ] || abort 'the helper broke the lock of the host'
lacks calls 'pull '
rm "$config/lock"
await_ready one
# Its step is over once it asks the worker at length again. Until then it
# rightly clears a lock in its own name.
: >calls
await grep -qF 'worker-helper 20 ' calls
ln -s "helper.$(helper_id).x" "$config/lock"
if "$command" update >output 2>&1; then abort 'the host ignored the lock of the helper'; fi
has output 'The update helper is working on this worker.'
has output 'Another ork-worker run is in progress'
touch offline
if "$command" update >output 2>&1; then abort 'the host judged a lock without Docker'; fi
has output 'Cannot reach Docker'
rm offline
[ "$(readlink "$config/lock")" = "helper.$(helper_id).x" ] || abort 'the host broke the lock of the helper'
# A dead holder is not waited for: the container stopped, or it is gone.
rm "$config/lock"
ln -s helper.dead0.x "$config/lock"
"$command" update >output 2>&1
await one_helper 2
settled
on_release 2 2.43.1-beta
[ ! -e "$config"/break-helper.dead0.x ] || abort 'a claim on a dead lock was left'
echo 'ok - neither side takes the active lock of the other, and both clear a dead one'

# Two host runs that find the same dead lock: one proceeds at a time.
: >calls
ln -s 99999999 "$config/lock"
both=
for n in 1 2 3 4; do ("$command" >"output.$n" 2>&1 || :) & both="$both $!"; done
for each in $both; do wait "$each"; done
settled
rm -f output.?
echo 'ok - simultaneous runs recover one dead lock'

# shellcheck disable=SC2034 # Read by safe in check.sh.
names_socket=
