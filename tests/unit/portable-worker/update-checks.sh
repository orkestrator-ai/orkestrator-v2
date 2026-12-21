# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture and the helpers.
# shellcheck disable=SC2154 # command, config, repo and host_path are its own.

# publish TAG NUMBER RELEASE: a tag, the digest it names and what that holds.
publish() {
  printf '%064d\n' "$2" >"t.$1"
  echo "$3" >"r.$(printf '%064d' "$2")"
}
image() { printf 'sha256:%064d' "$1"; }
# A worker on image 1 that is signed in and paired, with two environments.
installed() {
  fresh
  printf '%064d\n' 1 >sha
  echo "$1 full" >"r.$(printf '%064d' 1)"
  sh "$installer" >output 2>&1 || abort 'setup'
  signed_in
  sed '2a\
# next release' "$command" >released-command
  : >calls
  : >ts-calls
}
# The same worker on an image from before full updates.
legacy() {
  installed "$1"
  echo "$1" >"r.$(printf '%064d' 1)"
  rm -f token signin paired
}
signed_in() {
  echo saved >signin
  touch paired
  printf '%s\n' env-a env-b >inner
  cat token >token.before
}
# Run ork-worker with fixed words as arguments under a terminal.
attended() {
  answer=$1
  expected=$2
  shift 2
  export test_path="$PATH"
  # shellcheck disable=SC2016
  printf '%s\n' '#!/bin/sh' 'PATH=$test_path SHELL=/bin/zsh' 'export PATH SHELL' \
    "\"\$HOME/.local/bin/ork-worker\" $*" 'echo "$?" >status' >run
  in_pty "$answer" run
  [ "$(cat status)" = "$expected" ] || abort "ork-worker $* exited $(cat status)"
  safe
}
# container image, backend and command, as three separate facts.
on_release() {
  has c.ork-worker "running"
  has c.ork-worker "$repo@$(image "$1")"
  has "$config/settings" "$(image "$1")"
  [ "$(cat backend)" = "$2" ] || abort "backend is $(cat backend), not $2"
}
kept_access() {
  cmp -s token token.before || abort 'the gateway token changed'
  if [ ! -f signin ] || [ ! -f paired ]; then abort 'the sign-in or pairing was lost'; fi
}
environments_run() { [ "$(sort inner | tr '\n' ' ')" = 'env-a env-b ' ] || abort 'environments not running'; }
settled() {
  for leftover in c.ork-worker-previous c.ork-worker-task "$config/update" "$config/environments" \
    "$config/reset" "$config/lock"; do
    if [ -e "$leftover" ] || [ -L "$leftover" ]; then abort "$leftover left behind"; fi
  done
  [ ! -e shared ] || abort 'two containers shared the volume'
}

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
lacks calls 'worker:release'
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

# channel, current release, expected image and backend
while IFS=' ' read -r channel from number to <&3; do
  installed "$from"
  echo "$channel" >channel
  publish latest 2 '2.42.9 full'
  publish beta 3 '2.43.1-beta full'
  publish release 4 '2.44.0-alpha.1 full'
  "$command" update >output 2>&1 || abort "update on $channel from $from"
  on_release "$number" "$to"
  kept_access
  settled
done 3<<'CASES'
stable 2.42.0 2 2.42.9
stable 2.43.0-beta 1 2.43.0-beta
stable 2.43.0 1 2.43.0
beta 2.42.0 3 2.43.1-beta
beta 2.43.1 1 2.43.1
beta 2.43.10-beta 1 2.43.10-beta
beta 2.44.0-alpha 1 2.44.0-alpha
unstable 2.43.1-beta 4 2.44.0-alpha.1
unstable 2.44.0-alpha.1 4 2.44.0-alpha.1
unstable 2.44.0-beta 1 2.44.0-beta
CASES
# Beta takes a newer stable release.
installed 2.43.0-beta
echo beta >channel
publish beta 2 '2.43.1 full'
"$command" update >output 2>&1
on_release 2 2.43.1
# Without a beta tag, an alpha in the general tag is skipped.
installed 2.42.0-beta
echo beta >channel
touch none.beta
publish release 4 '2.44.0-alpha.1 full'
publish latest 2 '2.42.9 full'
"$command" update >output 2>&1
has output 'Skipping 2.44.0-alpha.1, which this update channel does not accept.'
on_release 2 2.42.9
echo 'ok - each channel installs only what it accepts and nothing is downgraded'

installed 2.42.0
touch nochannel
publish latest 2 '2.42.9 full'
publish beta 3 '2.43.1-beta full'
publish release 4 '2.44.0-alpha.1 full'
"$command" update >output 2>&1
has output "Could not read this machine's update channel. Checking Stable releases only."
lacks calls 'worker:beta'
lacks calls 'worker:release'
on_release 2 2.42.9
safe
rm nochannel
echo 'nightly secret-canary' >channel
"$command" update >output 2>&1
has output 'Checking Stable releases only.'
safe
echo 'ok - an unreadable channel falls back to Stable and says so'

installed 2.43.0-beta
publish release 2 '2.43.1-beta full'
echo 2.43.9-beta >backend
touch keepnewer
"$command" update >output 2>&1
on_release 2 2.43.9-beta
has output 'The backend keeps 2.43.9-beta.'
settled
echo 'ok - a newer backend keeps its release under a newer container'

for fault in bootfail createfail activatefail backendfail; do
  installed 2.43.0-beta
  publish release 2 '2.43.1-beta full'
  id=$(cid)
  echo 2.43.1-beta >"$fault"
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

# Kill ork-worker around every single Docker call, then run it once more.
interrupted() {
  scenario=$1 when=$2
  HOME=$HOME-$scenario-$when
  export HOME
  cd "$HOME" || exit 1
  command=$HOME/.local/bin/ork-worker
  config=$HOME/.config/ork-worker
  PATH=$host_path cp -R "$HOME" "$HOME.start"
  at=0
  forward=0 back=0
  while :; do
    at=$((at + 1))
    PATH=$host_path find "$HOME" -mindepth 1 -delete
    PATH=$host_path cp -R "$HOME.start/." "$HOME"
    echo "$at $when" >killat
    case $scenario in
      reset) set -- reset --yes ;;
      limits) set -- limits 2 4g 4096 ;;
      *) set -- update ;;
    esac
    status=0
    { "$command" "$@" >output 2>&1 || status=$?; } 2>/dev/null
    if [ -f killat ]; then break; fi
    [ "$status" -gt 128 ] || abort "$scenario was not killed $when call $at"
    "$command" >output 2>&1 || abort "no recovery of $scenario $when call $at"
    [ ! -e c.ork-worker-previous ] || abort "two workers, $scenario $when call $at"
    has c.ork-worker running
    settled
    environments_run
    safe
    case $scenario in
      reset)
        if cmp -s token token.before; then
          kept_access
          back=1
        else
          if [ -f signin ] || [ -f paired ]; then abort "half a reset $when call $at"; fi
          forward=1
        fi ;;
      *)
        kept_access
        if grep -qF "$(image 2)" "$config/settings"; then new=2; else new=1; fi
        case $scenario:$new:$(cat backend) in
          full:2:2.43.1-beta|backend:1:2.43.0-beta) forward=1 ;;
          full:1:2.43.0-beta|backend:1:2.42.0-beta) back=1 ;;
          limits:1:2.43.0-beta) if grep -q ' 2 4g 4096 ' "$config/settings"; then forward=1; else back=1; fi ;;
          *) abort "mixed releases, $scenario $when call $at" ;;
        esac
        on_release "$new" "$(cat backend)" ;;
    esac
  done
  [ "$status" = 0 ] || abort "uninterrupted $scenario"
  [ "$forward$back" = 11 ] || abort "$scenario never both finished and rolled back"
}
start=$HOME
for scenario in full backend limits reset; do
  installed 2.43.0-beta
  publish release 1 '2.43.0-beta full'
  if [ "$scenario" = full ]; then publish release 2 '2.43.1-beta full'; fi
  if [ "$scenario" = backend ]; then echo 2.42.0-beta >backend; fi
  for when in before after; do PATH=$host_path cp -R "$start" "$start-$scenario-$when"; done
done
running=
for scenario in full backend limits reset; do
  for when in before after; do
    (interrupted "$scenario" "$when") >"$fixture/$scenario-$when" 2>&1 &
    running="$running $!:$scenario-$when"
  done
done
for run in $running; do
  wait "${run%%:*}" || { cat "$fixture/${run#*:}"; exit 1; }
done
echo 'ok - an update, limits change or reset killed around any Docker call recovers to one worker'
