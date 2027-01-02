#!/bin/sh
# Run from the repository root. No real client, daemon, network or shell rc.
# With `setup`, `setup-relaxed`, `setup-options`, `updates`, `update-channels`,
# `rollbacks`, `failures`, `interruptions`, `helper`, `helper-requests`,
# `helper-failures`, `helper-recovery`, `helper-releases` or
# `helper-interruptions`, run only that part. The kills take the longest and come
# in slices: `interruptions-before-updates`, `-before-rest`, `-after-updates` and
# `-after-rest`, and `helper-interruptions-before-restart`, `-before-host`,
# `-after-restart` and `-after-host`.
# The default is all of them. A second argument names the shell, such as dash
# or bash, that this script, ork-worker and what it runs in a container run under
# instead of /bin/sh. Only the fixture's own commands, such as docker, do not.
# A third argument `owned` is for a caller that made this the leader of a process
# group: once standard input ends, as it does when that caller dies, everything
# is stopped. The parts `hang`, `hang-background` and `hang-stubborn` only hang,
# for the tests of that: in a command that outlives the first signal, in one like
# it that is waited for in the background, and in one that ignores the signal.
# The part `assertions` shows what the checks after a kill must refuse.
# The part `slow` starts with four silent seconds, as on a busy machine, and then
# prints for four more, for the same tests. The parts `stuck`, `broken` and
# `broken-host` fail: in a wait that comes after one that makes slow progress, in a
# command that does not say why, and in such a run of ork-worker. The parts
# `beside`, `beside-stalled` and `beside-broken` start a run beside this script
# that makes slow progress, hangs, or fails without a word. The part `endless`
# prints without end and cannot be brought to stop, as a shell that hangs in its
# clean-up. The part `inherited` cleans up in a subshell, which must do nothing. The
# part `unknown` cannot tell whether it is a subshell when it cleans up.
set -eu
fixture=$(mktemp -d)
checks=$PWD/tests/unit/portable-worker
# The last line names what failed, after everything that explains it.
give_up() {
  echo "FAILED: $*"
  : >"$fixture/named"
  exit 1
}
# While a helper waits, it repeats the same few calls. Show a line again only
# once others came between.
folded() {
  awk '
    { for (i = NR - 6; i < NR; i++) if (i in last && last[i] == $0) { last[NR] = $0; delete last[NR - 6]; left++; next } }
    { if (left) print "  (" left " repeated lines)"; left = 0; print; last[NR] = $0; delete last[NR - 6] }
    END { if (left) print "  (" left " repeated lines)" }' "$@"
}
evidence() {
  for each in output calls; do
    if [ -s "$each" ]; then echo "--- $each"; folded "$each"; fi
  done
}
# A command that failed under set -e has not said so. Name the round it was in, if
# any, and what was done last before it.
did='the start'
round_at=
unexplained() {
  evidence
  echo "FAILED: a command exited $1${round_at:+ $round_at}, after: $did"
}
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
# Set self to the PID of this very process, also in a subshell, where $$ still names
# the shell that started it. A child has to tell, as neither bash 3.2 nor dash has
# BASHPID. self is empty when the child ends without an answer, as when it is killed.
# A shell that cannot even start it says so and ends there with an error.
# shellcheck disable=SC2016 # The inner shell expands it.
tell_parent='echo "$PPID"'
# In the part "unknown" that child is killed, here and in the watcher.
# shellcheck disable=SC2016 # The inner shell expands it.
[ "${1:-}" != unknown ] || tell_parent='kill -s KILL "$$"'
read_self() {
  self=$(exec /bin/sh -c "$tell_parent") || self=
}
# Leave nothing running, also after a failure. Without the fixture's commands
# the runs still in the background fail, and can start no other helper.
finish() {
  status=$?
  # Nothing cuts this short, neither a second signal nor a lost reader.
  trap '' HUP INT TERM PIPE
  # When a signal hits a subshell of bash that was only just started, it runs the EXIT
  # trap of the shell that started it (fixed in bash 5.3 patch 12). It would clean up
  # under a check that still runs, and up to bash 5.3 patch 9 its `wait` can go on
  # without end. So only the process that set the trap goes on from here.
  read_self
  if [ "$self" != "$$" ]; then
    trap - EXIT
    if [ -z "$self" ]; then
      # It may be a subshell, so leave everything. It may also be the owner, so
      # say so, and fail. The watcher, if any, then cleans up after the owner.
      echo "FAILED: no clean-up of $fixture after exit status $status: cannot tell a subshell from its owner" || :
      [ "$status" != 0 ] || status=1
    fi
    exit "$status"
  fi
  trap - EXIT
  # Nor a step that fails: bash fails even wait when it cannot write to stderr.
  set +e
  PATH=$host_path
  if [ "$status" != 0 ] && [ ! -e "$fixture/named" ]; then unexplained "$status"; fi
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
trap 'trap "" HUP INT TERM PIPE; : >"$fixture/named"; echo "FAILED: stopped by a signal, such as at the time limit" || :; exit 1' HUP INT TERM PIPE
# Stop everything in this group but its leader, which then cleans up in finish.
# A shell acts on a signal only after the command that it waits for, and that
# may be what hangs, so signal the whole group. A command that is only being
# started misses the signal, often on macOS, so repeat it until none is left.
stop_group() {
  self=
  tries=0
  began=$(exec date +%s)
  while [ "$tries" -lt 150 ]; do
    tries=$((tries + 1))
    kill -s TERM -- "-$$"
    /bin/sleep 0.1
    # This watcher must not count itself, and above all not kill itself before it
    # has cleaned up. The shell that started it wrote down its PID, unless that
    # was killed first or has removed the fixture. With no answer at all, only
    # repeat the signal, and clean up after the last try.
    [ -n "$self" ] || read -r self <"$fixture/watcher" || read_self
    [ -n "$self" ] || continue
    # What still runs of the group, without this watcher and this ps.
    processes=$(exec ps -A -o pgid= -o stat= -o pid= -o ppid=) || continue
    left=$(printf '%s\n' "$processes" | awk -v group="$$" -v self="$self" '
      $1 != group || $2 ~ /^Z/ || $3 == self || $4 == self { next }
      { print ($3 == group ? "leader" : $3) }')
    rest=$(printf '%s\n' "$left" | grep -v leader)
    case $left in
      *leader*)
        if [ -z "$rest" ] && [ ! -e "$fixture/running" ]; then return; fi
        # Most end at the first signal. Give them about five seconds by the
        # clock: on a busy machine, a number of tries takes many times as long.
        [ "$(($(exec date +%s) - began))" -gt 5 ] || continue ;;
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
  echo "$watcher" >"$fixture/watcher"
  exec 3<&-
fi
part=${1:-all}
# The slices of the interruption checks to run.
phases='before after'
recoveries='restart host'
scenarios='full relaxed backend limits reset'
case $part in *-before*) phases=before ;; *-after*) phases=after ;; esac
case $part in *-restart) recoveries=restart ;; *-host) recoveries=host ;; esac
case $part in *-updates) scenarios='full relaxed' ;; *-rest) scenarios='backend limits reset' ;; esac
shell=$(command -v "${2:-sh}") || give_up "no $2 on PATH"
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
# The ID of the helper container, and a clock that stands where the checks put it.
cat >"$bin/hostname" <<HOSTNAME
#!/bin/sh
echo "\${HELPER_ID:-\$("$(command -v hostname)")}"
HOSTNAME
cat >"$bin/date" <<DATE
#!/bin/sh
if { read -r now <"\$HOME/clock"; } 2>/dev/null; then echo "\$now"; else "$(command -v date)" +%s; fi
DATE
printf '#!/bin/sh\necho worker-pair >>ts-calls\n' >"$bin/worker-pair"
chmod +x "$bin"/*
# These commands start thousands of times and are not what is tested, so they run
# under dash where it is installed: Homebrew's bash takes four times as long to
# start. What they run with sh is part of a test and gets the shell named above.
quick=$(command -v dash) || quick=$shell
ln -s "$quick" "$bin/quick-sh"
for each in "$bin"/*; do
  [ ! -L "$each" ] || continue
  sed "1s|^#!/bin/sh\$|#!$bin/quick-sh|" "$each" >"$fixture/edited"
  cat "$fixture/edited" >"$each"
done
# A link by this name, so bash too behaves as it does when it is sh.
ln -s "$shell" "$bin/sh"
# Keep even the missing-Docker test isolated from system binaries in PATH.
# jq runs the launcher's real in-worker SSH status filter.
for tool in awk bash cat chmod cmp cp find grep head id jq ln mkdir mktemp mv perl ps readlink rm rmdir sed seq sort stat tail touch tr uname wc; do
  tool_path=$(command -v "$tool") || give_up "the fixture needs $tool on PATH"
  ln -s "$tool_path" "$bin/$tool"
done
# Runs the launcher's own store query, by path, never from the fixture PATH.
bun=$(command -v bun) || give_up 'the fixture needs bun on PATH'
export PATH="$bin"
host_user=$(id -u):$(id -g)
export host_user
cd "$HOME"
command=$HOME/.local/bin/ork-worker
config=$HOME/.config/ork-worker
repo=ghcr.io/orkestrator-ai/orkestrator-v2-worker
printf '%064d\n' 1 >sha
first=$repo@sha256:$(cat sha)

# Set by the helper checks, whose Docker calls name the socket.
names_socket=
abort() {
  evidence
  give_up "$*"
}
# Run a command that must succeed, mostly ork-worker, with its output in ./output.
must() {
  did=$*
  did=${did#"$HOME/.local/bin/"}
  "$@" >output 2>&1 || abort "$did exited $?"
}
# A run beside this script failed. What it wrote ends with its own last line.
run_failed() {
  cat "$fixture/$1"
  why=$(sed -n 's/^FAILED: //p' "$fixture/$1" | tail -n 1)
  give_up "${why:-a command failed without a word} (in $1)"
}
has() { grep -qF -- "$2" "$1" || abort "missing $2 in $1"; }
lacks() { if grep -qF -- "$2" "$1"; then abort "unexpected $2 in $1"; fi; }
no_exec() { if grep -q '^exec ' calls; then abort 'unexpected docker exec'; fi; }
safe() {
  # One look for all of them, as this runs after nearly every step. The checks
  # below only name what it found.
  if ! grep -qF -e secret-canary -e orkworker_ -e --privileged -e docker.sock \
    -e seccomp=unconfined -e --publish -e --network=host output calls; then return; fi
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
  rm -rf runtime runtime.*
  rm -f serve.* badhelper.* nexthelper helper-log helperfail nohelper otherengine endpoint sockets clock check-command hangpull hangprobe timelimit noimage
  rm -rf .config .local .zshrc .bashrc .bash_profile .profile
  rm -f c.* v.* nextid attempted ready relaxed neither failpair bootstrap bootstrap-sha offline \
    unavailable race signed-in bootfail createfail failinspect tunfail noprofile candidatefail suffixed live-ssh \
    prefs prefsfail upfail t.* r.* none.* mints backend journal token signin paired inner channel nochannel \
    killat killed slowcall heldexec execheld shared activatefail backendfail keepnewer envfail forgetfail cutcommand released-command \
    cmd.* exposed survived wrongprofile sshvolumefail readyexit commandfail rmfail listfail neverready sshfail command.before settings.before
  : >calls
  : >ts-calls
}
# Run the actual pipe under a controlling terminal, also on macOS where
# script(1) takes a command and arguments instead of a command string.
answer_prompt() {
  # BSD script sends an extra EOF as soon as its input closes. Keep the
  # terminal open until the command returns. The clock bounds that on a broken
  # fixture: a number of tries says nothing about a busy machine.
  printf '%s\n' "$1"
  asked_at=$(/bin/date +%s)
  while [ ! -f status ] && [ "$(($(/bin/date +%s) - asked_at))" -lt 45 ]; do
    /bin/sleep 0.05
  done
  # util-linux script waits two seconds for an answer that was never asked for
  # to be read, unless it sees first that the command has ended.
  /bin/sleep 0.1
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
# shellcheck source=tests/unit/portable-worker/update-helpers.sh
. "$checks/update-helpers.sh"
if [ "$part" = slow ]; then
  /bin/sleep 4
  tries=0
  while [ "$tries" -lt 40 ]; do
    tries=$((tries + 1))
    echo "- $tries"
    /bin/sleep 0.1
  done
  echo 'ok - slow'
  exit 0
fi
if [ "$part" = assertions ]; then
  # shellcheck source=tests/unit/portable-worker/assertion-checks.sh
  . "$checks/assertion-checks.sh"
  exit 0
fi
if [ "$part" = endless ]; then
  # With nothing left to stop, the watcher leaves the rest to this shell.
  trap '' HUP INT TERM PIPE
  rm -rf "$fixture"
  # It ends only once nobody reads this any more, as when the test is gone.
  while echo 'a line that comes again and again, as from a shell that cannot end'; do :; done
  trap - EXIT
  exit 1
fi
if [ "$part" = inherited ]; then
  status=0
  # As if the signal came while a command failed with 3, which must not be lost.
  (sh -c 'exit 3' || finish) || status=$?
  [ -d "$fixture" ] || { echo 'FAILED: a subshell cleaned up'; exit 1; }
  [ "$status" = 3 ] || give_up "the subshell exited $status"
  echo 'ok - a subshell leaves the clean-up to its parent'
  exit 0
fi
if [ "$part" = unknown ]; then
  # The child that has to tell is killed, see read_self. This helper is left to
  # the watcher, which cannot ask either.
  with_helper 2.43.0-beta
  status=0
  (sh -c 'exit 3' || finish) || status=$?
  [ -d "$fixture" ] || { echo 'FAILED: a subshell cleaned up'; exit 1; }
  [ "$status" = 3 ] || give_up "the subshell exited $status"
  echo "ok - a subshell left helper $(cat "p.$(helper_id)") in $fixture"
  exit 0
fi
if [ "$part" = broken ]; then
  echo '- a command that fails'
  must echo 'what it wrote'
  false
fi
if [ "$part" = broken-host ]; then
  installed 2.43.0-beta
  goes_on 'a wait in between'
  printf '#!/bin/sh\nexit 3\n' >"$command"
  must "$command" update
fi
# Goes on for 16 seconds, which is longer than the tests let these parts be silent.
slow_progress() {
  n=0
  while [ "$n" -lt 32 ]; do
    /bin/sleep 0.5
    n=$((n + 1))
    echo "$n" >>helper-log
  done
}
case $part in beside*)
  fresh
  : >helper-log
  patience=3
  echo '- a run beside this script'
  count_rounds
  # shellcheck disable=SC2317,SC2329 # Called by beside.
  works() {
    round 'before call 1'
    slow_progress &
    await grep -qx 32 helper-log
  }
  # shellcheck disable=SC2317,SC2329 # Called by beside.
  stalls() {
    round 'before call 1'
    /bin/sleep 600
  }
  # shellcheck disable=SC2317,SC2329 # Called by beside.
  breaks() {
    round 'before call 2'
    must echo 'what it wrote'
    echo 'what it called' >calls
    false
  }
  case $part in
    beside) beside works works ;;
    beside-stalled) beside stalls stalls ;;
    beside-broken) beside breaks breaks ;;
    *) give_up "no part $part" ;;
  esac
  finish_beside
  echo 'ok - waited for a run beside this script'
  exit 0 ;;
esac
if [ "$part" = stuck ]; then
  fresh
  : >helper-log
  patience=3
  slow_progress &
  await grep -qx 32 helper-log
  echo 'ok - waited for slow progress'
  # A helper that only waits is no progress.
  while [ -d "$bin" ]; do
    echo 'container inspect' >>calls
    echo 'exec abcdef worker-helper 20' >>calls
    /bin/sleep 0.1
  done 2>/dev/null &
  await [ -f never ]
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
# Each part starts from a fixture of its own, so any of them can run alone or
# beside the others.
known=no
wanted() {
  case $part in
    all|"$1") known=yes ;;
    # The slices of the parts that kill.
    "$1"-before*|"$1"-after*) [ "${1%interruptions}" != "$1" ] && known=yes ;;
    *) return 1 ;;
  esac
}
if wanted setup; then
  # shellcheck source=tests/unit/portable-worker/setup-checks.sh
  . "$checks/setup-checks.sh"
fi
if wanted setup-relaxed; then
  # shellcheck source=tests/unit/portable-worker/setup-relaxed-checks.sh
  . "$checks/setup-relaxed-checks.sh"
fi
if wanted setup-options; then
  # shellcheck source=tests/unit/portable-worker/setup-option-checks.sh
  . "$checks/setup-option-checks.sh"
fi
if wanted updates; then
  # shellcheck source=tests/unit/portable-worker/update-checks.sh
  . "$checks/update-checks.sh"
fi
if wanted update-channels; then
  # shellcheck source=tests/unit/portable-worker/update-channel-checks.sh
  . "$checks/update-channel-checks.sh"
fi
if wanted rollbacks; then
  # shellcheck source=tests/unit/portable-worker/rollback-checks.sh
  . "$checks/rollback-checks.sh"
fi
if wanted failures; then
  # shellcheck source=tests/unit/portable-worker/failure-checks.sh
  . "$checks/failure-checks.sh"
fi
if wanted interruptions; then
  # shellcheck source=tests/unit/portable-worker/interruption-checks.sh
  . "$checks/interruption-checks.sh"
fi
if wanted helper; then
  # shellcheck source=tests/unit/portable-worker/helper-checks.sh
  . "$checks/helper-checks.sh"
fi
if wanted helper-requests; then
  # shellcheck source=tests/unit/portable-worker/helper-request-checks.sh
  . "$checks/helper-request-checks.sh"
fi
if wanted helper-failures; then
  # shellcheck source=tests/unit/portable-worker/helper-failure-checks.sh
  . "$checks/helper-failure-checks.sh"
fi
if wanted helper-recovery; then
  # shellcheck source=tests/unit/portable-worker/helper-recovery-checks.sh
  . "$checks/helper-recovery-checks.sh"
fi
if wanted helper-releases; then
  # shellcheck source=tests/unit/portable-worker/helper-release-checks.sh
  . "$checks/helper-release-checks.sh"
fi
if wanted helper-interruptions; then
  # shellcheck source=tests/unit/portable-worker/helper-interruption-checks.sh
  . "$checks/helper-interruption-checks.sh"
fi
# A misspelled part must not pass because it ran nothing.
[ "$known" = yes ] || give_up "no part $part"
