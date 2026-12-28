# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, repo and first are its own.

# The life of one relaxed worker: doctor, updates, limits and damaged state.
fresh
touch relaxed
terminal y 0
has output 'weakens isolation'
[ "$(grep -c 'Allow relaxed mode?' output)" = 1 ] || abort 'expected exactly one prompt'
[ "$(grep -c 'start --check' calls)" = 2 ] || abort 'expected two probes'
[ "$(grep -c 'systempaths=unconfined' calls)" = 2 ] || abort 'expected relaxed probe and launch'
has calls "$first cat /usr/local/share/worker-seccomp.json"
has calls "--security-opt seccomp=$config/seccomp.json --security-opt systempaths=unconfined"
has "$config/settings" "relaxed ${first##*@} unlimited unlimited unlimited"
lacks calls '--cpus'
lacks calls '--memory'
lacks calls '--pids-limit'
no_scratch
# Simulate a worker installed before the unlimited default. Its saved limits
# must survive recreation and image updates until the user resets them.
echo "$(cat v.ork-worker-home) relaxed ${first##*@} 2 4g 4096" >"$config/settings"
: >calls
: >ts-calls
rm c.ork-worker
terminal '' 0
has ts-calls '--ssh=false'
lacks output 'Allow relaxed mode?'
lacks calls 'start --check'
has calls 'systempaths=unconfined'
has calls '--cpus 2 --memory 4g --pids-limit 4096'
echo 'ok - relaxed consent via terminal and saved sandbox on recreation'

# Keep SSH enabled through doctor, update, limits and recreation below.
"$command" ssh on >output 2>&1
has "$config/settings" '2 4g 4096 true'

"$command" doctor >output 2>&1
failure
has output 'Docker: client 29.0.1, engine 29.0.1 linux/arm64 runc (Desktop)'
has output 'seccomp=yes'
has output 'rootless=yes'
has output 'Container: running'
has output 'A worker service exited.'
has output 'relaxed=passed-no-inner-cgroups'
has output 'Tailscale SSH requested: true'
touch suffixed
"$command" doctor >output 2>&1
has output 'Docker: client 20.10.24, engine 20.10.24 linux/arm64'
lacks output dfsg
rm suffixed
echo 'ok - doctor reports only safe metadata, numeric versions and worker milestones'

: >calls
touch unavailable
if "$command" update >output 2>&1; then abort 'failed update'; fi
failure
lacks calls 'stop '
rm unavailable
id=$(cid)
printf '%064d\n' 2 >sha
"$command" update >output 2>&1
has calls "stop $id"
has calls "rename $id ork-worker-previous"
has calls "rm $id"
lacks calls 'volume create ork-worker-home'
has calls 'systempaths=unconfined'
has calls "src=ork-worker-home,dst=/home/bun $repo@sha256:$(cat sha)"
has "$config/settings" "relaxed sha256:$(cat sha)"
has "$config/settings" '2 4g 4096 true'
[ ! -e c.ork-worker-previous ] || abort 'old worker kept after a successful update'
no_scratch
safe
echo 'ok - failed pull preserves worker, update pins new digest on same volume'

: >calls
touch none.release
"$command" update >output 2>&1
has output 'No worker release is published for this channel yet. Keeping the current one.'
lacks calls 'stop '
lacks calls 'worker:2.42.1-beta'
has "$config/settings" "relaxed sha256:$(cat sha)"
rm none.release
"$command" update >output 2>&1
has output 'already uses the newest release'
lacks calls 'rename '
echo 'ok - update keeps the worker when its channel has no release, or none newer'

: >calls
id=$(cid)
printf '%064d\n' 3 >sha
cat sha >candidatefail
if "$command" update >output 2>&1; then abort 'candidate failed its probe'; fi
failure
has output 'failed the relaxed sandbox check (timeout). Keeping your current worker.'
lacks calls "stop $id"
has "$config/settings" "relaxed sha256:$(printf '%064d' 2)"
rm candidatefail
echo 'ok - update checks the candidate before touching the running worker'

for fault in bootfail createfail; do
  : >calls
  id=$(cid)
  touch "$fault"
  if "$command" update >output 2>&1; then abort "replacement $fault"; fi
  failure
  has output 'The new worker did not start. Restored the previous worker.'
  [ "$(cid)" = "$id" ] || abort 'previous worker not restored'
  has c.ork-worker "running"
  has c.ork-worker "$repo@sha256:$(printf '%064d' 2)"
  [ ! -e c.ork-worker-previous ] || abort 'old worker left aside'
  has "$config/settings" "relaxed sha256:$(printf '%064d' 2) 2 4g 4096 true"
  if [ "$fault" = bootfail ]; then has output 'Replacement worker logs (filtered):'; fi
  rm "$fault"
done
echo 'ok - a replacement that fails to create or boot restores the previous worker and digest'

# An update interrupted before it saved the new digest.
: >calls
id=$(cid)
"$command" stop >output 2>&1
mv c.ork-worker c.ork-worker-previous
echo "fedc99 running 2026-12-18T12:00:00Z $repo@sha256:$(cat sha) $(cat v.ork-worker-home)" >c.ork-worker
"$command" >output 2>&1
has output 'Put the previous worker back after an interrupted update.'
has calls 'rm -f fedc99'
has calls "rename $id ork-worker"
has calls "start $id"
[ "$(cid)" = "$id" ] || abort 'interrupted update not rolled back'
# An update interrupted after it saved the new digest.
field 2 exited
mv c.ork-worker c.ork-worker-previous
echo "fedc98 running 2026-12-18T12:00:00Z $repo@sha256:$(printf '%064d' 2) $(cat v.ork-worker-home)" >c.ork-worker
"$command" >output 2>&1
has calls "rm -f $id"
[ "$(cid)" = fedc98 ] || abort 'committed replacement not kept'
[ ! -e c.ork-worker-previous ] || abort 'old worker kept after a committed update'
echo 'ok - an interrupted update resolves to the container its saved digest names'

: >calls
rm c.ork-worker
printf '%064d\n' 2 >sha
"$command" update >output 2>&1
has output 'already uses the newest release'
lacks calls 'stop '
has calls "src=ork-worker-home,dst=/home/bun $repo@sha256:$(printf '%064d' 2)"
: >calls
rm c.ork-worker
printf '%064d\n' 3 >sha
"$command" update >output 2>&1
lacks calls 'stop '
lacks calls 'rename '
has calls "src=ork-worker-home,dst=/home/bun $repo@sha256:$(cat sha)"
has "$config/settings" "relaxed sha256:$(cat sha) 2 4g 4096 true"
echo 'ok - update with a missing container recreates it on the same volume and repins'

: >calls
id=$(cid)
for bad in 0 99999999999999 --privileged 2.5; do
  if "$command" limits "$bad" 16g 4096 >output 2>&1; then abort 'invalid CPU'; fi
done
if "$command" limits 2 0g 4096 >output 2>&1; then abort 'invalid memory'; fi
if "$command" limits 2 12g -1 >output 2>&1; then abort 'invalid processes'; fi
"$command" limits >output 2>&1
has output 'Saved limits: CPUs=2 memory=4g pids=4096'
has output 'Changing limits restarts the worker'
lacks calls 'stop '
lacks calls 'run '
touch bootfail
if "$command" limits unlimited >output 2>&1; then abort 'failed limits change'; fi
failure
has output 'Settings: relaxed, CPUs=2 memory=4g pids=4096'
rm bootfail
[ "$(cid)" = "$id" ] || abort 'limits change lost previous worker'
has "$config/settings" "relaxed sha256:$(cat sha) 2 4g 4096"
: >calls
"$command" limits unlimited >output 2>&1
has calls "stop $id"
has calls 'start --check'
has calls 'systempaths=unconfined'
has calls 'src=ork-worker-home,dst=/home/bun'
lacks calls 'pull ghcr'
lacks calls '--cpus'
lacks calls '--memory'
lacks calls '--pids-limit'
has "$config/settings" "relaxed sha256:$(cat sha) unlimited unlimited unlimited true"
"$command" doctor >output 2>&1
has output 'CPUs=unlimited memory=unlimited pids=unlimited'
safe
no_scratch
echo 'ok - changing limits validates before stopping and commits only after boot'

: >calls
id=$(cid)
"$command" limits unlimited >output 2>&1
lacks calls 'stop '
"$command" stop >output 2>&1
mv c.ork-worker c.ork-worker-previous
echo "fedc97 running 2026-12-18T12:00:00Z $repo@sha256:$(cat sha) $(cat v.ork-worker-home) 8:24g:8192" >c.ork-worker
"$command" >output 2>&1
[ "$(cid)" = "$id" ] || abort 'uncommitted limits survived an interruption'
"$command" limits unlimited 24g 8192 >output 2>&1
has calls '--memory 24g --pids-limit 8192'
has "$config/settings" 'unlimited 24g 8192'
lacks calls '--cpus'
rm c.ork-worker
: >calls
"$command" >output 2>&1
has calls '--memory 24g --pids-limit 8192'
lacks calls '--cpus'
: >calls
"$command" limits default >output 2>&1
has calls '--name ork-worker'
lacks calls '--cpus'
lacks calls '--memory'
lacks calls '--pids-limit'
has "$config/settings" 'unlimited unlimited unlimited true'
# A recreated worker signs in with the saved SSH choice.
: >ts-calls
rm c.ork-worker
terminal '' 0
has ts-calls '--ssh=true'
has output 'Tailscale SSH: ssh bun@ork-worker.example.ts.net'
echo 'ok - limits and SSH survive recreation, interrupted replacement and reset'

: >calls
rm "$config/seccomp.json"
if "$command" >output 2>&1; then abort 'missing seccomp profile'; fi
failure
has output 'The saved seccomp profile is missing.'
lacks calls 'run '
echo '{}' >"$config/seccomp.json"
cat "$config/settings" >settings.saved
awk '{ $7 = "secret-canary"; print }' settings.saved >"$config/settings"
if "$command" ssh on >output 2>&1; then abort 'invalid SSH setting'; fi
failure
has output 'Saved worker settings are invalid.'
echo 'secret-canary relaxed nonsense' >"$config/settings"
if "$command" doctor >output 2>&1; then abort 'invalid settings in doctor'; fi
failure
has output 'Saved worker settings are invalid.'
if "$command" >output 2>&1; then abort 'invalid settings in start'; fi
failure
has output 'Saved worker settings are invalid.'
mv settings.saved "$config/settings"
echo 'ok - corrupt saved state stops with diagnostics'

: >calls
field 5 foreign
if "$command" stop >output 2>&1; then abort 'foreign container'; fi
failure
lacks calls 'stop '
lacks calls 'logs '
rm c.ork-worker v.ork-worker-home
if "$command" >output 2>&1; then abort 'missing volume'; fi
failure
lacks calls 'volume create'
lacks calls 'run '
echo 'ok - foreign container and lost volume are left alone'
