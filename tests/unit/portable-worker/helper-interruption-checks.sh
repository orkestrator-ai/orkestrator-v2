# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, phases and host_path are its own.

# Kill the helper around every Docker call of its update. Then either Docker
# restarts it, or the host runs ork-worker with the helper down.
# shellcheck disable=SC2317,SC2329 # Called by beside.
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
  while :; do
    round "$when call $at"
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
    # All helpers stop before any starts again: one that runs can remove or
    # rename the other between two of these lines.
    stop_here
    set --
    for each in c.ork-worker-helper c.ork-worker-helper-next; do
      [ -f "$each" ] || continue
      read -r value _ <"$each"
      set -- "$@" "$value"
    done
    if [ "$then" = restart ]; then
      docker restart-policy "$@"
    else
      for value in "$@"; do docker stop "$value"; done
    fi
    if [ "$then" = host ]; then
      "$command" >output 2>&1 || abort "no recovery $when call $at"
    fi
    # shellcheck disable=SC2317,SC2329 # Called by await.
    done_with() { reported one succeeded || reported one failed; }
    await done_with
    IFS= read -r saved <"$config/settings"
    case $saved in *"$new_image"*) new=2 ;; *) new=1 ;; esac
    await one_helper "$new"
    [ ! -e c.ork-worker-previous ] || abort "two workers $when call $at"
    kept_access
    environments_run
    settled
    { read -r _ && IFS= read -r result; } <runtime/helper/status
    case $new:$result in
      2:succeeded) on_release 2 2.43.1-beta; outcome=forward ;;
      1:failed) on_release 1 2.43.0-beta; outcome=back ;;
      *) abort "wrong result $when call $at" ;;
    esac
    cmp -s "$command" "cmd.$(printf '%064d' "$new")" || abort "stale command $when call $at"
    stop_here
    echo "$at $outcome" >>"$fixture/rounds-helper-$when-$then"
    at=$((at + shards))
  done
  echo "$at none" >>"$fixture/rounds-helper-$when-$then"
  stop_here
}
stop_here() {
  for group in p.*; do if [ -f "$group" ]; then docker crash "${group#p.}"; fi; done
}
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
# Every round starts from this prepared update, with its helper restarted.
ask one no
await_ready one
stop_here
start=$HOME
new_image=$(image 2)
count_rounds
# Each run mostly waits, so every one takes a sixth of the calls.
shards=6
starts=$(seq "$shards")
# Many helpers run side by side here. Polling less leaves them the processors.
export HELPER_PAUSE=0.1
for when in $phases; do
  for then in $recoveries; do
    for at in $starts; do
      shard=$when-$then-$at
      PATH=$host_path cp -R "$start" "$start-$shard"
      beside "helper-$shard" helper_killed "$when" "$then" "$at"
    done
  done
done
finish_beside
unset HELPER_PAUSE
# Both outcomes must show up in every third of the calls, so that one which no
# longer finishes, or no longer rolls back, is not hidden by the others.
for when in $phases; do
  for then in $recoveries; do every_call "rounds-helper-$when-$then" 3; done
done
echo 'ok - a helper killed around any Docker call of its update leaves one worker and one helper'
