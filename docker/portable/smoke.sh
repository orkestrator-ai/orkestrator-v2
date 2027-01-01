#!/usr/bin/env bash
# Disconnected test of the shipping bundle. No pulls, account sign-in or host
# mounts. Only the command sandbox check nests. It needs a host that can run a
# worker. ACCEPT_RELAXED=1 consents to relaxed mode for that one container where
# the standard sandbox refuses a worker. SANDBOX_OPTIONAL=1 reports a host that
# refuses the namespaces or mounts of a worker instead of failing. A worker that
# fails for any other reason always fails the test.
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
for tool in xz zip unzip wget gpg rg fzf delta starship less man nano vim sudo dig inotifywait python3 playwright \
  gcc g++ cc c++ ld make pkg-config bwrap socat; do
  command -v "$tool" >/dev/null || { echo "The image is missing $tool" >&2; exit 1; }
done
# This shell has the image's own environment. Login shells must keep each folder of
# its PATH and the variables its tools need, also one that starts without the
# image's environment, as over SSH.
check_login_shell() {
  local label=$1 found login_path folder folders name
  shift
  # The marker skips whatever an interactive shell prints first.
  found=$("$@" 'printf "\nlogin:docker=%s\n" "$(command -v docker)"; env | sed "s/^/login:/"' 2>/dev/null </dev/null |
    sed -n 's/^login://p') || :
  login_path=$(sed -n 's/^PATH=//p' <<<"$found")
  IFS=: read -ra folders <<<"$PATH"
  for folder in "${folders[@]}"; do
    [[ ":$login_path:" == *":$folder:"* ]] || { echo "A login shell ($label) lost $folder from PATH" >&2; exit 1; }
  done
  grep -Fqx 'docker=/opt/engine/docker' <<<"$found" ||
    { echo "A login shell ($label) does not find the worker's own Docker" >&2; exit 1; }
  for name in DOCKER_HOST LANG LANGUAGE LC_ALL PLAYWRIGHT_BROWSERS_PATH MISE_SELF_UPDATE_AVAILABLE STARSHIP_CONFIG; do
    grep -Fqx "$name=${!name}" <<<"$found" ||
      { echo "A login shell ($label) does not have the image's $name" >&2; exit 1; }
  done
}
for login in 'bash -lc' 'sh -lc' 'zsh -lc' 'bash -ilc' 'zsh -ilc'; do
  read -ra command <<<"$login"
  check_login_shell "$login" "${command[@]}"
done
for login in 'bash -lc' 'sh -lc' 'zsh -lc'; do
  read -ra command <<<"$login"
  check_login_shell "$login without the image environment" env -i HOME="$HOME" PATH=/usr/bin:/bin "${command[@]}"
done
# zsh inherits PATH, so it can start with only some of the image's folders.
check_login_shell 'zsh -lc with part of the image PATH' \
  env -i HOME="$HOME" PATH=/opt/engine:/usr/bin:/bin zsh -lc
# It keeps other entries: in front of a PATH it completes, in place in a complete one.
test "$(PATH=/opt/engine:/opt/extra:/usr/bin:/bin zsh -lc 'echo "$PATH"')" = "/opt/extra:$PATH"
test "$(PATH=$PATH:/opt/extra zsh -lc 'echo "$PATH"')" = "$PATH:/opt/extra"
echo 'Login shells keep every PATH folder and tool variable of the image and find its Docker'
zip -v >/dev/null
python3 --version
if sudo -n true 2>/dev/null; then exit 1; fi
test "$LANG" = en_US.UTF-8
test "$LANGUAGE" = en_US:en
test "$LC_ALL" = en_US.UTF-8
test "$(locale charmap)" = UTF-8
test "$(locale -k territory)" = 'territory="United States"'
NODE_PATH=/opt/playwright/node_modules node /usr/local/share/verify-playwright.cjs
mise --version
test "$MISE_SELF_UPDATE_AVAILABLE" = false
# The optional update helper: this same image, run with the ork-worker command.
test -x /usr/local/bin/worker-helper
sh -n /usr/local/share/ork-worker-command
if ORK_WORKER_HELPER=1 DOCKER_HOST=unix:///nonexistent sh /usr/local/share/ork-worker-command helper-serve 2>/tmp/helper; then exit 1; fi
grep -qx 'The update helper could not identify its container.' /tmp/helper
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
# Compile, link and run as bun with only what the image contains.
(
  cd "$(mktemp -d "$HOME/native.XXXXXX")"
  cat >hello.c <<'C'
#include <stdio.h>
int main(void) { puts("C works"); return 0; }
C
  cat >hello.cpp <<'CPP'
#include <iostream>
#include <string>
int main() { std::cout << std::string("C++ works") << std::endl; }
CPP
  cat >tls.c <<'C'
#include <stdio.h>
#include <openssl/ssl.h>
int main(void) {
  SSL_CTX *context = SSL_CTX_new(TLS_method());
  if (!context) return 1;
  SSL_CTX_free(context);
  puts(OpenSSL_version(OPENSSL_VERSION));
  return 0;
}
C
  cc hello.c -o hello-c
  test "$(./hello-c)" = 'C works'
  c++ hello.cpp -o hello-cpp
  test "$(./hello-cpp)" = 'C++ works'
  pkg-config --exists openssl || { echo 'The image is missing libssl-dev' >&2; exit 1; }
  read -ra openssl <<<"$(pkg-config --cflags --libs openssl)"
  cc tls.c -o tls "${openssl[@]}"
  ./tls
)
echo 'C, C++ and OpenSSL programs compiled, linked and ran offline'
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
# The exchange above noted that a command node holds the saved token.
test "$(worker-admin identity)" = 'signin=needed pairing=saved'
# Simulate a fresh tmpfs with a retained home, then a reset. The bearers stay
# in this test process and are never passed to the launcher or printed.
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
async function launch(check) {
  const child = Bun.spawn(["bun", "--no-env-file", data+"/backend/launcher.js", data], {
    stdout:"ignore", stderr:"ignore",
  });
  try {
    const instance = Bun.file(data + "/backend-instance.json");
    for (let i=0; i<120 && !(await instance.exists()) && child.exitCode === null; i++) await Bun.sleep(500);
    if (!(await instance.exists())) throw new Error("Fresh launch failed");
    await check(async value => (await fetch("http://127.0.0.1:38443/__orkestrator/hello",{
      headers:{authorization:"Bearer "+value},redirect:"manual",
    })).status);
  } finally {
    child.kill("SIGTERM");
    await child.exited;
  }
}
const current = async () => (await Bun.file(auth).json()).token;
await launch(async hello => {
  if (await current() !== token || await hello(token) !== 200) throw new Error("Saved token lost");
});
process.stdout.write("Fresh runtime directory on the same home kept the pairing token\n");
await Bun.file(auth).delete();
for (const step of [["worker-admin", "forget"], ["worker-seed"]])
  if (Bun.spawnSync(step, { stdout:"ignore", stderr:"ignore" }).exitCode !== 0) throw new Error("Reset failed");
if (realpathSync(data + "/backend/current") !== release) throw new Error("Reset touched the release");
await launch(async hello => {
  if (await hello(token) !== 401 || await hello(await current()) !== 200) throw new Error("Reset kept the token");
});
process.stdout.write("Reset rejected the previous bearer\n");
BUN
CONTAINER
# The supervisor itself: everything after preflight. Only the parts that need
# a nested engine (preflight, rootlesskit, docker) are replaced by shims; the
# seed, Tailscale daemon and standalone launcher are the shipped ones.
# The host half must also parse in macOS's Bash 3.2. That is why the case patterns
# in this $(...) open with a parenthesis, and why the heredocs piped to docker run
# below belong to the whole { } group, not to the cat in it.
supervisor=$(cat <<'CONTAINER'
umask 077
shims=$(mktemp -d)
printf '#!/bin/sh\nexit 0\n' > "$shims/preflight"
# The engine runs until told to fail, or for half an hour, then exits like a crashed dockerd.
printf '#!/bin/sh\nn=0\nwhile [ ! -e /tmp/stop-engine ] && [ "$n" -lt 9000 ]; do n=$((n+1)); sleep .2; done\nexit 1\n' > "$shims/rootlesskit"
cat > "$shims/docker" <<'SHIM'
#!/bin/bash
case $1 in
  (info) if [[ $* == *CgroupDriver* ]]; then echo systemd; else echo '["name=rootless"]'; fi ;;
  (import) cat > /dev/null; echo import >> /tmp/engine.log ;;
  (run) echo run >> /tmp/engine.log ;;
  (image) echo cleanup >> /tmp/engine.log ;;
  (*) exit 1 ;;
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
}
stop_supervisor() {
  kill -TERM "$supervisor"
  wait "$supervisor"
  test ! -e "$data/backend-instance.json"
}
signed_out() { tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" status --json | jq -e '.BackendState == "NeedsLogin"' >/dev/null; }
CONTAINER
)
# A volume on an older release, which is this one under another version.
older_release=$(cat <<'CONTAINER'
bundled=$(jq -er .version /opt/seed/node_modules/orkestrator/package.json)
root=$HOME/worker/backend
old=$root/releases/0.0.1-alpha
mkdir "$HOME/tmp"
XDG_RUNTIME_DIR=$HOME/tmp worker-seed >/dev/null 2>&1
mv "$root/releases/$bundled" "$old"
grep -rlF --include='*.js' --include=package.json "$bundled" "$old/node_modules/orkestrator" | xargs sed -i "s/${bundled//./\\.}/0.0.1-alpha/g"
ln -sfn "$old" "$root/current"
test "$(worker-admin backend)" = backend=0.0.1-alpha
CONTAINER
)
# Each start is followed by a real bun install, on a fresh home volume and on
# one whose Bun cache belongs to root, as images up to 2.43.5-beta left it.
# --rm also removes the fresh home, which is an anonymous volume.
supervisor_checks() {
{ printf '%s\n' "$supervisor"; cat; } <<'CONTAINER' | docker run --rm --label "orkestrator.agent-session=$session_id" --network none --pull never \
  --mount "type=volume,${2:+src=$2,}dst=/home/bun" -i "$image" bash -seu -s "$1"
kind=$1
tree() { (cd "$1" && find . \( -path ./worker -o -path ./.ork-worker \) -prune -o -printf '%P %l %i %U:%G %m %s %T@\n' | sort | sha256sum); }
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
# A supervised service that dies ends the session and stops the others.
supervise
signed_out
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
signed_out
check_install
test "$(stat -c %i "$HOME/.bun")" = "$created"
echo "bun install wrote to its cache after a start and a restart ($kind home)"
stop_supervisor
if tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" status >/dev/null 2>&1; then exit 1; fi
echo 'A stop request ended the session and every supervised service'
if [[ $kind == fresh ]]; then exit 0; fi
# Every case is a new worker, which says that it has no saved access yet.
seed() { HOME=$1 XDG_RUNTIME_DIR=$(mktemp -d) worker-seed 2>&1 | { grep -v '^No saved ' || :; }; }
# A start interrupted after the rename leaves no cache directory at all.
rm -rf "$HOME/.bun"
seed "$HOME" > /dev/null
check_install
# The other layouts share the release seeded above, so each start is quick.
cd "$HOME/cases"
for case in *; do ln -s "$HOME/worker" "$case/worker"; mkdir -m 700 "$case/.ork-worker"; done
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
# Two containers after each other on one home, as an update leaves them. The
# sign-in is made up and offline: tailscaled loads it but cannot connect.
identity_checks() {
{ printf '%s\n' "$supervisor"; cat; } <<'CONTAINER' | docker run --rm --label "orkestrator.agent-session=$session_id" --network none --pull never \
  --mount "type=volume,src=$1,dst=/home/bun" -i "$image" bash -seu -s "$2"
state=$HOME/.ork-worker
saved=$state/tailscale/tailscaled.state
digest() { sha256sum < "$1"; }
has_login() { tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" status --json | jq -e '.HaveNodeKey and (.BackendState != "NeedsLogin")' >/dev/null; }
private() {
  test "$(stat -c '%U %a' "$state" "$state/tailscale" | sort -u)" = 'bun 700'
  test -z "$(find "$state" -type f ! -perm 600)$(find "$state" ! -user bun)$(find "$state" -type l)"
}
if [[ $1 == first ]]; then
  supervise
  signed_out
  private
  grep -qx 'No saved Tailscale sign-in. Run ork-worker to sign in.' /tmp/start.out
  grep -qx 'No saved pairing. Run ork-worker to pair.' /tmp/start.out
  stop_supervisor
  bun --no-env-file - <<'BUN'
const { randomBytes, createHash } = require("node:crypto"), { readFileSync, writeFileSync } = require("node:fs");
const state = process.env.HOME + "/.ork-worker/";
const b64 = value => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64");
const key = () => "privkey:" + randomBytes(32).toString("hex");
const user = { ID: 1, LoginName: "smoke@example.invalid", DisplayName: "smoke" };
const profile = { ID: "abcd", Name: user.LoginName, Key: "profile-abcd", UserProfile: user, NodeID: "nSMOKE", LocalUserID: "",
  NetworkProfile: { MagicDNSName: "example.ts.net", DomainName: "example.invalid" }, ControlURL: "https://controlplane.tailscale.com" };
writeFileSync(state + "tailscale/tailscaled.state", JSON.stringify({
  _machinekey: b64(key()), _profiles: b64({ abcd: profile }), "_current-profile": b64("profile-abcd"),
  "profile-abcd": b64({ ControlURL: profile.ControlURL, WantRunning: true, LoggedOut: false, Hostname: "ork-worker", NetfilterMode: 2, Config: {
    PrivateNodeKey: key(), OldPrivateNodeKey: "privkey:" + "0".repeat(64), UserProfile: user, NodeID: "nSMOKE",
    NetworkLockKey: "nlpriv:" + randomBytes(64).toString("hex") } }),
}), { mode: 0o600 });
const { token } = JSON.parse(readFileSync(state + "gateway-auth.json", "utf8"));
writeFileSync(state + "paired", createHash("sha256").update(token).digest("hex") + "\n", { mode: 0o600 });
BUN
  supervise
  has_login
  # A node key that survives is the same device to the tailnet.
  tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" status --json | jq -er .Self.PublicKey > "$HOME/node"
  tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" set --ssh=true
  digest "$state/gateway-auth.json" > "$HOME/token"
  stop_supervisor
  exit 0
fi
# A new container on the same home. The real daemon has rewritten the state
# file since, and it must still read as a usable sign-in.
supervise
grep -qx signin=login "$XDG_RUNTIME_DIR/identity"
has_login
test "$(tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" status --json | jq -er .Self.PublicKey)" = "$(cat "$HOME/node")"
test "$(tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" debug prefs | jq '.RunSSH')" = true
test "$(digest "$state/gateway-auth.json")" = "$(cat "$HOME/token")"
test "$(digest "$XDG_RUNTIME_DIR/gateway-auth.json")" = "$(cat "$HOME/token")"
test "$(worker-admin identity)" = 'signin=offline pairing=saved'
private
if grep -q 'Run ork-worker to' /tmp/start.out; then exit 1; fi
# No secret reaches the container log.
if grep -qE 'orkworker_|privkey|nlpriv' /tmp/start.out; then exit 1; fi
stop_supervisor
echo 'A new container kept the Tailscale device, SSH choice and pairing token, all private'
same_device() {
  has_login
  test "$(tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" status --json | jq -er .Self.PublicKey)" = "$(cat "$HOME/node")"
  if grep -q 'could not be used' /tmp/start.out; then exit 1; fi
}
# A choice made while the worker is stopped holds from the daemon's start.
for enabled in false true false; do
  worker-admin ssh "$enabled"
  supervise
  same_device
  test "$(tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" debug prefs | jq '.RunSSH')" = "$enabled"
  stop_supervisor
done
private
echo 'An SSH choice for a stopped worker was in force when Tailscale started'
# Trouble on the host is no reason to drop a sign-in: status commands that
# fail for 15 seconds, or a daemon that dies once.
cat > "$shims/tailscale" <<'SHIM'
#!/bin/bash
if [[ -e /tmp/slow-until && $(date +%s) -lt $(cat /tmp/slow-until) ]]; then exit 1; fi
exec /usr/local/bin/tailscale "$@"
SHIM
cat > "$shims/tailscaled" <<'SHIM'
#!/bin/bash
if [[ -e /tmp/die-once ]]; then rm /tmp/die-once; exit 1; fi
if [[ -e /tmp/refuse && -s $HOME/.ork-worker/tailscale/tailscaled.state ]]; then exit 1; fi
exec /usr/local/bin/tailscaled "$@"
SHIM
chmod 755 "$shims"/tailscale*
echo $(($(date +%s) + 15)) > /tmp/slow-until
supervise
same_device
stop_supervisor
touch /tmp/die-once
supervise
test ! -e /tmp/die-once
same_device
stop_supervisor
echo 'A slow or once failing Tailscale kept its saved sign-in'
cp "$saved" "$HOME/good"
damaged() {
  cp "$HOME/good" "$saved"
  chmod 600 "$saved"
  eval "$1"
  supervise
  signed_out
  grep -qx 'The saved Tailscale sign-in could not be used. Run ork-worker to sign in again.' /tmp/start.out
  test "$(worker-admin identity)" = 'signin=needed pairing=saved'
  private
  stop_supervisor
}
damaged 'echo garbage > "$saved"'
damaged 'chmod 644 "$saved"'
damaged 'mv "$saved" "$HOME/moved"; ln -s "$HOME/moved" "$saved"'
touch /tmp/refuse
damaged :
rm /tmp/refuse
echo 'Damaged, exposed, linked or refused Tailscale state was discarded and the worker still started'
echo '{"token":"orkworker_short"}' > "$state/gateway-auth.json"
supervise
grep -qx 'The saved pairing token could not be used. Run ork-worker to pair again.' /tmp/start.out
test "$(digest "$state/gateway-auth.json")" != "$(cat "$HOME/token")"
test "$(worker-admin identity)" = 'signin=needed pairing=needed'
echo 'A damaged pairing token was replaced and the worker still started'
stop_supervisor
CONTAINER
}
# The backend half of a full update, with real releases and the real launcher.
update_checks() {
{ printf '%s\n' "$supervisor" "$older_release"; cat; } <<'CONTAINER' | docker run --rm --label "orkestrator.agent-session=$session_id" --network none --pull never \
  --mount type=volume,dst=/home/bun -i "$image" bash -seu
command=/usr/local/share/ork-worker-command
test "$(sed -n 2p "$command")" = '# Orkestrator portable worker launcher'
test "$(tail -n 1 "$command")" = 'main "$@"'
sh -n "$command"
supervise
worker-admin ready 60 0.0.1-alpha
stop_supervisor
test "$(worker-admin activate one)" = "backend=$bundled"
supervise
worker-admin ready 60 "$bundled"
# The channel, read as ork-worker reads it, live and stopped.
query=$(sed -n "/^channel_query='/,/^'/p" "$command" | sed '1d;$d')
channel() { (cd /opt/seed; bun --no-env-file -e "$query"); }
# The first boot saved the channel of the alpha it ran.
test "$(channel)" = unstable
bun --no-env-file - <<'BUN'
const { token } = await Bun.file(process.env.XDG_RUNTIME_DIR + "/gateway-auth.json").json();
const response = await fetch("http://127.0.0.1:38443/__orkestrator/invoke", { method: "POST",
  headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  body: JSON.stringify({ command: "set_host_update_channel", args: { channel: "stable" } }) });
if (!response.ok) throw new Error("Could not set the channel");
BUN
test "$(channel)" = stable
stop_supervisor
test "$(channel)" = stable
echo 'The bundled release activated over an older one, and the update channel is readable'
test "$(worker-admin restore one)" = backend=0.0.1-alpha
supervise
worker-admin ready 60 0.0.1-alpha
stop_supervisor
# A release that cannot start: the launcher itself goes back, and says so.
worker-admin activate two >/dev/null
echo 'process.exit(1)' > "$root/releases/$bundled/node_modules/orkestrator/dist/main.js"
rm -rf -- "$XDG_RUNTIME_DIR"
rm -f /tmp/engine.log
start > /tmp/start.out 2>&1 &
supervisor=$!
for attempt in {1..50}; do if [[ -f $XDG_RUNTIME_DIR/gateway-auth.json ]]; then break; fi; sleep .2; done
if worker-admin ready 60 "$bundled"; then exit 1; fi
stop_supervisor
test "$(worker-admin restore two)" = backend=0.0.1-alpha
supervise
worker-admin ready 60 0.0.1-alpha
stop_supervisor
echo 'A release that does not start was reported, and the previous one restored'
# The damaged copy is still on the volume. A retry takes the image's again.
test "$(worker-admin activate three)" = "backend=$bundled"
supervise
worker-admin ready 60 "$bundled"
stop_supervisor
echo 'A retry replaced the damaged copy of the same release'
CONTAINER
}
# A step killed while it holds the activation lock, then the next ones in new
# containers. The lock names its holder's PID, and those containers may or may
# not have a process with that PID. Where none has it, the ordinary lock code
# reclaims the lock, and a broken recovery would pass. So the lock is made to
# name PID 1, which every container has: only the recovery can clear it.
# The step stops itself the moment it holds the lock, however fast the host
# is: taking the lock is one synchronous call, and everything after it returns
# to the event loop, where this preload looks first. It gives up after ten
# minutes without the lock, or with it, should this script be killed meanwhile.
lock_checks() {
  local step=(docker run --label "orkestrator.agent-session=$session_id" --network none --pull never
    --mount "type=volume,src=$1,dst=/home/bun") killed started held=no
  local freeze='const { existsSync } = require("node:fs");
    const lock = process.env.HOME + "/worker/backend/.activation-lock";
    const limit = 600_000, giveUpAt = performance.now() + limit;
    const look = () => {
      if (performance.now() >= giveUpAt) process.exit(1);
      if (!existsSync(lock)) return void setImmediate(look);
      console.log("The step holds the lock");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, limit);
      process.exit(1);
    };
    look();'
  "${step[@]}" --rm -i "$image" bash -seu <<<"$older_release"
  # exec keeps the PID that the step has without this preload.
  # shellcheck disable=SC2016
  killed=$("${step[@]}" -d --env BUN_OPTIONS=--preload=/tmp/freeze.js "$image" \
    bash -c 'printf %s "$1" > /tmp/freeze.js; exec worker-admin activate one' freeze "$freeze")
  for _ in {1..300}; do
    if docker logs "$killed" 2>&1 | grep -qx 'The step holds the lock'; then held=yes; break; fi
    sleep .2
  done
  if [[ $held == no ]]; then docker logs "$killed" >&2; fi
  docker kill "$killed" >/dev/null || :
  docker rm -f "$killed" >/dev/null
  [[ $held == yes ]] || { echo 'The step never held the lock'; return 1; }
  "${step[@]}" --rm "$image" find /home/bun/worker/backend/.activation-lock -mindepth 1 | grep -q . ||
    { echo 'The step was not killed inside the lock'; return 1; }
  # The entry's format is OWNER in packages/protocol/src/node/process-owner-lock.ts.
  # shellcheck disable=SC2016
  "${step[@]}" --rm "$image" bash -euc 'cd "$HOME/worker/backend/.activation-lock"
    owner=$(ls -A)
    [[ $owner =~ ^[0-9]+-([0-9a-f-]{36})$ && -d $owner ]]
    held="1-${BASH_REMATCH[1]}"
    mv -T -- "$owner" "$held"
    [[ $(ls -A) == "$held" ]]' ||
    { echo 'The owner entry of the killed step'"'"'s lock could not be made to name PID 1'; return 1; }
  started=$SECONDS
  test "$("${step[@]}" --rm "$image" worker-admin restore one)" = backend=0.0.1-alpha
  test "$("${step[@]}" --rm "$image" worker-admin activate two)" = \
    "backend=$("${step[@]}" --rm "$image" jq -er .version /opt/seed/node_modules/orkestrator/package.json)"
  test "$("${step[@]}" --rm "$image" worker-admin restore two)" = backend=0.0.1-alpha
  echo "Recovery took over the lock of a killed step in $((SECONDS - started)) s"
}
# Nothing to restore on a volume that no worker has booted on.
empty_checks() {
  docker run --rm --label "orkestrator.agent-session=$session_id" --network none --pull never \
    --mount type=volume,dst=/home/bun "$image" worker-admin restore one
  echo 'A restore on an empty volume succeeded'
}
# Claude runs commands in bubblewrap, and in it a helper that creates one more
# user namespace. Its proxy comes in through socat. bubblewrap needs the same
# namespaces and mounts as the private engine, so wherever a worker can run, this
# must work too. The worker's own check decides that, under its own settings.
# Only a refusal by the host may skip this: the worker's check names one, and the
# kernel also refuses plain unshare, which needs none of the worker's programs.
sandbox_checks() {
  local profile=$1 mode result
  local settings=(--device=/dev/net/tun)
  for mode in standard relaxed; do
    if [[ $mode == relaxed ]]; then
      [[ ${ACCEPT_RELAXED:-} == 1 ]] || break
      docker run --rm --label "orkestrator.agent-session=$session_id" --network none --pull never "$image" \
        cat /usr/local/share/worker-seccomp.json > "$profile"
      settings+=(--security-opt "seccomp=$profile" --security-opt systempaths=unconfined)
    fi
    result=0
    docker run --rm --label "orkestrator.agent-session=$session_id" --network none --pull never "${settings[@]}" \
      --mount type=volume,dst=/home/bun -i "$image" bash -seu <<'CONTAINER' || result=$?
check=$(mktemp)
if ! start --check </dev/null >"$check" 2>&1; then
  cat "$check"
  grep -Eq -e 'Rootless namespaces\. (Namespace creation|Operation) denied\.' \
    -e 'Child container\. Nested /proc mount failed\.' "$check" || exit 4
  if unshare --user --map-root-user --pid --mount --fork --mount-proc true; then exit 4; fi
  exit 3
fi
cat "$check"
work=$(mktemp -d)
sandbox=(bwrap --new-session --die-with-parent --unshare-user --unshare-pid --unshare-net
  --ro-bind / / --bind "$work" "$work" --dev /dev --proc /proc --)
"${sandbox[@]}" sh -c 'echo inside > "$1/written"; ! touch "$HOME/escaped" 2>/dev/null' sh "$work"
test "$(cat "$work/written")" = inside
test ! -e "$HOME/escaped"
"${sandbox[@]}" unshare --user --map-root-user --pid --mount --fork --mount-proc true
socat "UNIX-LISTEN:$work/proxy" EXEC:'echo through' &
for attempt in {1..50}; do if [[ -S $work/proxy ]]; then break; fi; sleep .1; done
test "$("${sandbox[@]}" socat -u "UNIX-CONNECT:$work/proxy" -)" = through
CONTAINER
    case $result in
      0) echo "A command sandbox started where a worker can run ($mode mode)"; return 0 ;;
      3) echo "This host refuses a worker in $mode mode" ;;
      4) echo "The worker's own check failed in $mode mode, and not because this host refuses it"; return 1 ;;
      125) echo "Docker could not start the container for the $mode mode"; return 1 ;;
      *) echo "A worker can run here in $mode mode, but a command sandbox cannot"; return 1 ;;
    esac
  done
  echo 'NOT CHECKED: whether a command sandbox starts. This needs a host that can run a worker.'
  # GitHub shows this on the run's page, where a passing job's log goes unread.
  if [[ ${GITHUB_ACTIONS:-} == true ]]; then
    echo "::warning title=Command sandbox not checked::This runner refuses a worker, so nothing shows that a command sandbox starts in $image."
  fi
  [[ ${SANDBOX_OPTIONAL:-} == 1 ]] ||
    { echo 'Set ACCEPT_RELAXED=1 to consent to relaxed mode, or SANDBOX_OPTIONAL=1 to go on without it.'; return 1; }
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
kept=$(docker volume create --label "orkestrator.agent-session=$session_id")
# These checks are independent, so run them side by side.
logs=$(mktemp -d)
locked=$(docker volume create --label "orkestrator.agent-session=$session_id")
trap 'rm -rf -- "$logs"; docker volume rm "$affected" "$kept" "$locked" >/dev/null' EXIT
supervisor_checks fresh > "$logs/fresh" 2>&1 &
fresh=$!
supervisor_checks affected "$affected" > "$logs/affected" 2>&1 &
other=$!
{ identity_checks "$kept" first && identity_checks "$kept" second; } > "$logs/identity" 2>&1 &
identity=$!
update_checks > "$logs/update" 2>&1 &
update=$!
(set -e; lock_checks "$locked"; empty_checks) > "$logs/lock" 2>&1 &
lock=$!
status=0
wait "$fresh" || { status=1; echo 'FAILED on a fresh home volume'; }
wait "$other" || { status=1; echo 'FAILED on an affected home volume'; }
wait "$identity" || { status=1; echo 'FAILED on saved access'; }
wait "$update" || { status=1; echo 'FAILED on activating a release'; }
wait "$lock" || { status=1; echo 'FAILED on recovering from a killed step'; }
# The worker's own check has time limits, and exceeding one fails the test. So
# it runs once the others no longer use the machine.
(set -e; sandbox_checks "$logs/seccomp.json") > "$logs/sandbox" 2>&1 &
wait "$!" || { status=1; echo 'FAILED on the command sandbox'; }
cat "$logs/fresh" "$logs/affected" "$logs/identity" "$logs/update" "$logs/lock" "$logs/sandbox"
exit "$status"
