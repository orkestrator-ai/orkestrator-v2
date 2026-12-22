# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, repo and host_path are its own.

installed 2.43.0-beta
publish release 2 '2.43.1-beta full'
"$command" helper >output
has output 'Update helper: off'
has output 'administrator access'
ask one no
"$command" >output 2>&1
"$command" update >output 2>&1
no_helper
lacks calls helper-
lacks calls worker-helper
"$command" doctor >output 2>&1
has output 'Update helper: off'
safe
fresh
if sh "$installer" helper on >output 2>&1; then abort 'helper before setup'; fi
has output 'Run ork-worker to set up this host first.'
echo 'ok - without helper on, no run creates, asks or answers a helper'

# The checks below kill the helper. Killed means all of it, in every shell, and
# a helper that lives on fails them.
# This part names the socket in Docker calls on purpose.
# shellcheck disable=SC2034 # Read by safe in check.sh.
names_socket=yes
with_helper 2.43.0-beta
group=$(cat "p.$(helper_id)")
alive "$group" >output
has output helper-serve
docker crash "$(helper_id)"
alive "$group" >output
[ ! -s output ] || abort 'a killed helper still runs'
mkdir blind
# No process can have this ID.
printf '#!/bin/sh\necho 99999999 S 1\n' >blind/ps
chmod +x blind/ps
if PATH="$HOME/blind:$PATH" stop-group 99999999 >output 2>&1; then abort 'a surviving group passed as stopped'; fi
has output 'FAILED: process group 99999999 could not be stopped'
rm -r blind
echo 'ok - a killed helper stops with everything it started'

# Every refusal says why and leaves no trace.
refused() {
  expected=$1
  shift
  cp "$command" command.before
  if "$command" helper on >output 2>&1; then abort "helper on with $expected"; fi
  failure
  has output "$expected"
  no_helper
  if [ -L "$command" ] || ! cmp -s "$command" command.before; then abort 'a refusal changed the command'; fi
  lacks calls helper-serve
}
installed 2.43.0-beta
for endpoint in tcp://192.0.2.1:2376 ssh://host npipe:////./pipe/docker; do
  echo "$endpoint" >endpoint
  refused 'over a network connection'
  lacks output "$endpoint"
done
: >endpoint
refused 'did not report where its socket is'
rm endpoint
echo /elsewhere.sock >sockets
refused 'No container could use the Docker socket'
rm sockets
touch otherengine
refused 'No container could use the Docker socket'
rm otherengine
touch "badhelper.$(printf '%064d' 1)"
refused 'No container could use the Docker socket'
rm badhelper.*
touch nohelper
refused 'has no update helper. Run ork-worker update first'
rm nohelper
echo "feed0 running 2026-12-18T12:00:00Z $repo@$(image 1) foreign" >c.ork-worker-helper
if "$command" helper on >output 2>&1; then abort 'helper over a foreign container'; fi
has output 'Cannot verify ownership of ork-worker-helper'
has c.ork-worker-helper foreign
rm c.ork-worker-helper
touch helperfail
if "$command" helper on >output 2>&1; then abort 'helper on without a container'; fi
has output 'Docker could not start the update helper.'
no_helper
[ ! -L "$command" ] || abort 'a failure changed the command'
rm helperfail
echo 'ok - helper on refuses a socket it cannot find or use, and changes nothing'

# With Docker Desktop the endpoint of the host is no path the engine knows.
installed 2.43.0-beta
echo unix:///Users/me/.docker/run/docker.sock >endpoint
"$command" helper on >output 2>&1
has "$config/helper" /var/run/docker.sock
installed 2.43.0-beta
echo unix:///run/user/1000/docker.sock >endpoint
echo /run/user/1000/docker.sock >sockets
"$command" helper on >output 2>&1
has output 'effectively administrator access'
has output 'Turn the helper off with ork-worker helper off'
safe
created=$(grep ' helper-serve$' calls)
echo "$created" >created
# Exactly the socket and the private directory, no network and no privilege.
[ "$(echo "$created" | tr ' ' '\n' | grep -c '^type=')" = 2 ] || abort 'unexpected helper mounts'
has created 'type=bind,src=/run/user/1000/docker.sock,dst=/run/ork-worker-docker.sock '
# The fixture home has a space, which splits the second mount.
has created "type=bind,src=$config,dst=/ork-worker/.config/ork-worker "
for flag in '--network none' --read-only '--cap-drop ALL' '--security-opt no-new-privileges' \
  "--user $(id -u):$(id -g) --group-add 998" '--restart unless-stopped' "$first sh "; do
  has created "$flag"
done
for flag in ' -p ' --publish --privileged --cap-add --device '--pid ' '--pid=' --ipc 'network host' ' -v ' --volume; do
  lacks created "$flag"
done
# The worker never gets the socket, whether or not the helper is on.
rm c.ork-worker
: >calls
"$command" >output 2>&1
if grep -F -- '--name ork-worker ' calls | grep -qF docker.sock; then abort 'the worker got the socket'; fi
[ -L "$command" ] || abort 'the command is not linked'
"$command" helper >output
has output 'Update helper: on, container running'
echo 'ok - helper on finds the socket and gives the helper only that and its own directory'

with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
await reported - -
ask one no
await reported one ready
[ "$(sed -n 3p runtime/helper/status)" = 2.43.1-beta ] || abort 'the prepared release is not reported'
# Preparing leaves the worker alone, however long the wait for idle is.
lacks calls 'stop '
on_release 1 2.43.0-beta
old=$(helper_id)
ask one yes
await reported one succeeded
await one_helper 2
[ "$(helper_id)" != "$old" ] || abort 'the helper did not replace itself'
on_release 2 2.43.1-beta
kept_access
environments_run
settled
cmp -s "$command" "cmd.$(printf '%064d' 2)" || abort 'the command was not updated'
[ -L "$command" ] || abort 'the command is no longer linked'
lacks calls worker-login
lacks calls ' up --hostname='
[ "$(grep -c '^stop ' calls)" = 1 ] || abort 'the worker stopped more than once'
# The same request again, and one that was never prepared, do nothing.
: >calls
ask one yes
asleep
ask one no
asleep
ask two yes
await reported two failed
lacks calls 'pull '
lacks calls 'stop '
echo 'ok - one request updates container, backend, command and helper, and keeps access'

# Only the ID and one bit come from the worker. Its channel decides the rest.
with_helper 2.43.0-beta
publish release 3 '2.44.0-alpha full'
publish latest 2 '2.43.1 full'
echo stable >channel
# shellcheck disable=SC2016 # The substitution must stay literal.
for bad in 'update=x restart=no version=9' 'update=x' 'update=x restart=maybe' 'update=../x restart=no' \
  "update=x restart=no; touch $HOME/owned" 'pull evil' "$(printf 'update=x restart=no\nupdate=y restart=no')" \
  "update=$(printf '%0150d' 1) restart=no" "$(printf '%0300d' 0)update=x restart=no" \
  'update= restart=no' 'update=$(id) restart=no' ' update=x restart=no'; do
  mkdir -p runtime/helper
  printf '%s\n' "$bad" >runtime/helper/request
  asleep
  lacks calls 'pull '
done
if [ -e owned ] || [ -e "$config/helper-request" ]; then abort 'a malformed request had an effect'; fi
ask real no
await reported real ready
[ "$(sed -n 3p runtime/helper/status)" = 2.43.1 ] || abort 'another release than the channel offers'
lacks calls 'worker:release'
lacks calls 'stop '
# Rapid requests: the next one waits, and only the last is served.
: >calls
for n in 1 2 3 4 5 6; do ask "rapid$n" no; asleep; done
lacks calls 'pull '
echo 60 >clock
await reported rapid6 ready
[ "$(grep -c '^pull ' calls)" = 1 ] || abort 'rapid requests were all served'
ask rapid6 yes
await reported rapid6 succeeded
await one_helper 2
# The worker may not restart itself in a loop. The wait doubles.
: >calls
echo 120 >clock
ask again no
await reported again failed
case $(reason) in *'Try again in 4 min, or run ork-worker update'*) ;; *) abort "backoff: $(reason)" ;; esac
lacks calls 'pull '
lacks calls 'stop '
# A valid line that is padded to the size limit and goes on after it. The
# worker's side cuts it there, so only its real size tells them apart.
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
ask pad no
await reported pad ready
: >calls
line='update=pad restart=yes'
{ echo "$line"; head -c $((199 - ${#line})) /dev/zero | tr '\0' '\n'; echo version=9; } >runtime/helper/request
asleep
lacks calls 'stop '
reported pad ready || abort 'a padded request was served'
on_release 1 2.43.0-beta
echo 'ok - malformed, oversized, repeated and rapid requests run nothing but the standard update'

with_helper 2.43.0-beta
ask one no
await reported one current
printf '%064d\n' 2 >candidatefail
publish release 2 '2.43.1-beta full'
echo 60 >clock
ask two no
await reported two failed
case $(reason) in *'failed the standard sandbox check (timeout). Keeping your current worker.') ;; *) abort "reason: $(reason)" ;; esac
lacks calls 'stop '
rm candidatefail
echo 2.43.1-beta >backendfail
echo 120 >clock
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
echo 9999 >clock
ask four no
await reported four ready
rm runtime/helper/request
asleep
on_release 1 2.43.0-beta
"$command" stop >output 2>&1
echo 99999 >clock
asleep
has c.ork-worker exited
echo 'ok - a failed update reports the reason after the previous worker is back, and a withdrawn one does nothing'

# The lock means the same on both sides.
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
ln -s "$$.host" "$config/lock"
ask one no
asleep
[ "$(readlink "$config/lock")" = "$$.host" ] || abort 'the helper broke the lock of the host'
lacks calls 'pull '
rm "$config/lock"
await reported one ready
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
echo 60 >clock
ask two no
await reported two ready
echo 'ok - a helper killed while it prepares reports that and serves the next request'

# Killed after a call: the call is finished first, however long it takes.
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
ask one no
await reported one ready
await unlocked
serving=$(helper_id)
touch slowcall
: >calls
kill_at 1 after stop
ask one yes
await counted
has c.ork-worker ' running '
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
