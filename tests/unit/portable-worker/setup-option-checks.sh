# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # bin, command, config, fixture and repo are its own.

# Limits from the first setup on, a failed save, PATH entries and worker-login.
fresh
must sh "$installer" limits 3 unlimited 8192
has "$config/settings" '3 unlimited 8192'
has calls '--cpus 3 --pids-limit 8192'
lacks calls '--memory'
: >calls
printf '%064d\n' 4 >sha
must "$command" update
has calls '--cpus 3 --pids-limit 8192'
lacks calls '--memory'
has "$config/settings" "standard sha256:$(cat sha) 3 unlimited 8192"
printf '%064d\n' 3 >sha
echo 'ok - custom first setup and digest update retain a partially unlimited budget'

for axis in cpu memory pids; do
  : >calls
  id=$(cid)
  echo "$axis" >discard
  if "$command" limits 2 4096m 4096 >output 2>&1; then abort "ignored $axis"; fi
  failure
  has output 'limit-not-enforced'
  has calls '--cgroupns=private'
  lacks calls 'stop '
  [ "$(cid)" = "$id" ] || abort 'ignored limits replaced the worker'
  has "$config/settings" '3 unlimited 8192'
  no_scratch
done
rm discard
touch v1
must "$command" limits 2 4096m 4096
has "$config/settings" '2 4096m 4096'
rm v1
echo 'ok - enforce all finite axes before stopping, including v1 and MiB values'

# Simulate a write failure after boot. Only the settings rename should fail.
mv "$bin/mv" "$bin/real-mv"
cat >"$bin/mv" <<'MV'
#!/bin/sh
case $* in */settings) exit 1 ;; esac
exec real-mv "$@"
MV
chmod +x "$bin/mv"
id=$(cid)
if "$command" limits unlimited >output 2>&1; then abort 'failed save with previous'; fi
has output 'Could not save worker settings. Restored the previous worker.'
[ "$(cid)" = "$id" ] || abort 'failed save lost previous worker'
rm c.ork-worker
if "$command" limits unlimited >output 2>&1; then abort 'failed save without previous'; fi
has output 'Could not save worker settings.'
[ ! -e c.ork-worker ] || abort 'failed save left unlimited worker'
has "$config/settings" '2 4096m 4096'
real-mv "$bin/real-mv" "$bin/mv"

# Interrupted between create and save, with no previous container to restore.
for action in start limits; do
  echo "fedc97 running 2026-12-18T12:00:00Z $repo@sha256:$(cat sha) $(cat v.ork-worker-home) unlimited:unlimited:unlimited" >c.ork-worker
  : >calls
  if [ "$action" = start ]; then
    must "$command"
  else
    must "$command" limits 2 4096m 4096
  fi
  has calls 'rm fedc97'
  has calls '--cpus 2 --memory 4096m --pids-limit 4096'
  has c.ork-worker '2:4096m:4096'
done
field 6 ''
: >calls
must "$command"
lacks calls 'stop '
echo 'ok - settings failure rolls back and interrupted limits reconcile without a previous worker'

fresh
mkdir -p "$fixture/other"
printf '#!/bin/sh\necho other\n' >"$fixture/other/ork-worker"
chmod +x "$fixture/other/ork-worker"
PATH="$fixture/other:$bin" sh "$installer" >output 2>&1 || abort 'setup with another directory on PATH'
has output "another ork-worker comes first on your PATH: $fixture/other/ork-worker"
has output "Run $command instead"
has output 'Worker started.'
fresh
PATH="$HOME/.local/bin:$bin" sh "$installer" >output 2>&1 || abort 'setup with its own directory on PATH'
lacks output 'another ork-worker'
lacks output 'Use that path'
[ ! -e .zshrc ] || abort 'PATH entry added although the command resolves'
echo 'ok - a different ork-worker first on PATH is reported'

fresh
# The literal startup line, not an expansion.
# shellcheck disable=SC2016
entry='export PATH="$PATH:$HOME/.local/bin"'
echo '# own login profile' >.bash_profile
SHELL=/bin/bash sh "$installer" >output 2>&1 || abort 'setup with bash as the login shell'
has .bashrc "$entry"
has .bash_profile "$entry"
has .bash_profile '# own login profile'
[ ! -e .profile ] || abort 'created .profile beside .bash_profile'
[ "$(PATH=$bin sh -c '. "$HOME/.bash_profile"; command -v ork-worker')" = "$command" ] ||
  abort 'login profile does not resolve ork-worker'
SHELL=/bin/bash sh "$installer" >output 2>&1 || abort 'a second setup with bash as the login shell'
[ "$(grep -c 'local/bin' .bash_profile)" = 1 ] || abort 'login profile edited twice'
fresh
SHELL=/bin/bash sh "$installer" >output 2>&1 || abort 'setup with bash and no login profile'
has .profile "$entry"
[ ! -e .bash_profile ] || abort 'created .bash_profile, which would mask .profile'
echo 'ok - Bash login shells find the command without masking an existing profile'

fresh
worker_login 0
has ts-calls 'up --hostname='
has ts-calls '--advertise-tags=tag:ork-worker --accept-dns=false --accept-routes=false --ssh=false'
has ts-calls 'serve --bg --https=443 http://127.0.0.1:38443'
has ts-calls worker-pair
worker_login 0 --ssh
has ts-calls '--ssh=true'
has ts-calls worker-pair
for bad in --ssh=true --no-ssh '--ssh extra' 'extra --ssh'; do
  # Split on purpose: each case is a list of arguments.
  # shellcheck disable=SC2086
  worker_login 2 $bad
  has output 'Usage: worker-login [--ssh]'
  [ ! -s ts-calls ] || abort "worker-login $bad reached tailscale"
done
touch upfail
worker_login 1 --ssh
has ts-calls '--ssh=true'
lacks ts-calls 'serve '
lacks ts-calls worker-pair
rm upfail
if XDG_RUNTIME_DIR=/dev/shm/ork-worker bash "$login" </dev/null >output 2>&1; then abort 'worker-login without a terminal'; fi
has output 'Use docker exec -it from a private terminal.'
echo 'ok - worker-login defaults SSH off, opts in with --ssh, rejects other arguments and stops after a failed sign-in'
