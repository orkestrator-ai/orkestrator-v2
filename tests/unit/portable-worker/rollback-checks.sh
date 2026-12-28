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
