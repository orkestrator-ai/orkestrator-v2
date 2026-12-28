# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # bin, command, config, repo and first are its own.

fresh
mv "$bin/docker" "$bin/disabled"
if sh <"$installer" >output 2>&1; then abort 'missing docker'; fi
failure
has output 'Docker is missing'
mv "$bin/disabled" "$bin/docker"
touch offline
if "$command" >output 2>&1; then abort 'offline docker'; fi
failure
has output 'engine unavailable'
echo 'ok - missing and stopped Docker'

fresh
echo secret-canary >sha
if sh "$installer" >output 2>&1; then abort 'malformed digest'; fi
failure
has output 'could not verify the pulled worker digest'
lacks calls 'run '
printf '%064d\n' 1 >sha
echo 'ok - unverifiable pull fails before any image runs'

fresh
if sh "$installer" ssh on >output 2>&1; then abort 'ssh on before setup'; fi
failure
has output 'Run ork-worker to set up this host first.'
if "$command" ssh >output 2>&1; then abort 'ssh status before setup'; fi
failure
has output 'Run ork-worker to set up this host first.'
[ ! -e "$config/settings" ] || abort 'ssh before setup saved settings'
lacks calls 'pull '
lacks calls 'run '
no_exec
lacks calls 'volume create'
echo 'ok - ssh before setup refuses without creating anything'

fresh
touch bootstrap race
terminal '' 0
has calls 'worker:release'
has calls 'worker:2.42.1-beta'
has calls '--network none --mount type=volume,src=ork-worker-probe-'
has calls ",dst=/home/bun $first start --check"
no_scratch
lacks calls --security-opt
has calls "src=ork-worker-home,dst=/home/bun $first"
has output 'https://login.tailscale.com/a/fixture'
has output 'Settings → Machines.'
has output 'New worker: choose Add machine → Tailscale / HTTPS'
has output 'Address and connection'
has output 'Machine name or HTTPS address: https://ork-worker.example.ts.net'
has output 'Gateway token of that machine: orkpair_'
lacks output 'Backend still starting'
has "$config/settings" "standard ${first##*@} unlimited unlimited unlimited"
lacks calls '--cpus'
lacks calls '--memory'
lacks calls '--pids-limit'
[ ! -e "$config/pending" ] || abort 'pending label kept after setup'
[ ! -e "$config/lock" ] || abort 'lock kept after setup'
[ -f ready ] || abort 'backend readiness'
[ "$(grep -c 'worker-pair' calls)" = 2 ] || abort 'retry after backend restart'
echo 'ok - bootstrap, standard sandbox, TTY login, delayed backend and pairing'

has ts-calls '--ssh=false'
lacks output 'ssh bun@'
: >calls
: >ts-calls
if "$command" ssh yes >output 2>&1; then abort 'invalid ssh switch'; fi
has output 'Usage: ork-worker ssh'
[ ! -s calls ] || abort 'invalid ssh command touched Docker'
"$command" ssh on >output 2>&1
safe
has ts-calls '--socket=/dev/shm/ork-worker/ts.sock set --ssh=true'
has output 'Tailscale SSH enabled'
lacks calls 'worker-pair'
lacks calls 'stop '
lacks calls 'run '
: >ts-calls
terminal '' 0
has ts-calls '--ssh=true'
has output 'ssh bun@ork-worker.example.ts.net'
touch sshfail
if "$command" ssh off >output 2>&1; then abort 'live SSH failure ignored'; fi
failure
has output 'live change was not confirmed'
rm sshfail
"$command" ssh >output 2>&1
has output 'Tailscale SSH requested: false'
has output 'Tailscale SSH in running worker: true'
has calls 'bash -eo pipefail -c'
safe
# Only a JSON boolean is a definite state. Strings that look like one, null,
# a missing field, objects and unparseable output are all unknown, and no
# other content of the record leaves the worker.
for record in '{"RunSSH":"false"}' '{"RunSSH":"true"}' '{"RunSSH":null}' '{}' \
  '{"RunSSH":{"secret-canary":false}}' 'secret-canary false'; do
  printf '%s\n' "$record" >prefs
  "$command" ssh >output 2>&1
  has output 'Tailscale SSH in running worker: unknown'
  safe
done
rm prefs
# A query that printed a complete record and then failed is not evidence.
touch prefsfail
"$command" ssh >output 2>&1
has output 'Tailscale SSH in running worker: unknown'
rm prefsfail
"$command" ssh off >output 2>&1
has output 'Tailscale SSH disabled'
has ts-calls 'set --ssh=false'
safe
"$command" ssh >output 2>&1
has output 'Tailscale SSH in running worker: false'
safe
for busy in paused restarting; do
  field 2 "$busy"
  : >calls
  if "$command" ssh on >output 2>&1; then abort "ssh on a $busy worker"; fi
  failure
  has output 'Wait for the worker to be running or stopped before changing SSH.'
  has "$config/settings" 'unlimited unlimited unlimited false'
  no_exec
  lacks calls 'unpause '
  lacks calls 'start '
done
field 2 exited
: >calls
"$command" ssh on >output 2>&1
has output 'Takes effect when the worker next starts.'
no_exec
lacks calls 'start '
field 2 running
field 5 foreign
if "$command" ssh on >output 2>&1; then abort 'ssh on an unowned worker'; fi
failure
no_exec
field 5 "$(cat v.ork-worker-home)"
"$command" ssh off >output 2>&1
echo 'ok - opt-in SSH settings, relaunch, live status, failed live change, busy worker and ownership'

: >calls
terminal '' 0
lacks output 'https://login.tailscale.com/'
lacks calls 'start --check'
lacks calls 'run '
lacks calls 'pull '
lacks calls 'start abcdef'
has calls 'worker-pair'
has output 'Worker already added: open that machine'
has output 'Address and connection'
"$command" stop >output 2>&1
has calls 'stop abcdef'
"$command" >output 2>&1
has calls 'start abcdef'
has calls 'logs --since'
lacks output orkpair_
: >calls
rm c.ork-worker
"$command" >output 2>&1
has calls "src=ork-worker-home,dst=/home/bun $first"
lacks calls 'start --check'
lacks calls 'exec -'
lacks calls 'worker-pair'
lacks calls 'pull '
safe
echo 'ok - repeat while running, stopped and missing, with no pairing when redirected'

touch failpair
terminal '' 1
failure
has output 'could not issue a pairing code'
rm failpair
echo 'ok - pairing failure suppresses partial output'

: >calls
field 2 dead
id=$(cid)
"$command" >output 2>&1
has calls "rm -f $id"
has calls "src=ork-worker-home,dst=/home/bun $first"
lacks calls 'volume create'
field 2 paused
id=$(cid)
"$command" >output 2>&1
has calls "unpause $id"
lacks calls "start $id"
echo 'ok - dead container recreated on the same volume, paused one resumed'

: >calls
touch bootfail
rm c.ork-worker
if "$command" >output 2>&1; then abort 'exited worker reported as started'; fi
failure
has output 'The worker stopped during startup.'
lacks output 'Worker started.'
no_exec
rm bootfail
"$command" >output 2>&1
has output 'Worker started.'
has calls "start $(cid)"
echo 'ok - an unattended start fails when the worker exits during boot'

: >calls
ln -s "$$" "$config/lock"
if "$command" >output 2>&1; then abort 'concurrent run'; fi
has output 'Another ork-worker run is in progress'
[ ! -s calls ] || abort 'a second run touched Docker while the lock was held'
[ "$(readlink "$config/lock")" = "$$" ] || abort 'a refused run released the holder lock'
rm "$config/lock"
ln -s 99999999 "$config/lock"
"$command" >output 2>&1
has output 'Worker started.'
[ ! -e "$config/lock" ] || abort 'stale lock not replaced and released'
echo 'ok - a held lock refuses a second run before any Docker call; a stale one is replaced'

# The worker has the saved image while another run recreated the old one.
: >calls
printf '%064d\n' 9 >other
field 4 "$repo@sha256:$(cat other)"
id=$(cid)
"$command" >output 2>&1
has output 'does not match the saved image'
has calls "stop $id"
has calls "rm $id"
has calls "src=ork-worker-home,dst=/home/bun $first"
grep -qF "$first" c.ork-worker || abort 'container image differs from settings'
rm other
echo 'ok - a container that does not match the saved image is recreated from it'

fresh
touch failinspect
if sh "$installer" >output 2>&1; then abort 'transient inspect failure'; fi
failure
has output 'Cannot use ork-worker-home'
read -r label <"$config/pending"
[ "$(cat v.ork-worker-home)" = "$label" ] || abort 'pending label does not match the volume'
"$command" >output 2>&1
has output 'Worker started.'
has "$config/settings" "$label standard"
[ ! -e "$config/pending" ] || abort 'pending label kept after setup'
fresh
echo foreign >v.ork-worker-home
if sh "$installer" >output 2>&1; then abort 'foreign volume'; fi
failure
lacks calls '--name ork-worker'
echo 'ok - interrupted first setup resumes with its own volume, a foreign one is refused'

fresh
touch tunfail
if sh "$installer" --accept-relaxed >output 2>&1; then abort 'tun failure'; fi
failure
has output 'Relaxed mode cannot fix this'
has output 'standard=failed-tun-unavailable relaxed=skipped'
lacks output 'Relaxed mode allows'
lacks calls 'systempaths=unconfined'
lacks calls 'worker-seccomp'
echo 'ok - relaxed mode is never offered for a failure it cannot fix'

fresh
touch relaxed noprofile
if sh "$installer" --accept-relaxed >output 2>&1; then abort 'empty seccomp profile'; fi
failure
has output 'Could not extract the worker seccomp policy.'
lacks calls 'systempaths=unconfined'
[ ! -e "$config/seccomp.json" ] || abort 'empty seccomp profile saved'
echo 'ok - an empty seccomp extraction stops setup'

fresh
touch relaxed
terminal n 1
failure
has output 'Allow relaxed mode? [y/N]'
has output 'relaxed=declined'
lacks calls 'worker-seccomp'
lacks calls '--name ork-worker'
echo 'ok - declined relaxed mode'

fresh
touch relaxed neither
if sh "$installer" >output 2>&1; then abort 'missing consent'; fi
failure
lacks calls 'worker-seccomp'
has output 'relaxed=declined'
if sh "$installer" --accept-relaxed >output 2>&1; then abort 'both probes failed'; fi
failure
has output 'standard=failed-namespace-denied relaxed=failed-proc-mount-failed'
lacks calls '--name ork-worker'
no_scratch
"$command" doctor >output 2>&1
failure
has output 'relaxed=failed-proc-mount-failed'
echo 'ok - both probes failed, diagnostics retained'

rm neither
"$command" --accept-relaxed >output 2>&1
has calls 'systempaths=unconfined'
lacks output 'Allow relaxed mode?'
lacks output orkpair_
lacks calls 'worker-pair'
safe
echo 'ok - unattended consent starts without disclosing a pairing code'
