#!/bin/sh
# Run from the repository root. No real client, daemon, network or shell rc.
# With `setup`, `updates`, `failures`, `interruptions`, `helper`,
# `helper-recovery`, `helper-releases` or `helper-interruptions`, run only that
# part. The kills take the longest and come in slices: `interruptions-before` and
# `-after`, and `helper-interruptions-before-restart`, `-before-host`,
# `-after-restart` and `-after-host`.
# The default is all of them. A second argument names the shell, such as dash
# or bash, that everything here and in ork-worker runs under instead of /bin/sh.
# A third argument `owned` is for a caller that made this the leader of a process
# group: once standard input ends, as it does when that caller dies, everything
# is stopped. The parts `hang`, `hang-background` and `hang-stubborn` only hang,
# for the tests of that: in a command that outlives the first signal, in one like
# it that is waited for in the background, and in one that ignores the signal.
set -eu
fixture=$(mktemp -d)
checks=$PWD/tests/unit/portable-worker
# Update helpers that still run are process groups the fixture started. One that
# cannot be stopped is reported by stop-group and keeps none of the others alive.
stop_helpers() {
  stopped=0
  for group in "$fixture"/*/p.*; do
    [ -f "$group" ] || continue
    if PATH=$host_path sh "$checks/stop-group" "$(cat "$group")"; then rm -f "$group"; else stopped=1; fi
  done
  return "$stopped"
}
# Leave nothing running, also after a failure. Without the fixture's commands
# the runs still in the background fail, and can start no other helper.
finish() {
  status=$?
  # Nothing cuts this short, neither a second signal nor a lost reader.
  trap '' HUP INT TERM PIPE
  trap - EXIT
  # Nor a step that fails: bash fails even wait when it cannot write to stderr.
  set +e
  PATH=$host_path
  # From here on nothing new is started that the watcher has to stop.
  rm -f "$fixture/running"
  rm -rf "${fixture:?}/bin"
  if [ -n "$watcher" ]; then
    # The runs go first, so that the limit also holds for what they still do.
    jobs -p >"$fixture/jobs"
    while read -r job; do
      [ "$job" = "$watcher" ] || wait "$job" 2>/dev/null
    done <"$fixture/jobs"
    # A watcher that is stopping what is left ignores this, and ends after it.
    kill "$watcher" 2>/dev/null
  fi
  wait
  stop_helpers || status=1
  rm -rf "$fixture" || status=1
  exit "$status"
}
host_path=$PATH
watcher=
trap finish EXIT
trap 'trap "" HUP INT TERM PIPE; echo "FAILED: stopped by a signal, such as at the time limit" || :; exit 1' HUP INT TERM PIPE
# Stop everything in this group but its leader, which then cleans up in finish.
# A shell acts on a signal only after the command that it waits for, and that
# may be what hangs, so signal the whole group. A command that is only being
# started misses the signal, often on macOS, so repeat it until none is left.
stop_group() {
  # shellcheck disable=SC2016 # The inner shell expands it.
  self=$(exec sh -c 'echo "$PPID"')
  tries=0
  while [ "$tries" -lt 150 ]; do
    tries=$((tries + 1))
    kill -s TERM -- "-$$"
    /bin/sleep 0.1
    # What still runs of the group, without this watcher and this ps.
    processes=$(exec ps -A -o pgid= -o stat= -o pid= -o ppid=) || continue
    left=$(printf '%s\n' "$processes" | awk -v group="$$" -v self="$self" '
      $1 != group || $2 ~ /^Z/ || $3 == self || $4 == self { next }
      { print ($3 == group ? "leader" : $3) }')
    rest=$(printf '%s\n' "$left" | grep -v leader)
    case $left in
      *leader*)
        if [ -z "$rest" ] && [ ! -e "$fixture/running" ]; then return; fi
        # Most end at the first signal. Give them about five seconds.
        [ "$tries" -gt 50 ] || continue ;;
      '') break ;;
    esac
    # These ignore the signal, or have no leader left to wait for them.
    for process in $rest; do kill -s KILL "$process"; done
  done
  # The leader was killed, or cannot be brought to clean up. Do that here.
  stop_helpers
  rm -rf "$fixture"
  kill -s KILL -- "-$$"
}
if [ "${3:-}" = owned ]; then
  : >"$fixture/running"
  exec 3<&0 </dev/null
  (
    set +e
    read -r _ <&3
    trap '' HUP INT TERM PIPE
    stop_group
  ) >/dev/null 2>&1 &
  watcher=$!
  exec 3<&-
fi
part=${1:-all}
# The slices of the interruption checks to run.
phases='before after'
recoveries='restart host'
case $part in *-before*) phases=before ;; *-after*) phases=after ;; esac
case $part in *-restart) recoveries=restart ;; *-host) recoveries=host ;; esac
shell=$(command -v "${2:-sh}") || { echo "FAILED: no $2 on PATH"; exit 1; }
export HOME="$fixture/test home" SHELL=/bin/zsh
export login="$PWD/docker/portable/worker-login"
export workerhelper="$PWD/docker/portable/worker-helper"
bin=$fixture/bin
mkdir "$bin" "$HOME"
# The same script, except that it and the command it installs name the shell.
export installer="$fixture/worker.sh"
sed "s|^#!/bin/sh\$|#!$bin/sh|" apps/web-public/public/worker.sh >"$installer"
cp "$checks/docker" "$checks/stop-group" "$bin/"
cat >"$bin/curl" <<'CURL'
#!/bin/sh
if [ ! -f attempted ]; then touch attempted; exit 1; fi
touch ready
CURL
cat >"$bin/tailscale" <<'TAILSCALE'
#!/bin/sh
echo 'orkworker_secret-canary' >&2
echo "$*" >>ts-calls
if [ "$2" = set ]; then
  [ ! -f sshfail ] || exit 1
  echo "${3#--ssh=}" >live-ssh
  exit 0
fi
# The whole private preferences record, as the real daemon prints it. A prefs
# file replaces it; prefsfail prints it and then fails like a timeout.
if [ "$2" = debug ]; then
  if [ -f prefs ]; then
    cat prefs
  else
    printf '{"RunSSH":%s,"AuthKey":"secret-canary"}\n' "$(cat live-ssh 2>/dev/null || echo false)"
  fi
  if [ -f prefsfail ]; then exit 124; fi
  exit 0
fi
if [ "$2" = up ] && [ -f upfail ]; then exit 1; fi
if [ ! -f signed-in ]; then
  printf '\nTo authenticate, visit:\n\n\thttps://login.tailscale.com/a/fixture\n\n' >&2
  touch signed-in
fi
TAILSCALE
# Limits are far away, except that a file named timelimit ends a hung download.
cat >"$bin/timeout" <<'TIMEOUT'
#!/bin/sh
if [ "$1" = -k ]; then shift 2; fi
shift
if [ -f timelimit ] && [ "$2" = pull ]; then
  "$@" &
  /bin/sleep 0.2
  kill "$!"
  exit 124
fi
exec "$@"
TIMEOUT
# Waits end at once. Only the update helper polls, so it needs a short one.
cat >"$bin/sleep" <<'SLEEP'
#!/bin/sh
if [ -n "${HELPER_ID:-}" ]; then exec /bin/sleep "${HELPER_PAUSE:-0.02}"; fi
SLEEP
# The ID of the helper container, and a clock the checks can move.
cat >"$bin/hostname" <<HOSTNAME
#!/bin/sh
echo "\${HELPER_ID:-\$("$(command -v hostname)")}"
HOSTNAME
cat >"$bin/date" <<DATE
#!/bin/sh
echo \$((\$("$(command -v date)" +%s) + \$(cat "\$HOME/clock" 2>/dev/null || echo 0)))
DATE
printf '#!/bin/sh\necho worker-pair >>ts-calls\n' >"$bin/worker-pair"
chmod +x "$bin"/*
for each in "$bin"/*; do
  sed "1s|^#!/bin/sh\$|#!$bin/sh|" "$each" >"$fixture/edited"
  cat "$fixture/edited" >"$each"
done
# A link by this name, so bash too behaves as it does when it is sh.
ln -s "$shell" "$bin/sh"
# Keep even the missing-Docker test isolated from system binaries in PATH.
# jq runs the launcher's real in-worker SSH status filter.
for tool in awk bash cat chmod cmp cp find grep head id jq ln mkdir mktemp mv perl ps readlink rm rmdir sed seq sort stat tail touch tr uname wc; do
  tool_path=$(command -v "$tool") || { echo "FAILED: the fixture needs $tool on PATH"; exit 1; }
  ln -s "$tool_path" "$bin/$tool"
done
# Runs the launcher's own store query, by path, never from the fixture PATH.
bun=$(command -v bun) || { echo 'FAILED: the fixture needs bun on PATH'; exit 1; }
export PATH="$bin"
cd "$HOME"
command=$HOME/.local/bin/ork-worker
config=$HOME/.config/ork-worker
repo=ghcr.io/orkestrator-ai/orkestrator-v2-worker
printf '%064d\n' 1 >sha
first=$repo@sha256:$(cat sha)

# Set by the helper checks, whose Docker calls name the socket.
names_socket=
abort() { echo "FAILED: $*"; cat output calls; exit 1; }
has() { grep -qF -- "$2" "$1" || abort "missing $2 in $1"; }
lacks() { if grep -qF -- "$2" "$1"; then abort "unexpected $2 in $1"; fi; }
no_exec() { if grep -q '^exec ' calls; then abort 'unexpected docker exec'; fi; }
safe() {
  lacks output secret-canary
  lacks output orkworker_
  lacks calls --privileged
  if [ "$names_socket" != yes ]; then lacks calls docker.sock; fi
  lacks calls seccomp=unconfined
  lacks calls --publish
  lacks calls --network=host
}
failure() {
  [ "$(grep -c '^--- ork-worker diagnostics ---' output)" = 1 ] || abort 'expected one diagnostics block'
  has output '--- end diagnostics ---'
  lacks output orkpair_
  safe
}
# The fake engine keeps each container as c.<name>: "id status started image owner [limits]".
cid() { read -r value _ <c.ork-worker; echo "$value"; }
field() {
  awk -v n="$1" -v v="$2" '{ $n = v; print }' "c.${3:-ork-worker}" >edited
  mv edited "c.${3:-ork-worker}"
}
no_scratch() {
  for leftover in v.ork-worker-probe-*; do
    [ ! -e "$leftover" ] || abort "probe volume left behind: $leftover"
  done
}
fresh() {
  stop_helpers
  rm -rf runtime
  rm -f serve.* badhelper.* nexthelper helper-log helperfail nohelper otherengine endpoint sockets clock check-command hangpull hangprobe timelimit noimage
  rm -rf .config .local .zshrc .bashrc .bash_profile .profile
  rm -f c.* v.* nextid attempted ready relaxed neither failpair bootstrap bootstrap-sha offline \
    unavailable race signed-in bootfail createfail failinspect tunfail noprofile candidatefail suffixed live-ssh \
    prefs prefsfail upfail t.* r.* none.* mints backend journal token signin paired inner channel nochannel \
    killat killed slowcall shared activatefail backendfail keepnewer envfail forgetfail cutcommand released-command \
    cmd.* exposed survived wrongprofile sshvolumefail readyexit commandfail rmfail listfail neverready sshfail command.before settings.before
  : >calls
  : >ts-calls
}
# Run the actual pipe under a controlling terminal, also on macOS where
# script(1) takes a command and arguments instead of a command string.
answer_prompt() {
  # BSD script sends an extra EOF as soon as its input closes. Keep the
  # terminal open until the command returns (bounded on a broken fixture).
  printf '%s\n' "$1"
  n=0
  while [ ! -f status ] && [ "$n" -lt 100 ]; do
    /bin/sleep 0.05
    n=$((n + 1))
  done
}
terminal() {
  export test_path="$PATH"
  cat >run <<'RUN'
#!/bin/sh
PATH=$test_path
export PATH SHELL=/bin/zsh
if [ -x "$HOME/.local/bin/ork-worker" ]; then
  . "$HOME/.zshrc"
  ork-worker
else
  cat "$installer" | sh
fi
echo "$?" >status
RUN
  in_pty "$1" run
  [ "$(cat status)" = "$2" ] || abort 'unexpected interactive exit status'
  safe
}
# Run a script that writes its exit status to ./status under a terminal.
in_pty() {
  rm -f status
  if [ "$(uname -s)" = Darwin ]; then
    answer_prompt "$1" | PATH=$host_path script -q /dev/null /bin/sh "$2" >raw 2>&1
  else
    answer_prompt "$1" | PATH=$host_path SHELL=/bin/sh script -q -c "/bin/sh $2" /dev/null >raw 2>&1
  fi
  tr -d '\r' <raw >output
}
# The image's worker-login, with fixture tailscale and worker-pair. Arguments
# are fixed words, written into the script so both script(1) forms see them.
worker_login() {
  expected=$1
  shift
  export test_path="$PATH"
  printf '%s\n' '#!/bin/sh' \
    "PATH=\$test_path XDG_RUNTIME_DIR=/dev/shm/ork-worker bash \"\$login\" $*" \
    'echo "$?" >status' >login-run
  : >ts-calls
  in_pty '' login-run
  [ "$(cat status)" = "$expected" ] || abort "worker-login $* exited $(cat status)"
}

# Full updates, recovery, saved identity and reset, with the same helpers.
if [ "$part" != setup ]; then
  # shellcheck source=tests/unit/portable-worker/update-helpers.sh
  . "$checks/update-helpers.sh"
fi
case $part in hang*)
  # The first record names no group, so stopping that one fails.
  with_helper 2.43.0-beta
  echo 0 >p.0
  # What hangs outlives the first signal, on every host, as a command does that
  # is only being started then.
  hangs="hangs as $$ with helper $(cat "p.$(helper_id)") in $fixture"
  # shellcheck disable=SC2016 # The inner shell expands it.
  outlives='trap "trap - TERM" TERM; echo "$1"; /bin/sleep 600; /bin/sleep 600'
  case $part in
    hang) sh -c "$outlives" sh "$hangs" ;;
    # The shell that waits acts on the first signal at once.
    hang-background) sh -c "$outlives" sh "$hangs" & wait "$!" ;;
    hang-stubborn) sh -c 'trap "" TERM; echo "$1"; /bin/sleep 600' sh "$hangs" ;;
  esac
  exit 1 ;;
esac
if [ "$part" = updates ] || [ "$part" = all ]; then
  # shellcheck source=tests/unit/portable-worker/update-checks.sh
  . "$checks/update-checks.sh"
fi
if [ "$part" = failures ] || [ "$part" = all ]; then
  # shellcheck source=tests/unit/portable-worker/failure-checks.sh
  . "$checks/failure-checks.sh"
fi
case $part in
  interruptions|interruptions-before|interruptions-after|all)
    # shellcheck source=tests/unit/portable-worker/interruption-checks.sh
    . "$checks/interruption-checks.sh" ;;
esac
if [ "$part" = helper ] || [ "$part" = all ]; then
  # shellcheck source=tests/unit/portable-worker/helper-checks.sh
  . "$checks/helper-checks.sh"
fi
if [ "$part" = helper-recovery ] || [ "$part" = all ]; then
  # shellcheck source=tests/unit/portable-worker/helper-recovery-checks.sh
  . "$checks/helper-recovery-checks.sh"
fi
if [ "$part" = helper-releases ] || [ "$part" = all ]; then
  # shellcheck source=tests/unit/portable-worker/helper-release-checks.sh
  . "$checks/helper-release-checks.sh"
fi
case $part in
  helper-interruptions|helper-interruptions-before-*|helper-interruptions-after-*|all)
    # shellcheck source=tests/unit/portable-worker/helper-interruption-checks.sh
    . "$checks/helper-interruption-checks.sh" ;;
esac
case $part in updates|failures|interruptions*|helper|helper-recovery|helper-releases|helper-interruptions*) exit 0 ;; esac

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

fresh
sh "$installer" limits 3 unlimited 8192 >output 2>&1
has "$config/settings" '3 unlimited 8192'
has calls '--cpus 3 --pids-limit 8192'
lacks calls '--memory'
: >calls
printf '%064d\n' 4 >sha
"$command" update >output 2>&1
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
"$command" limits 2 4096m 4096 >output 2>&1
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
    "$command" >output 2>&1
  else
    "$command" limits 2 4096m 4096 >output 2>&1
  fi
  has calls 'rm fedc97'
  has calls '--cpus 2 --memory 4096m --pids-limit 4096'
  has c.ork-worker '2:4096m:4096'
done
field 6 ''
: >calls
"$command" >output 2>&1
lacks calls 'stop '
echo 'ok - settings failure rolls back and interrupted limits reconcile without a previous worker'

fresh
mkdir -p "$fixture/other"
printf '#!/bin/sh\necho other\n' >"$fixture/other/ork-worker"
chmod +x "$fixture/other/ork-worker"
PATH="$fixture/other:$bin" sh "$installer" >output 2>&1
has output "another ork-worker comes first on your PATH: $fixture/other/ork-worker"
has output "Run $command instead"
has output 'Worker started.'
fresh
PATH="$HOME/.local/bin:$bin" sh "$installer" >output 2>&1
lacks output 'another ork-worker'
lacks output 'Use that path'
[ ! -e .zshrc ] || abort 'PATH entry added although the command resolves'
echo 'ok - a different ork-worker first on PATH is reported'

fresh
# The literal startup line, not an expansion.
# shellcheck disable=SC2016
entry='export PATH="$PATH:$HOME/.local/bin"'
echo '# own login profile' >.bash_profile
SHELL=/bin/bash sh "$installer" >output 2>&1
has .bashrc "$entry"
has .bash_profile "$entry"
has .bash_profile '# own login profile'
[ ! -e .profile ] || abort 'created .profile beside .bash_profile'
[ "$(PATH=$bin sh -c '. "$HOME/.bash_profile"; command -v ork-worker')" = "$command" ] ||
  abort 'login profile does not resolve ork-worker'
SHELL=/bin/bash sh "$installer" >output 2>&1
[ "$(grep -c 'local/bin' .bash_profile)" = 1 ] || abort 'login profile edited twice'
fresh
SHELL=/bin/bash sh "$installer" >output 2>&1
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
