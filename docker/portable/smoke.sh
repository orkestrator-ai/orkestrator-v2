#!/usr/bin/env bash
# Disconnected test of the shipping bundle. No nesting, pulls, account
# sign-in or host mounts. The user's Docker sandbox stays intact.
set -euo pipefail
image=${1:?usage: bash docker/portable/smoke.sh IMAGE}
session_id=${SESSION_ID:-$(openssl rand -hex 16)}
docker run --rm --label "orkestrator.agent-session=$session_id" --network none --pull never \
  --mount type=volume,dst=/home/bun -i "$image" bash -seu <<'CONTAINER'
umask 077
test "$(id -un)" = bun
test "$(bun --version)" = "$(jq -er .version /opt/seed/bun-pins.json)"
test -w "$HOME"
mountpoint -q "$HOME"
for tool in xz unzip wget gpg rg fzf delta starship less man nano vim sudo dig inotifywait playwright; do
  command -v "$tool" >/dev/null
done
if sudo -n true 2>/dev/null; then exit 1; fi
test "$LANG" = en_US.UTF-8
test "$LANGUAGE" = en_US:en
test "$LC_ALL" = en_US.UTF-8
test "$(locale charmap)" = UTF-8
test "$(locale -k territory)" = 'territory="United States"'
NODE_PATH=/opt/playwright/node_modules node /usr/local/share/verify-playwright.cjs
mise --version
test "$MISE_SELF_UPDATE_AVAILABLE" = false
(
  workspace=$(mktemp -d "$HOME/project.XXXXXX")
  cd "$workspace"
  cat >mise.toml <<TOML
[tools]
bun = "$(bun --version)"
[env]
WORKER_MISE_SMOKE = "trusted"
[tasks.install]
run = 'bun --version > installed'
TOML
  mise trust
  mise install
  mise run install
  test "$(cat installed)" = "$(bun --version)"
  test "$(readlink -f "$(mise which bun)")" = /usr/local/bin/bun
  zsh -ic 'typeset -f _mise_hook >/dev/null && test "$WORKER_MISE_SMOKE" = trusted && test "$STARSHIP_SHELL" = zsh'
  # A separate checkout must not inherit the first checkout's trust.
  cd "$(mktemp -d "$HOME/other.XXXXXX")"
  printf '%s\n' '[env]' 'WORKER_MISE_SMOKE = "untrusted"' >mise.toml
  zsh -ic 'test -z "$WORKER_MISE_SMOKE"' </dev/null
)
echo 'Local setup, scoped mise trust, shell tools, locale and Chromium verified'
test ! -u /usr/bin/newuidmap
test ! -u /usr/bin/newgidmap
test "$(getcap /usr/bin/newuidmap)" = "/usr/bin/newuidmap cap_setuid=ep"
test "$(getcap /usr/bin/newgidmap)" = "/usr/bin/newgidmap cap_setgid=ep"
echo 'Writable worker volume and scoped UID/GID helper capabilities verified'
# Check the full policy delta against the checksum-pinned input, including
# architecture filters, capability gates and the clone3 ENOSYS fallback.
jq -e --slurpfile base /usr/local/share/moby-profiles/default.json '
  .defaultAction == "SCMP_ACT_ERRNO" and
  (del(.syscalls[-2:]) == ($base[0] | del(.syscalls[] | select(.names == ["clone"])))) and
  (.syscalls[-2] == {names:["keyctl"], action:"SCMP_ACT_ERRNO", errnoRet:38}) and
  ((.syscalls[-1] | del(.comment)) == {
    action:"SCMP_ACT_ALLOW", excludes:{caps:["CAP_SYS_ADMIN"]},
    names:["clone","unshare","setns","sethostname","mount","umount2","pivot_root",
           "open_tree","move_mount","mount_setattr","fsopen","fsconfig","fsmount"]
  })' /usr/local/share/worker-seccomp.json >/dev/null
echo 'Seccomp exceptions checked against the Moby baseline'
check_hint() {
  local message result=0
  message=$(worker-probe Test bash -c 'echo "private-example $1" >&2; exit 125' _ "$1" 2>&1) || result=$?
  [[ $result == 125 && $message == *"$2"* && $message != *private-example* ]]
}
check_hint 'fork/exec /proc/self/exe: operation not permitted' 'Namespace creation'
check_hint 'newuidmap: write to uid_map failed: Operation not permitted' 'UID/GID'
check_hint 'fstype: overlay, err: invalid argument' 'dedicated Docker volume'
check_hint 'error mounting "proc" to rootfs at "/proc": operation not permitted' 'system path'
check_hint 'unclassified failure' 'exit status 125'
test -z "$(worker-probe Test echo noisy-success 2>&1)"
echo 'Preflight diagnostics preserve the error status and suppress raw output'
if start --check > /tmp/check 2>&1; then exit 1; fi
grep -q 'Portable worker preflight' /tmp/check
if DOCKER_HOST=tcp://127.0.0.1:2375 start --check > /tmp/deny 2>&1; then exit 1; fi
grep -q 'external Docker daemon' /tmp/deny
for helper in worker-pair worker-login; do
  if "$helper" > /tmp/deny 2>&1; then exit 1; fi
  grep -q 'private terminal' /tmp/deny
done
test ! -e "$XDG_RUNTIME_DIR/gateway-auth.json"
test ! -e "$HOME/worker"
echo 'Unsupported sandbox, external daemon and non-interactive login refused before setup'
mkdir -m700 "$XDG_RUNTIME_DIR"
tailscaled --tun=userspace-networking --state=mem: --statedir="$XDG_RUNTIME_DIR/ts" --socket="$XDG_RUNTIME_DIR/ts.sock" >/dev/null 2>&1 &
ts=$!
trap 'kill -TERM "$ts" 2>/dev/null || true; wait "$ts" || true' EXIT
for attempt in {1..30}; do
  if tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" status --json 2>/dev/null | jq -e '.BackendState == "NeedsLogin"' > /dev/null; then break; fi
  sleep .2
done
tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" status --json | jq -e '.BackendState == "NeedsLogin"' >/dev/null
test ! -e "$XDG_RUNTIME_DIR/ts/tailscaled.state"
echo 'Userspace Tailscale started offline with no login'
# Exercise the bundled daemon as bun. Keep preferences inside this container.
for enabled in true false; do
  tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" set --ssh="$enabled"
  # The launcher's status filter: the daemon must report a JSON boolean.
  [ "$(tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" debug prefs | jq -r '.RunSSH | booleans')" = "$enabled" ]
done
echo 'Tailscale SSH enabled and disabled offline'

worker-seed
data=$HOME/worker
test -f "$data/backend/current/node_modules/orkestrator/dist/portable-worker-v1"
test -f /bin/busybox
# Use the real standalone launcher with no egress. Tool provisioning will
# fail offline, which the launcher allows. Never print any gateway response.
start_launcher() {
bun --no-env-file "$data/backend/launcher.js" "$data" >/tmp/launcher 2>&1 &
launcher=$!
trap 'kill -TERM "$launcher" "$ts" 2>/dev/null || true; wait || true' EXIT
for attempt in {1..120}; do
  [[ -f "$data/backend-instance.json" ]] && break
  kill -0 "$launcher" || exit 1
  sleep .5
done
test -f "$data/backend-instance.json"
test ! -e "$data/gateway-auth.json"
test "$(stat -c '%a' "$XDG_RUNTIME_DIR/gateway-auth.json")" = 600
echo 'Standalone launcher reached readiness with private runtime credentials'
}
start_launcher
credential_digest=$(sha256sum "$XDG_RUNTIME_DIR/gateway-auth.json")
# Exercise the real interactive helper, capturing its output only in memory.
bun --no-env-file - <<'BUN'
const root = "http://127.0.0.1:38443/__orkestrator/";
function check(value, stage) { if (!value) throw new Error("Failed: " + stage); }
const tty = Bun.spawnSync(["script","-qec","worker-pair","/dev/null"],{stdin:"ignore",stdout:"pipe",stderr:"ignore"});
const code = tty.stdout.toString().match(/orkpair_[\w-]{43}/)?.[0];
check(tty.exitCode===0 && code,"mint");
const pair = value => fetch(root+"portable-pair",{method:"POST", headers:{authorization:"Bearer "+value}});
check((await pair(code+"z")).status===403,"wrong code");
const response=await pair(code);
const token=response.headers.get("x-orkestrator-worker");
check(response.status===204 && token?.startsWith("orkworker_"),"exchange");
check((await pair(code)).status===403,"replay");
const headers={authorization:"Bearer "+token,"content-type":"application/json"};
check((await fetch(root+"hello",{headers})).ok,"authenticated hello");
const invoke=command=>fetch(root+"invoke",{method:"POST",headers,body:JSON.stringify({command,args:{}})});
const status=await invoke("get_node_status");
check(status.ok && (await status.text()).includes('"registrationEnabled":false'),"leaf mode");
const maintenance=await invoke("get_host_maintenance");
check(maintenance.ok && (await maintenance.text()).includes("standalone"),"remote updates");
process.stdout.write("One-time pairing, authenticated hello, leaf policy and updater passed\n");
BUN
# Restart the launcher with the same installed release and runtime directory.
kill -TERM "$launcher"
wait "$launcher" || true
test ! -e "$data/backend-instance.json"
start_launcher
kill -0 "$ts"
test "$credential_digest" = "$(sha256sum "$XDG_RUNTIME_DIR/gateway-auth.json")"
bun --no-env-file - <<'BUN'
const {token}=await Bun.file(process.env.XDG_RUNTIME_DIR+"/gateway-auth.json").json();
const response=await fetch("http://127.0.0.1:38443/__orkestrator/hello",{headers:{authorization:"Bearer "+token}});
if(!response.ok) throw new Error("Restart failed");
process.stdout.write("Backend relaunch preserved gateway access and Tailscale process\n");
BUN
# Simulate a fresh tmpfs with a retained home. The old bearer stays in this
# test process and is never passed to the launcher or printed.
kill -TERM "$launcher" "$ts"
wait "$launcher" || true
wait "$ts" || true
trap - EXIT
test ! -e "$data/backend-instance.json"
bun --no-env-file - <<'BUN'
const auth = process.env.XDG_RUNTIME_DIR + "/gateway-auth.json";
const { token } = await Bun.file(auth).json();
await Bun.file(auth).delete();
const data = process.env.HOME + "/worker";
// Pretend an older image with another Bun seeded this home. The new image's
// seed must record its own runtime and keep everything else.
const service = data + "/backend/service.json";
const { realpathSync } = require("node:fs");
const seeded = await Bun.file(service).json();
const release = realpathSync(data + "/backend/current");
await Bun.write(service, JSON.stringify({ ...seeded, bun: "/old/bun", bunVersion: "0.0.1" }));
if (Bun.spawnSync(["worker-seed"], { stdout:"ignore", stderr:"ignore" }).exitCode !== 0)
  throw new Error("Fresh seed failed");
const refreshed = await Bun.file(service).json();
if (
  refreshed.bunVersion !== Bun.version ||
  refreshed.bun !== Bun.which("bun") ||
  JSON.stringify(refreshed.args) !== JSON.stringify(seeded.args) ||
  refreshed.installedAt !== seeded.installedAt ||
  realpathSync(data + "/backend/current") !== release
)
  throw new Error("Image replacement left a stale runtime record");
process.stdout.write("Retained home records the running image's Bun and keeps its release\n");
const child = Bun.spawn(["bun", "--no-env-file", data+"/backend/launcher.js", data], {
  stdout:"ignore", stderr:"ignore",
});
try {
  const instance = Bun.file(data + "/backend-instance.json");
  for (let i=0; i<120 && !(await instance.exists()) && child.exitCode === null; i++) await Bun.sleep(500);
  if (!(await instance.exists())) throw new Error("Fresh launch failed");
  const hello = async value => (await fetch("http://127.0.0.1:38443/__orkestrator/hello",{
    headers:{authorization:"Bearer "+value},redirect:"manual",
  })).status;
  if (await hello(token) !== 401 || await hello((await Bun.file(auth).json()).token) !== 200)
    throw new Error("Boot credential rotation failed");
  process.stdout.write("Fresh seed on the same home rejected the previous bearer\n");
} finally {
  child.kill("SIGTERM");
  await child.exited;
}
BUN
CONTAINER
# The supervisor itself: everything after preflight. Only the parts that need
# a nested engine (preflight, rootlesskit, docker) are replaced by shims; the
# seed, Tailscale daemon and standalone launcher are the shipped ones.
# Each start is followed by a real bun install, on a fresh home volume and on
# one whose Bun cache belongs to root, as images up to 2.43.5-beta left it.
# --rm also removes the fresh home, which is an anonymous volume.
supervisor_checks() {
docker run --rm --label "orkestrator.agent-session=$session_id" --network none --pull never \
  --mount "type=volume,${2:+src=$2,}dst=/home/bun" -i "$image" bash -seu -s "$1" <<'CONTAINER'
umask 077
kind=$1
tree() { (cd "$1" && find . -path ./worker -prune -o -printf '%P %l %i %U:%G %m %s %T@\n' | sort | sha256sum); }
# A local tarball goes through the cache and needs no network.
install_package() (
  cd "$(mktemp -d)"
  mkdir package app
  echo '{"name":"cached","version":"1.0.0"}' > package/package.json
  tar -czf cached.tgz package
  cd app
  echo '{"name":"app","dependencies":{"cached":"file:../cached.tgz"}}' > package.json
  bun install > ../log 2>&1 || { cat ../log; exit 1; }
  test -f node_modules/cached/package.json
  test -n "$(find "$HOME/.bun/install/cache" -name '@T@*' -user bun -print -quit)"
)
user_files() (cd "$HOME" && stat -c '%n %i %u:%g %a %Y' project/source .config/gh/hosts.yml worker/kept .gitconfig)
asides() { find "$HOME" -maxdepth 1 -name '.bun.root-owned-*'; }
if [[ $kind == fresh ]]; then
  foreign=$(find "$HOME" ! -user bun -print -quit)
  [[ -z $foreign ]] || { echo "The image ships $foreign, not owned by bun"; exit 1; }
else
  test "$(stat -c %u "$HOME/.bun/install/cache")" = 0
  if failure=$(install_package); then exit 1; fi
  [[ $failure == *"cannot write files to cache directory"*EACCES* ]] || { echo "$failure"; exit 1; }
  mkdir -p "$HOME/project" "$HOME/.config/gh" "$HOME/worker"
  for file in project/source .config/gh/hosts.yml worker/kept .gitconfig; do echo "$file" > "$HOME/$file"; done
  kept=$(user_files)
  cache=$(tree "$HOME/.bun")
fi
check_install() {
  install_package
  if [[ $kind == fresh ]]; then test -z "$(asides)"; return; fi
  # Set aside once, whole and unchanged. Everything else stays in place.
  test "$(asides | wc -l)" = 1
  test "$(tree "$(asides)")" = "$cache"
  test "$(user_files)" = "$kept"
}
shims=$(mktemp -d)
printf '#!/bin/sh\nexit 0\n' > "$shims/preflight"
# The engine runs until told to fail, then exits like a crashed dockerd.
printf '#!/bin/sh\nwhile [ ! -e /tmp/stop-engine ]; do sleep .2; done\nexit 1\n' > "$shims/rootlesskit"
cat > "$shims/docker" <<'SHIM'
#!/bin/bash
case $1 in
  info) if [[ $* == *CgroupDriver* ]]; then echo systemd; else echo '["name=rootless"]'; fi ;;
  import) cat > /dev/null; echo import >> /tmp/engine.log ;;
  run) echo run >> /tmp/engine.log ;;
  image) echo cleanup >> /tmp/engine.log ;;
  *) exit 1 ;;
esac
SHIM
chmod 755 "$shims"/*
export PATH="$shims:$PATH"
data=$HOME/worker
supervise() {
  rm -rf -- "$XDG_RUNTIME_DIR" /tmp/stop-engine /tmp/engine.log
  start > /tmp/start.out 2>&1 &
  supervisor=$!
  for attempt in {1..120}; do
    [[ -f "$data/backend-instance.json" ]] && break
    kill -0 "$supervisor"
    sleep .5
  done
  test -f "$data/backend-instance.json"
  # The isolated probe ran and was cleaned up before any service started
  # (the backend's own Docker calls follow it).
  test "$(head -n 3 /tmp/engine.log | paste -sd,)" = import,run,cleanup
  tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" status --json | jq -e '.BackendState == "NeedsLogin"' >/dev/null
}
# A supervised service that dies ends the session and stops the others.
supervise
check_install
created=$(stat -c %i "$HOME/.bun")
touch /tmp/stop-engine
status=0
wait "$supervisor" || status=$?
test "$status" = 1
grep -q 'A worker service exited' /tmp/start.out
test ! -e "$data/backend-instance.json"
if tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" status >/dev/null 2>&1; then exit 1; fi
echo 'Loss of a supervised service stopped the backend and Tailscale'
# A stop request ends the session cleanly and stops every child.
supervise
check_install
test "$(stat -c %i "$HOME/.bun")" = "$created"
echo "bun install wrote to its cache after a start and a restart ($kind home)"
kill -TERM "$supervisor"
wait "$supervisor"
test ! -e "$data/backend-instance.json"
if tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" status >/dev/null 2>&1; then exit 1; fi
echo 'A stop request ended the session and every supervised service'
if [[ $kind == fresh ]]; then exit 0; fi
seed() { HOME=$1 XDG_RUNTIME_DIR=$(mktemp -d) worker-seed 2>&1; }
# A start interrupted after the rename leaves no cache directory at all.
rm -rf "$HOME/.bun"
seed "$HOME" > /dev/null
check_install
# The other layouts share the release seeded above, so each start is quick.
cd "$HOME/cases"
for case in *; do ln -s "$HOME/worker" "$case/worker"; done
# Anything but a cache-only tree of root's stays put, and the log says why.
left_alone() {
  local before output
  before=$(tree "$1")
  output=$(seed "$PWD/$1")
  [[ $output == *"Left the unwritable Bun cache $PWD/$1/.bun/install/cache alone: $2"* && $(tree "$1") == "$before" ]] ||
    { echo "Unexpected repair of $1: $output"; exit 1; }
}
left_alone linked "$PWD/linked/.bun is a symbolic link"
left_alone linked-install "$PWD/linked-install/.bun/install is a symbolic link"
left_alone linked-cache "$PWD/linked-cache/.bun/install/cache is a symbolic link"
left_alone tool-only "$PWD/tool-only/.bun/install is not a readable directory"
left_alone tool-beside "$PWD/tool-beside/.bun holds more than the cache"
left_alone data-beside "$PWD/data-beside/.bun/install holds more than the cache"
left_alone mixed "$PWD/mixed/.bun holds files that are not root's"
left_alone foreign 'it does not belong to root'
# Nothing to repair, so nothing to report.
for case in no-cache linked-working; do
  before=$(tree "$case")
  output=$(seed "$PWD/$case")
  [[ -z $output && $(tree "$case") == "$before" ]] || { echo "Unexpected repair of $case: $output"; exit 1; }
done
# Only the part that root owns moves, whole, to the path that the log names.
moves() {
  local content output aside
  content=$(tree "$1/$2")
  output=$(seed "$PWD/$1")
  aside=${output#Moved a root-owned Bun cache aside to }
  [[ $aside == "$PWD/$1/$2.root-owned-"* && ! -e $1/$2 && $(tree "$aside") == "$content" ]] ||
    { echo "Unexpected repair of $1: $output"; exit 1; }
  test "$(cat "$1/.bun/bin/tool")" = tool
  (HOME=$PWD/$1; install_package)
}
moves root-install .bun/install
moves root-cache .bun/install/cache
echo 'Cache repair survived an interrupted start and left links and other files alone'
CONTAINER
}
affected=$(docker volume create --label "orkestrator.agent-session=$session_id")
trap 'docker volume rm "$affected" >/dev/null' EXIT
# A real root install recreates the affected cache whatever the image ships.
docker run --rm --user root --label "orkestrator.agent-session=$session_id" --network none --pull never \
  --mount "type=volume,src=$affected,dst=/home/bun" -i "$image" bash -seu <<'CONTAINER'
umask 022
mkdir -p /tmp/seed/package "$HOME/cases"
cd /tmp/seed
echo '{"name":"seeded","version":"1.0.0"}' > package/package.json
tar -czf seeded.tgz package
echo '{"name":"seed","dependencies":{"seeded":"file:seeded.tgz"}}' > package.json
bun install > /dev/null 2>&1
# The shipped cache has no .tmp, which decides the error Bun reports.
rm -rf "$HOME/.bun/install/cache/.tmp"
cd "$HOME/cases"
mkdir -p linked/target linked-working/target {linked-install,linked-cache,foreign}/.bun \
  {tool-only,tool-beside,data-beside,mixed,no-cache,root-install,root-cache}/.bun/bin linked-cache/.bun/install
for root in linked/target {tool-beside,data-beside,mixed,foreign,root-install,root-cache}/.bun; do
  cp -R "$HOME/.bun/install" "$root/"
done
ln -s target linked/.bun
ln -s target linked-working/.bun
ln -s missing linked-install/.bun/install
ln -s missing linked-cache/.bun/install/cache
for case in tool-only tool-beside no-cache root-install root-cache; do echo tool > "$case/.bun/bin/tool"; done
rmdir data-beside/.bun/bin mixed/.bun/bin
echo data > data-beside/.bun/install/data
echo mine > mixed/.bun/install/cache/mine
chown bun:bun . ./* linked-working/target mixed/.bun/install/cache/mine linked-cache/.bun
chown -R bun:bun no-cache/.bun {root-install,root-cache}/.bun/bin
chown bun:bun {root-install,root-cache}/.bun root-cache/.bun/install
chown -R 1234:1234 foreign/.bun
CONTAINER
# Both homes are independent, so check them side by side.
logs=$(mktemp -d)
trap 'rm -rf -- "$logs"; docker volume rm "$affected" >/dev/null' EXIT
supervisor_checks fresh > "$logs/fresh" 2>&1 &
fresh=$!
supervisor_checks affected "$affected" > "$logs/affected" 2>&1 &
other=$!
status=0
wait "$fresh" || { status=1; echo 'FAILED on a fresh home volume'; }
wait "$other" || { status=1; echo 'FAILED on an affected home volume'; }
cat "$logs/fresh" "$logs/affected"
exit "$status"
