# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, phases, scenarios and host_path are its own.

# Kill ork-worker around every single Docker call from number $3 on that is this
# run's share, then run it once more.
# shellcheck disable=SC2317,SC2329 # Called by beside.
interrupted() {
  scenario=$1 when=$2 at=$3
  HOME=$HOME-$scenario-$when-$at
  export HOME
  cd "$HOME" || exit 1
  command=$HOME/.local/bin/ork-worker
  config=$HOME/.config/ork-worker
  PATH=$host_path cp -R "$HOME" "$HOME.start"
  while :; do
    round "$when call $at"
    PATH=$host_path find "$HOME" -mindepth 1 -delete
    PATH=$host_path cp -R "$HOME.start/." "$HOME"
    kill_at "$at" "$when"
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
    holds c.ork-worker running
    settled
    environments_run
    safe
    case $scenario in
      reset)
        if cmp -s token token.before; then
          kept_access
          outcome=back
        else
          if [ -f signin ] || [ -f paired ]; then abort "half a reset $when call $at"; fi
          outcome=forward
        fi ;;
      *)
        kept_access
        read -r saved <"$config/settings"
        case $saved in *"$new_image"*) new=2 ;; *) new=1 ;; esac
        read -r on_backend <backend
        case $scenario:$new:$on_backend in
          full:2:2.43.1-beta|relaxed:2:2.43.1-beta|backend:1:2.43.0-beta)
            # The command follows whatever is committed, also when the run
            # stopped right before it would have been replaced.
            cmp -s "$command" "cmd.$(printf '%064d' "$new")" || abort "stale command, $scenario $when call $at"
            outcome=forward ;;
          full:1:2.43.0-beta|relaxed:1:2.43.0-beta|backend:1:2.42.0-beta)
            cmp -s "$command" command.before || abort "command of no committed update, $scenario $when call $at"
            outcome=back ;;
          limits:1:2.43.0-beta) case $saved in *' 2 4g 4096 '*) outcome=forward ;; *) outcome=back ;; esac ;;
          *) abort "mixed releases, $scenario $when call $at" ;;
        esac
        on_release "$new" "$on_backend"
        # A later recreation uses the policy of the image that is saved now.
        if [ "$scenario" = relaxed ]; then
          has "$config/seccomp.json" "$(printf '%064d' "$new")"
          rm c.ork-worker
          "$command" >output 2>&1 || abort "no recreation $when call $at"
        fi ;;
    esac
    sound
    : >"$fixture/$scenario-$when-went-$outcome"
    at=$((at + shards))
  done
  [ "$status" = 0 ] || abort "uninterrupted $scenario"
}
start=$HOME
new_image=$(image 2)
# The rounds of one run come one after the other, each after a process that has to
# start. So every run takes a third of the calls, and a part needs less time on a
# machine that is busy with something else.
shards=3
for scenario in $scenarios; do
  installed 2.43.0-beta
  publish release 1 '2.43.0-beta full'
  # Each image has its own command and seccomp policy.
  for number in 1 2; do sed "2a\\
# from image $number" "$command" >"cmd.$(printf '%064d' "$number")"; done
  cp "$command" command.before
  case $scenario in full|relaxed) publish release 2 '2.43.1-beta full' ;; esac
  if [ "$scenario" = relaxed ]; then
    sed 's/ standard / relaxed /' "$config/settings" >edited
    mv edited "$config/settings"
    printf '{"image":"%064d"}\n' 1 >"$config/seccomp.json"
  fi
  if [ "$scenario" = backend ]; then echo 2.42.0-beta >backend; fi
  # The daemon still has SSH on from a live change that failed. No start on
  # any path may bring it back.
  echo true >live-ssh
  for when in $phases; do
    for at in 1 2 3; do PATH=$host_path cp -R "$start" "$start-$scenario-$when-$at"; done
  done
done
count_rounds
for scenario in $scenarios; do
  for when in $phases; do
    for at in 1 2 3; do beside "$scenario-$when-$at" interrupted "$scenario" "$when" "$at"; done
  done
done
finish_beside
for scenario in $scenarios; do
  for when in $phases; do
    if [ ! -f "$fixture/$scenario-$when-went-forward" ] || [ ! -f "$fixture/$scenario-$when-went-back" ]; then
      give_up "$scenario never both finished and rolled back, killed $when a call"
    fi
  done
done
echo 'ok - an update, limits change or reset killed around any Docker call recovers to one worker'
