# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, repo and host_path are its own.

installed 2.43.0-beta
publish release 2 '2.43.1-beta full'
"$command" helper >output || abort 'helper without an argument'
has output 'Update helper: off'
has output 'administrator access'
ask one no
must "$command"
must "$command" update
no_helper
lacks calls helper-
lacks calls worker-helper
must "$command" doctor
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
if STOP_TRIES=2 PATH="$HOME/blind:$PATH" stop-group 99999999 >output 2>&1; then abort 'a surviving group passed as stopped'; fi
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
must "$command" helper on
has "$config/helper" /var/run/docker.sock
installed 2.43.0-beta
echo unix:///run/user/1000/docker.sock >endpoint
echo /run/user/1000/docker.sock >sockets
must "$command" helper on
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
must "$command"
if grep -F -- '--name ork-worker ' calls | grep -qF docker.sock; then abort 'the worker got the socket'; fi
[ -L "$command" ] || abort 'the command is not linked'
"$command" helper >output || abort 'helper without an argument'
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

# shellcheck disable=SC2034 # Read by safe in check.sh.
names_socket=
