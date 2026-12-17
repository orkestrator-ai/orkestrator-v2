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
test -w "$HOME"
mountpoint -q "$HOME"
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
if (Bun.spawnSync(["worker-seed"], { stdout:"ignore", stderr:"ignore" }).exitCode !== 0)
  throw new Error("Fresh seed failed");
const data = process.env.HOME + "/worker";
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
