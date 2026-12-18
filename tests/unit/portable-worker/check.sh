#!/bin/sh
# Run from the repository root. No real client, daemon, network or shell rc.
set -eu
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
export HOME="$fixture/test home" SHELL=/bin/zsh
export installer="$PWD/apps/web-public/public/worker.sh"
bin=$fixture/bin
mkdir "$bin" "$HOME"
cp tests/unit/portable-worker/docker "$bin/"
cat >"$bin/curl" <<'CURL'
#!/bin/sh
if [ ! -f attempted ]; then touch attempted; exit 1; fi
touch ready
CURL
cat >"$bin/tailscale" <<'TAILSCALE'
#!/bin/sh
echo 'orkworker_secret-canary' >&2
if [ ! -f signed-in ]; then
  printf '\nTo authenticate, visit:\n\n\thttps://login.tailscale.com/a/fixture\n\n' >&2
  touch signed-in
fi
TAILSCALE
echo '#!/bin/sh' >"$bin/sleep"
chmod +x "$bin"/*
# Keep even the missing-Docker test isolated from system binaries in PATH.
for tool in awk bash cat chmod grep hostname mkdir mktemp mv rm rmdir seq sh tail touch tr uname; do
  ln -s "$(command -v "$tool")" "$bin/$tool"
done
host_path=$PATH
export PATH="$bin"
cd "$HOME"
command=$HOME/.local/bin/ork-worker
config=$HOME/.config/ork-worker
repo=ghcr.io/orkestrator-ai/orkestrator-v2-worker
printf '%064d\n' 1 >sha
first=$repo@sha256:$(cat sha)

abort() { echo "FAILED: $*"; cat output calls; exit 1; }
has() { grep -qF -- "$2" "$1" || abort "missing $2 in $1"; }
lacks() { if grep -qF -- "$2" "$1"; then abort "unexpected $2 in $1"; fi; }
safe() {
  lacks output secret-canary
  lacks output orkworker_
  lacks calls --privileged
  lacks calls docker.sock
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
fresh() {
  rm -rf .config .local .zshrc
  rm -f owner volume state attempted ready relaxed neither failpair bootstrap offline unavailable race signed-in
  : >calls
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
  rm -f status
  if [ "$(uname -s)" = Darwin ]; then
    answer_prompt "$1" | PATH=$host_path script -q /dev/null /bin/sh run >raw 2>&1
  else
    answer_prompt "$1" | PATH=$host_path SHELL=/bin/sh script -q -c '/bin/sh run' /dev/null >raw 2>&1
  fi
  tr -d '\r' <raw >output
  [ "$(cat status)" = "$2" ] || abort 'unexpected interactive exit status'
  safe
}

fresh
mv "$bin/docker" "$bin/disabled"
if cat "$installer" | sh >output 2>&1; then abort 'missing docker'; fi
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
touch bootstrap race
terminal '' 0
has calls 'worker:release'
has calls 'worker:2.42.1-beta'
has calls "--network none --mount type=volume,dst=/home/bun $first start --check"
lacks calls --security-opt
has calls "src=ork-worker-home,dst=/home/bun $first"
has output 'https://login.tailscale.com/a/fixture'
has output 'Settings → Machines → Add machine'
has output 'Machine name or HTTPS address: https://ork-worker.example.ts.net'
has output 'Gateway token of that machine: orkpair_'
lacks output 'Backend still starting'
has "$config/settings" "standard ${first##*@} 2 4g 4096"
[ -f ready ] || abort 'backend readiness'
[ "$(grep -c 'worker-pair' calls)" = 2 ] || abort 'retry after backend restart'
echo 'ok - bootstrap, standard sandbox, TTY login, delayed backend and pairing'

: >calls
terminal '' 0
lacks output 'https://login.tailscale.com/'
lacks calls 'start --check'
lacks calls 'run '
lacks calls 'pull '
lacks calls 'start abcdef'
has calls 'worker-pair'
"$command" stop >output 2>&1
has calls 'stop abcdef'
"$command" >output 2>&1
has calls 'start abcdef'
lacks output orkpair_
: >calls
rm state
"$command" >output 2>&1
has calls "src=ork-worker-home,dst=/home/bun $first"
lacks calls 'start --check'
lacks calls 'exec '
lacks calls 'pull '
safe
echo 'ok - repeat while running, stopped and missing, with no pairing when redirected'

touch failpair
terminal '' 1
failure
has output 'could not issue a pairing code'
echo 'ok - pairing failure suppresses partial output'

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
has "$config/settings" "relaxed ${first##*@} 2 4g 4096"
: >calls
rm state
terminal '' 0
lacks output 'Allow relaxed mode?'
lacks calls 'start --check'
has calls 'systempaths=unconfined'
has calls '--cpus 2 --memory 4g --pids-limit 4096'
echo 'ok - relaxed consent via terminal and saved sandbox on recreation'

"$command" doctor >output 2>&1
failure
has output 'Docker: client 29.0.1, engine 29.0.1 linux/arm64 runc (Desktop)'
has output 'seccomp=yes'
has output 'rootless=yes'
has output 'Container: running'
has output 'A worker service exited.'
has output 'relaxed=passed-no-inner-cgroups'
echo 'ok - doctor reports only safe metadata and worker milestones'

: >calls
touch unavailable
if "$command" update >output 2>&1; then abort 'failed update'; fi
failure
lacks calls 'stop abcdef'
rm unavailable
printf '%064d\n' 2 >sha
"$command" update >output 2>&1
has calls 'stop abcdef'
has calls 'rm abcdef'
lacks calls 'volume create'
has calls 'systempaths=unconfined'
has calls "src=ork-worker-home,dst=/home/bun $repo@sha256:$(cat sha)"
has "$config/settings" "relaxed sha256:$(cat sha)"
safe
echo 'ok - failed pull preserves worker, update pins new digest on same volume'

: >calls
echo foreign >owner
if "$command" stop >output 2>&1; then abort 'foreign container'; fi
failure
lacks calls 'stop abcdef'
lacks calls 'logs '
rm state volume
if "$command" >output 2>&1; then abort 'missing volume'; fi
failure
lacks calls 'volume create'
lacks calls 'run '
echo 'ok - foreign container and lost volume are left alone'
