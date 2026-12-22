# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, repo and host_path are its own.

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
          full:2:2.43.1-beta|relaxed:2:2.43.1-beta|backend:1:2.43.0-beta)
            # The command follows whatever is committed, also when the run
            # stopped right before it would have been replaced.
            cmp -s "$command" "cmd.$(printf '%064d' "$new")" || abort "stale command, $scenario $when call $at"
            forward=1 ;;
          full:1:2.43.0-beta|relaxed:1:2.43.0-beta|backend:1:2.42.0-beta)
            cmp -s "$command" command.before || abort "command of no committed update, $scenario $when call $at"
            back=1 ;;
          limits:1:2.43.0-beta) if grep -q ' 2 4g 4096 ' "$config/settings"; then forward=1; else back=1; fi ;;
          *) abort "mixed releases, $scenario $when call $at" ;;
        esac
        on_release "$new" "$(cat backend)"
        # A later recreation uses the policy of the image that is saved now.
        if [ "$scenario" = relaxed ]; then
          has "$config/seccomp.json" "$(printf '%064d' "$new")"
          rm c.ork-worker
          "$command" >output 2>&1 || abort "no recreation $when call $at"
        fi ;;
    esac
    sound
  done
  [ "$status" = 0 ] || abort "uninterrupted $scenario"
  [ "$forward$back" = 11 ] || abort "$scenario never both finished and rolled back"
}
start=$HOME
for scenario in full relaxed backend limits reset; do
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
  for when in before after; do PATH=$host_path cp -R "$start" "$start-$scenario-$when"; done
done
running=
for scenario in full relaxed backend limits reset; do
  for when in before after; do
    (interrupted "$scenario" "$when") >"$fixture/$scenario-$when" 2>&1 &
    running="$running $!:$scenario-$when"
  done
done
for run in $running; do
  wait "${run%%:*}" || { cat "$fixture/${run#*:}"; exit 1; }
done
echo 'ok - an update, limits change or reset killed around any Docker call recovers to one worker'
