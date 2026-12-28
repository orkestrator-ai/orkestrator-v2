# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, repo and host_path are its own.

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
