# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # command, config, repo and host_path are its own.

# What a worker can ask of its helper. As in helper-checks.sh, this part names
# the socket in Docker calls on purpose.
# shellcheck disable=SC2034 # Read by safe in check.sh.
names_socket=yes
# What the checks below take for a report must be one that the backend accepts.
fresh
mkdir -p runtime/helper
printf '%s\n' one ready - - >runtime/helper/status
reported one ready || abort 'a report was not read'
for padded in 'one |ready' ' one|ready' 'one|ready ' 'one| ready'; do
  printf '%s\n' "${padded%|*}" "${padded#*|}" - - >runtime/helper/status
  if reported one ready; then abort "a padded report was accepted: $padded"; fi
done
echo 'ok - a report of the helper counts only without padding'
# Only the ID and one bit come from the worker. Its channel decides the rest.
with_helper 2.43.0-beta
publish release 3 '2.44.0-alpha full'
publish latest 2 '2.43.1 full'
echo stable >channel
# shellcheck disable=SC2016 # The substitution must stay literal.
for bad in 'update=x restart=no version=9' 'update=x' 'update=x restart=maybe' 'update=../x restart=no' \
  "update=x restart=no; touch $HOME/owned" 'pull evil' "$(printf 'update=x restart=no\nupdate=y restart=no')" \
  "update=$(printf '%0150d' 1) restart=no" "$(printf '%0300d' 0)update=x restart=no" \
  'update= restart=no' 'update=$(id) restart=no' ' update=x restart=no'; do
  echo '- a malformed request'
  printf '%s\n' "$bad" | put_request
  asleep
  lacks calls 'pull '
done
if [ -e owned ] || [ -e "$config/helper-request" ]; then abort 'a malformed request had an effect'; fi
ask real no
await reported real ready
[ "$(sed -n 3p runtime/helper/status)" = 2.43.1 ] || abort 'another release than the channel offers'
lacks calls 'worker:release'
lacks calls 'stop '
# Rapid requests: the next one waits, and only the last is served.
: >calls
for n in 1 2 3 4 5 6; do ask "rapid$n" no; asleep; done
lacks calls 'pull '
set_clock 60
await reported rapid6 ready
[ "$(grep -c '^pull ' calls)" = 1 ] || abort 'rapid requests were all served'
ask rapid6 yes
await reported rapid6 succeeded
await one_helper 2
# The worker may not restart itself in a loop. The wait doubles.
: >calls
set_clock 120
ask again no
await reported again failed
case $(reason) in *'Try again in 4 min, or run ork-worker update'*) ;; *) abort "backoff: $(reason)" ;; esac
lacks calls 'pull '
lacks calls 'stop '
# A valid line that is padded to the size limit and goes on after it. The
# worker's side cuts it there, so only its real size tells them apart.
with_helper 2.43.0-beta
publish release 2 '2.43.1-beta full'
ask pad no
await reported pad ready
: >calls
line='update=pad restart=yes'
{ echo "$line"; head -c $((199 - ${#line})) /dev/zero | tr '\0' '\n'; echo version=9; } | put_request
asleep
lacks calls 'stop '
reported pad ready || abort 'a padded request was served'
on_release 1 2.43.0-beta
echo 'ok - malformed, oversized, repeated and rapid requests run nothing but the standard update'

# shellcheck disable=SC2034 # Read by safe in check.sh.
names_socket=
