# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, repo and host_path are its own.

for fault in bootfail createfail activatefail backendfail; do
  installed 2.43.0-beta
  publish release 2 '2.43.1-beta full'
  id=$(cid)
  echo 2.43.1-beta >"$fault"
  # SSH is off, but the daemon missed that. The restored worker must not.
  echo true >live-ssh
  if "$command" update >output 2>&1; then abort "update with $fault"; fi
  failure
  has output 'Restored the previous worker.'
  [ "$(cid)" = "$id" ] || abort 'previous container not restored'
  on_release 1 2.43.0-beta
  kept_access
  environments_run
  settled
  if cmp -s "$command" released-command; then abort 'command updated by a failed update'; fi
  rm "$fault"
  "$command" update >output 2>&1 || abort "update after $fault"
  on_release 2 2.43.1-beta
done
echo 2.43.0-beta >backend
id=$(cid)
for fault in activatefail backendfail; do
  echo 2.43.1-beta >"$fault"
  echo true >live-ssh
  if "$command" update >output 2>&1; then abort "backend update with $fault"; fi
  failure
  has output 'The backend did not start on 2.43.1-beta. Restored 2.43.0-beta.'
  [ "$(cid)" = "$id" ] || abort 'container replaced by a backend update'
  on_release 2 2.43.0-beta
  kept_access
  environments_run
  settled
  rm "$fault"
done
echo 'ok - a failed update restores container, backend, access and environments, and exits with an error'

# Only an image that has the readiness step can pass it, and must.
for code in 126 127; do
  installed 2.43.0-beta
  publish release 2 '2.43.1-beta full'
  echo "$code 2.43.1-beta" >readyexit
  if "$command" update >output 2>&1; then abort "readiness step exited $code"; fi
  failure
  has output 'The new worker backend did not become ready. Restored the previous worker.'
  on_release 1 2.43.0-beta
  kept_access
  environments_run
  settled
done
echo 'ok - a readiness step that cannot run fails a full update'

# Neither the new nor the previous backend comes up. Say so, and keep what the
# next run needs.
for part_behind in container backend; do
  installed 2.43.0-beta
  if [ "$part_behind" = container ]; then
    publish release 2 '2.43.1-beta full'
  else
    publish release 1 '2.43.0-beta full'
    echo 2.42.0-beta >backend
  fi
  touch neverready
  if "$command" update >output 2>&1; then abort 'update with no working backend'; fi
  failure
  has output 'did not come back either. Run ork-worker to retry.'
  lacks output 'Restored'
  [ -s "$config/environments" ] || abort 'the environments to start were forgotten'
  sound
  rm neverready
  "$command" >output 2>&1 || abort 'retry after a failed rollback'
  kept_access
  environments_run
  settled
done
echo 'ok - a rollback whose backend does not answer is not reported as restored'

# A replacement that Docker cannot remove may still run on the volume.
installed 2.43.0-beta
publish release 2 '2.43.1-beta full'
id=$(cid)
echo 2.43.1-beta >backendfail
touch rmfail
if "$command" update >output 2>&1; then abort 'update with a stuck replacement'; fi
failure
has output 'It could not be removed either, so nothing was restored.'
lacks calls 'worker-admin restore'
[ -f "$config/update" ] || abort 'the record of the update was dropped'
[ -f c.ork-worker-previous ] || abort 'the previous worker was not kept aside'
: >calls
if "$command" >output 2>&1; then abort 'recovery with a stuck replacement'; fi
lacks calls 'worker-admin restore'
sound
rm rmfail
"$command" >output 2>&1
[ "$(cid)" = "$id" ] || abort 'previous container not restored'
on_release 1 2.43.0-beta
kept_access
environments_run
settled
echo 'ok - nothing is restored while a failed replacement may still run'

# An inner engine that cannot list its containers stops an update in time.
for step in update backend limits; do
  installed 2.43.0-beta
  publish release 1 '2.43.0-beta full'
  case $step in
    update) publish release 2 '2.43.1-beta full'; set -- update ;;
    backend) echo 2.42.0-beta >backend; set -- update ;;
    limits) set -- limits 2 4g 4096 ;;
  esac
  touch listfail
  cp "$config/settings" settings.before
  if "$command" "$@" >output 2>&1; then abort "$step without the list of environments"; fi
  failure
  has output 'Could not list the running environments, so the worker was not stopped.'
  if grep -q '^stop ' calls; then abort "$step stopped the worker"; fi
  cmp -s "$config/settings" settings.before || abort "$step changed the settings"
  environments_run
  settled
done
# Stopping first is the way on. A reset never waits for the list.
"$command" stop >output 2>&1
"$command" limits 2 4g 4096 >output 2>&1
has "$config/settings" ' 2 4g 4096 '
"$command" reset --yes >output 2>&1
has output 'Could not list the running environments. Check them after this.'
if cmp -s token token.before; then abort 'the reset kept the token'; fi
settled
echo 'ok - an unreadable list of environments stops an update before the worker, but not a reset'

# SSH off is a revocation. It holds from the first moment of the next start.
installed 2.43.0-beta
"$command" ssh on >output 2>&1
"$command" stop >output 2>&1
"$command" ssh off >output 2>&1
has output 'Takes effect when the worker next starts.'
[ "$(cat live-ssh)" = false ] || abort 'the stopped worker kept SSH on'
"$command" >output 2>&1
settled
# A live change that failed is made up for before any later start.
"$command" ssh on >output 2>&1
publish release 2 '2.43.1-beta full'
echo 2.43.1-beta >backendfail
touch sshfail
if "$command" ssh off >output 2>&1; then abort 'live SSH failure ignored'; fi
rm sshfail
[ "$(cat live-ssh)" = true ] || abort 'the fixture daemon changed SSH'
if "$command" update >output 2>&1; then abort 'update with backendfail'; fi
has output 'Restored the previous worker.'
[ "$(cat live-ssh)" = false ] || abort 'a rolled back worker has SSH on'
on_release 1 2.43.0-beta
settled
# When the setting cannot be written, nothing starts.
"$command" ssh on >output 2>&1
"$command" stop >output 2>&1
touch sshvolumefail
if "$command" ssh off >output 2>&1; then abort 'offline SSH failure ignored'; fi
failure
has output 'SSH setting saved, but not yet applied to the stopped worker.'
: >calls
if "$command" >output 2>&1; then abort 'started without the SSH setting'; fi
failure
has output 'so the worker was not started'
lacks calls 'start abcdef'
rm sshvolumefail backendfail
"$command" >output 2>&1
[ "$(cat live-ssh)" = false ] || abort 'SSH still on'
settled
echo 'ok - ssh off holds for a stopped worker, after a failed live change and through a rollback'

# The first container never seeded the volume, and neither does its update.
installed 2.43.0-beta
"$command" stop >output 2>&1
rm backend token signin paired inner
publish release 2 '2.43.1-beta full'
touch bootfail
if "$command" update >output 2>&1; then abort 'update of an empty volume'; fi
failure
has output 'Restored the previous worker.'
on_release 1 2.43.0-beta
settled
rm bootfail
"$command" >output 2>&1
"$command" update >output 2>&1
on_release 2 2.43.1-beta
settled
echo 'ok - a failed update of a volume without a release restores the previous worker'

# The container and backend are committed, but the command could not follow.
installed 2.43.0-beta
publish release 2 '2.43.1-beta full'
touch commandfail
if "$command" update >output 2>&1; then abort 'command refresh failure ignored'; fi
failure
on_release 2 2.43.1-beta
[ -f "$config/refresh" ] || abort 'the owed refresh was forgotten'
"$command" >output 2>&1
has output 'The ork-worker command is still from an earlier release.'
rm commandfail
"$command" >output 2>&1
has output 'Updated the ork-worker command.'
cmp -s "$command" released-command || abort 'an ordinary run did not finish the refresh'
on_release 2 2.43.1-beta
settled
# A newer download makes an owed refresh obsolete.
touch "$config/refresh"
sh "$installer" stop >output 2>&1
lacks output 'Updated the ork-worker command.'
settled
echo 'ok - a committed update keeps trying to refresh the command'
