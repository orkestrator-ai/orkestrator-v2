# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, repo and host_path are its own.

installed 2.43.0-beta
echo beta >channel
publish beta 2 '2.43.1-beta full'
publish release 3 '2.44.0-alpha.1 full'
"$command" ssh on >output 2>&1
: >ts-calls
attended '' 0 update
on_release 2 2.43.1-beta
kept_access
environments_run
settled
cmp -s "$command" released-command || abort 'command not refreshed from the image'
has output 'Update channel: Beta.'
has output 'The container, backend and ork-worker command are on 2.43.1-beta.'
has output 'kept its Tailscale sign-in and pairing'
has ts-calls 'set --ssh=true'
lacks output 'https://login.tailscale.com/'
lacks output orkpair_
lacks calls worker-pair
has output 'Skipping 2.44.0-alpha.1, which this update channel does not accept.'
lacks calls 'volume rm ork-worker-home'
# The backend changes only between the old and the new container.
[ "$(grep -nE '^(stop|run .*worker-admin activate|run .*--name ork-worker )' calls | awk '{ print $1 }' |
  sed 's/^[0-9]*://' | tr '\n' ' ')" = 'stop run run ' ] || abort 'unexpected order of the update'
echo 'ok - one update brings container, backend and command to one release and keeps access'

: >calls
"$command" update >output 2>&1
has output 'already uses the newest release'
has output 'The container, backend and ork-worker command are on 2.43.1-beta.'
lacks output 'Updated the ork-worker command.'
lacks calls 'stop '
echo 2.43.0-beta >backend
id=$(cid)
"$command" update >output 2>&1
has output 'Updating the backend from 2.43.0-beta to 2.43.1-beta'
[ "$(cid)" = "$id" ] || abort 'a backend update replaced the container'
on_release 2 2.43.1-beta
kept_access
environments_run
settled
: >calls
sed 3d released-command >"$command"
"$command" update >output 2>&1
has output 'Updated the ork-worker command.'
cmp -s "$command" released-command || abort 'an older command was not refreshed'
[ -x "$command" ] || abort 'the refreshed command is not executable'
lacks calls 'stop '
# A cut-off copy never replaces a working command.
sed 3d released-command >"$command"
touch cutcommand
if "$command" update >output 2>&1; then abort 'cut-off command'; fi
failure
has output 'the ork-worker command could not be updated'
cmp -s "$command" released-command && abort 'cut-off command installed'
sh -n "$command" || abort 'the command was damaged'
echo 'ok - a part that is behind on its own is updated, and nothing else restarts'

for restart in stop missing limits; do
  : >ts-calls
  signed_in
  case $restart in
    stop) "$command" stop >output 2>&1; "$command" ssh off >output 2>&1; attended '' 0 ;;
    missing) "$command" ssh on >output 2>&1; rm c.ork-worker; attended '' 0 ;;
    limits) attended '' 0 limits 2 4g 4096 ;;
  esac
  kept_access
  settled
  has output 'kept its Tailscale sign-in and pairing'
  lacks output orkpair_
  if [ "$restart" = stop ]; then has ts-calls 'set --ssh=false'; else has ts-calls 'set --ssh=true'; fi
done
environments_run
echo offline >signin
"$command" >output 2>&1
has output 'Tailscale has not connected yet'
signed_in
attended '' 0 pair
has output 'Gateway token of that machine: orkpair_'
kept_access
# Either half can be missing on its own.
rm paired
attended '' 0
has output 'Gateway token of that machine: orkpair_'
echo 'ok - restart, recreation and limits keep access and apply the saved SSH choice'

installed 2.43.0-beta
publish release 2 '2.43.1-beta full'
echo 2.43.9-beta >backend
touch keepnewer
"$command" update >output 2>&1
on_release 2 2.43.9-beta
has output 'The backend keeps 2.43.9-beta.'
settled
echo 'ok - a newer backend keeps its release under a newer container'

installed 2.43.0-beta
publish release 2 '2.43.1-beta full'
touch envfail
if "$command" update >output 2>&1; then abort 'environment failure ignored'; fi
failure
has output '1 of 2 container environments did not start again.'
on_release 2 2.43.1-beta
settled
installed 2.43.0-beta
publish release 2 '2.43.1-beta full'
rm inner
"$command" update >output 2>&1
lacks calls start-environments
[ ! -s inner ] || abort 'stopped environments were started'
echo 'ok - only environments that were running start again, and a failure is reported'

# Releases from before full updates keep access in memory only.
legacy 2.43.0-beta
publish release 2 '2.43.1-beta full'
attended '' 0 update
has output 'needs one last sign-in and pairing'
has output 'Gateway token of that machine: orkpair_'
on_release 2 2.43.1-beta
signed_in
publish release 3 '2.43.2-beta full'
attended '' 0 update
lacks output 'one last sign-in'
lacks output orkpair_
kept_access
on_release 3 2.43.2-beta
legacy 2.43.0-beta
publish release 2 2.43.1-beta
"$command" update >output 2>&1
has output 'predates full updates. Only the container changes.'
has output 'Start them in Orkestrator.'
lacks calls 'worker-admin activate'
on_release 2 2.43.0-beta
settled
echo 'ok - the first update from an older release asks for one last sign-in, later ones do not'

installed 2.43.0-beta
echo 'garbage secret-canary' >"$config/update"
: >calls
if "$command" >output 2>&1; then abort 'damaged update record'; fi
failure
has output 'The record of an unfinished update is damaged.'
lacks calls 'stop '
rm "$config/update"
attended n 1 reset
has output 'Nothing was changed.'
if "$command" reset >output 2>&1; then abort 'unattended reset without --yes'; fi
has output 'pass ork-worker reset --yes'
kept_access
lacks calls 'stop '
attended y 0 reset
has output 'Remove it in the Tailscale admin console under Machines.'
has output 'https://login.tailscale.com/a/fixture'
has output 'Gateway token of that machine: orkpair_'
if cmp -s token token.before; then abort 'the old token still works'; fi
if [ -f signin ] || [ -f paired ]; then abort 'the saved sign-in survived a reset'; fi
lacks calls 'volume rm'
environments_run
settled
signed_in
touch forgetfail
if "$command" reset --yes >output 2>&1; then abort 'failed reset'; fi
failure
has output 'Run ork-worker to finish the reset.'
rm forgetfail
: >calls
"$command" >output 2>&1
if cmp -s token token.before; then abort 'an unfinished reset was forgotten'; fi
[ "$(grep -nE '^start |worker-admin forget' calls | sed 's/^[0-9]*://' | awk 'NR == 1 { print $1 }')" = run ] ||
  abort 'the worker started before the reset finished'
settled
echo 'ok - reset needs consent, removes only the saved access and finishes after a failure'
