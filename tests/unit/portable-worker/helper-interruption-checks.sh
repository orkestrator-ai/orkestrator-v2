# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, phases and host_path are its own.

# Kill the helper around every Docker call of its update. Then either Docker
# restarts it, or the host runs ork-worker with the helper down.
helper_killed() {
  when=$1 then=$2 at=$3
  HOME=$HOME-$when-$then-$at
  export HOME
  cd "$HOME" || exit 1
  command=$HOME/.local/bin/ork-worker
  config=$HOME/.config/ork-worker
  ln -sf "$config/bin/ork-worker" "$command"
  sed "s|^$start/|$HOME/|" "$config/helper" >edited
  mv edited "$config/helper"
  PATH=$host_path cp -R "$HOME" "$HOME.start"
  forward=0 back=0
  while :; do
    round
    PATH=$host_path find "$HOME" -mindepth 1 -delete
    PATH=$host_path cp -R "$HOME.start/." "$HOME"
    serving=$(helper_id)
    docker restart-policy "$serving"
    reported one ready || abort 'the update is no longer prepared'
    kill_at "$at" "$when"
    ask one yes
    # The step ends, or dies with its helper.
    # shellcheck disable=SC2317,SC2329 # Called by await.
    finished() { [ ! -f killat ] || { reported one succeeded && one_helper 2; }; }
    await finished
    if [ -f killat ]; then break; fi
    await_killed
    docker crash "$serving"
    for each in c.ork-worker-helper c.ork-worker-helper-next; do
      [ -f "$each" ] || continue
      read -r value _ <"$each"
      docker crash "$value"
      if [ "$then" = restart ]; then docker restart-policy "$value"; else docker stop "$value"; fi
    done
    if [ "$then" = host ]; then
      "$command" >output 2>&1 || abort "no recovery $when call $at"
    fi
    # shellcheck disable=SC2317,SC2329 # Called by await.
    done_with() { reported one succeeded || reported one failed; }
    await done_with
    if grep -qF "$(image 2)" "$config/settings"; then new=2; else new=1; fi
    await one_helper "$new"
    [ ! -e c.ork-worker-previous ] || abort "two workers $when call $at"
    kept_access
    environments_run
    settled
    case $new:$(sed -n 2p runtime/helper/status) in
      2:succeeded) on_release 2 2.43.1-beta; forward=1 ;;
      1:failed) on_release 1 2.43.0-beta; back=1 ;;
      *) abort "wrong result $when call $at" ;;
    esac
    cmp -s "$command" "cmd.$(printf '%064d' "$new")" || abort "stale command $when call $at"
    stop_here
    at=$((at + shards))
  done
  [ "$forward$back" = 11 ] || abort 'the helper never both finished and rolled back'
  stop_here
}
stop_here() {
  for group in p.*; do if [ -f "$group" ]; then docker crash "${group#p.}"; fi; done
}
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
# Every round starts from this prepared update, with its helper restarted.
ask one no
await reported one ready
# The step that prepared it still makes calls after that report.
await unlocked
stop_here
start=$HOME
running=
count_rounds
# Each run mostly waits, so every one takes a third of the calls.
shards=3
# Many helpers run side by side here. Polling less leaves them the processors.
export HELPER_PAUSE=0.1
for when in $phases; do
  for then in $recoveries; do
    for at in 1 2 3; do
      shard=$when-$then-$at
      PATH=$host_path cp -R "$start" "$start-$shard"
      (helper_killed "$when" "$then" "$at") >"$fixture/helper-$shard" 2>&1 &
      running="$running $!:helper-$shard"
    done
  done
done
for run in $running; do
  wait "${run%%:*}" || { cat "$fixture/${run#*:}"; exit 1; }
done
stop_counting
unset HELPER_PAUSE
echo 'ok - a helper killed around any Docker call of its update leaves one worker and one helper'
