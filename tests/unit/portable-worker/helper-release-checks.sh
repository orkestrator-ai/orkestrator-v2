# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, repo and host_path are its own.

# Which release the helper installs, when it stops preparing one, and what
# counts as done.
# shellcheck disable=SC2034 # Read by safe in check.sh.
names_socket=yes
# What was prepared is what is installed, whatever the tags name by then.
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
ask one no
await reported one ready
publish release 3 '2.44.0-beta full'
: >calls
ask one yes
await reported one succeeded
await one_helper 2
lacks calls 'pull '
[ "$(sed -n 3p runtime/helper/status)" = 2.43.1-beta ] || abort 'another release than the prepared one is reported'
on_release 2 2.43.1-beta
cmp -s "$command" "cmd.$(printf '%064d' 2)" || abort 'the command is not of the prepared release'
kept_access
settled
# A host run can have gone past it meanwhile. Nothing goes back.
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
ask one no
await reported one ready
publish release 3 '2.44.0-beta full'
"$command" update >output 2>&1
on_release 3 2.44.0-beta
: >calls
ask one yes
await reported one failed
case $(reason) in *'already runs 2.44.0-beta. It is never downgraded.') ;; *) abort "reason: $(reason)" ;; esac
lacks calls 'stop '
on_release 3 2.44.0-beta
# The image can also be gone, for example cleaned up during a long wait.
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
ask one no
await reported one ready
image 2 >noimage
ask one yes
await reported one failed
case $(reason) in *'prepared worker image is no longer available'*) ;; *) abort "reason: $(reason)" ;; esac
lacks calls 'stop '
rm noimage
echo 'ok - the helper installs the release that it prepared, or nothing'

# A backend that is ahead of the newest image stays. Only the rest catches up.
with_helper 2.43.0-beta
echo 2.44.0-beta >backend
touch keepnewer
publish release 2 '2.43.1-beta full'
ask one no
await reported one ready
ask one yes
await reported one succeeded
await one_helper 2
on_release 2 2.44.0-beta
settled
rm keepnewer
echo 'ok - a newer backend is kept while the container and command catch up'

# Withdrawn while the image downloads or its sandbox is checked: the step ends,
# frees the lock for the host and leaves nothing that could still be started.
for phase in hangpull hangprobe; do
  with_helper 2.43.0-beta
  publish release 2 '2.43.1-beta full'
  touch "$phase"
  ask one no
  await reported one preparing
  if [ "$phase" = hangpull ]; then waits='pull '; else waits='start --check'; fi
  await grep -qF "$waits" calls
  rm runtime/helper/request
  await reported one failed
  case $(reason) in 'The update was withdrawn while it was being prepared.') ;; *) abort "reason: $(reason)" ;; esac
  await unlocked
  no_scratch
  lacks calls 'stop '
  rm "$phase"
  "$command" update >output 2>&1 || abort "the host was held up after $phase"
  await one_helper 2
  settled
done
# The next request replaces the first one, and is prepared in its turn.
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
touch hangpull
ask one no
await reported one preparing
await grep -qF 'pull ' calls
ask two no
await reported one failed
rm hangpull
set_clock 60
await reported two ready
# A download that hangs is given up, and says so.
with_helper 2.43.0-beta
touch hangpull timelimit
ask one no
await reported one failed
case $(reason) in *'Could not pull the worker from GHCR (timeout).') ;; *) abort "reason: $(reason)" ;; esac
rm hangpull timelimit
echo 'ok - a withdrawn or hanging preparation stops and frees the lock'

# The host finishes an update that the helper was killed in after committing it.
# The command is a part of it, so success waits for that.
for last in broken working; do
  with_helper 2.43.0-beta
  publish release 2 '2.43.1-beta full'
  ask one no
  await reported one ready
  touch commandfail
  # The helper goes on to replace itself once it has reported. On a busy machine
  # its successor could have removed it before it is stopped here.
  touch "badhelper.$(printf '%064d' 2)"
  serving=$(helper_id)
  ask one yes
  await reported one failed
  docker crash "$serving"
  docker stop "$serving"
  # As it was left between the commit and the refresh.
  rm -f badhelper.* "$config/lock"
  [ -s "$config/refresh" ] || abort 'the command refresh is not owed'
  echo "one finishing 2.43.1-beta $(image 2) " >"$config/helper-request"
  if [ "$last" = working ]; then rm commandfail; fi
  "$command" >output 2>&1
  await one_helper 2
  if [ "$last" = working ]; then
    await reported one succeeded
    cmp -s "$command" "cmd.$(printf '%064d' 2)" || abort 'the command was not updated'
    settled
  else
    await reported one failed
    case $(reason) in *'the ork-worker command could not be updated.'*) ;; *) abort "reason: $(reason)" ;; esac
    [ "$(grep -c 'still from an earlier release' output)" = 1 ] || abort 'the refresh was tried twice'
  fi
done
rm -f commandfail
echo 'ok - a host run reports an update as done only with its command'

# shellcheck disable=SC2034 # Read by safe in check.sh.
names_socket=
