#!/bin/bash
# Final-image smoke test: run the built image and prove what its manifest
# claims, on whatever architecture this host is.
#
#   bash docker/tests/final-image-smoke.sh <image>
#
# - the real entrypoint reaches ready for this boot as the node user;
# - `python3` and its standard library work for the node user, declaring it in
#   `aptPackages` changes nothing, and a project's own mise Python comes first;
# - the manifest exists and every agent/runtime version it names is the one
#   the installed CLI reports;
# - every bridge the manifest lists starts from its built entry point and
#   answers /global/health;
# - Codex's code-mode host is installed beside it;
# - every login shell of node keeps each folder of the image's PATH, and root's
#   login shells get none of them (login-shell-path-test.sh);
# - each bridge directory holds only `dist`;
# - the firewall's batched `ipset restore` builds the sets per-entry adds did;
# - Chromium launches for the `node` user;
# - root runs nothing the node user plants (root-boundary-smoke.sh).
#
# The container has no network, no host mounts or credentials, and uses full
# network policy to avoid DNS/firewall prerequisites. It is labelled for this
# run and removed on exit. Nothing else is touched.
set -euo pipefail

IMAGE="${1:?usage: final-image-smoke.sh <image>}"
RUN="ork-image-smoke-$$-${RANDOM}"
TOKEN="smoke-${RANDOM}${RANDOM}${RANDOM}"
MANIFEST=/usr/local/share/orkestrator/image-manifest.json
# CONTAINER_ROOT_PATH in apps/backend/src/core/containers/scripts.ts.
ROOT_PATH=/usr/sbin:/usr/bin:/sbin:/bin

cleanup() { docker rm -f "$RUN" >/dev/null 2>&1 || true; }
trap cleanup EXIT

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

docker run -d --name "$RUN" --label "orkestrator-image-smoke=$RUN" --network none \
    --shm-size=1g -e NETWORK_MODE=full "$IMAGE" >/dev/null

# Do not accept stale markers: readiness must name PID 1 from this boot.
ready=0
for _ in $(seq 1 120); do
    if docker exec -i "$RUN" bash 2>/dev/null <<'READY'
start=$(awk '{print $22}' /proc/1/stat)
jq -e --arg start "$start" '
    .version == 1 and .phase == "ready" and .pid1Start == $start
' /run/orkestrator/boot-status.json >/dev/null 2>&1
READY
    then
        ready=1
        break
    fi
    [ "$(docker inspect -f '{{.State.Running}}' "$RUN")" = true ] || break
    sleep 1
done
[ "$ready" = 1 ] || fail "entrypoint did not reach ready for the current boot"
docker exec "$RUN" bash -c '
    test "$(stat -c %U "/proc/$(cat /run/orkestrator/keepalive.pid)")" = node &&
    test "$(cat /etc/orkestrator/network-mode)" = full &&
    test ! -e /tmp/.environment-ready && test ! -e /tmp/.entrypoint-complete
' || fail "entrypoint did not drop privileges, or wrote a retired readiness marker"
echo "ok   entrypoint ready (node)"

in_container() {
    docker exec -u node "$RUN" bash -c "$1"
}

# Debian's python3, standard library only. Checked by name first, so an image
# built without it says which tool is missing.
in_container 'command -v python3 >/dev/null' || fail "the image is missing python3"
python_version="$(in_container 'python3 --version')" || fail "python3 is not runnable"
docker exec -i -u node "$RUN" python3 -I - <<'PYTHON' || fail "python3's standard library does not work for node"
import io, json, sqlite3, ssl, subprocess, sys, zipfile

assert json.loads(json.dumps({"a": [1]})) == {"a": [1]}
assert sqlite3.connect(":memory:").execute("select 1 + 1").fetchone() == (2,)
assert ssl.create_default_context().get_ca_certs(), "no CA certificates loaded"
archive = io.BytesIO()
with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as target:
    target.writestr("a.txt", "zipped")
with zipfile.ZipFile(archive) as source:
    assert source.read("a.txt") == b"zipped"
child = subprocess.run([sys.executable, "-c", "print('child')"], capture_output=True, text=True, check=True)
assert child.stdout == "child\n"
PYTHON
# A project that already lists python3 in aptPackages: setup calls this
# installer, which has nothing to do and needs no network.
in_container 'sudo -n /usr/local/bin/orkestrator-apt-install python3' >/dev/null \
    || fail "the aptPackages installer refused the installed python3"
# A project's own mise Python (a stand-in, since there is no network) wins over
# the image's, through the PATH every backend-launched process gets.
docker run --rm -i --network none --user node --label "orkestrator-image-smoke=$RUN" \
    --entrypoint bash "$IMAGE" -s <<'MISE_PYTHON' >/dev/null || fail "a project's mise Python does not come before the image's python3"
set -euo pipefail
install=$(mktemp -d)
mkdir "$install/bin"
printf '#!/bin/sh\necho "Python 3.0.0-project"\n' >"$install/bin/python3"
chmod +x "$install/bin/python3"
mise link python@3.0.0 "$install"
cd "$(mktemp -d)"
printf '[tools]\npython = "3.0.0"\n' >mise.toml
mise trust
mise reshim
. /usr/local/bin/orkestrator-runtime-env.sh
orkestrator_source_runtime_env
test "$(python3 --version)" = "Python 3.0.0-project"
MISE_PYTHON
echo "ok   python3 (${python_version#Python }, standard library, node)"

manifest="$(docker exec "$RUN" cat "$MANIFEST")" || fail "no image manifest at $MANIFEST"
field() {
    printf '%s' "$manifest" | docker exec -i "$RUN" jq -r "$1"
}

# Run the same regression checks against the installed final-image artifact.
docker exec -i -u node "$RUN" bash -s -- /usr/local/bin/orkestrator-log-writer \
    <"$(dirname "$0")/log-writer-test.sh" || fail "log writer runtime checks failed"
# Close a real docker exec launch session while its detached producer keeps
# writing. The later exec must see output emitted after the launcher exited.
docker exec -i -u node "$RUN" bash -s <<'LAUNCH' || fail "log writer launch session failed"
    mkfifo /tmp/exec-session-start
    setsid bash -c '
        read -r _ </tmp/exec-session-start
        for ((i = 0; i < 30; i++)); do
            printf "session line %s\n" "$i"
            sleep 0.1
        done | /usr/local/bin/orkestrator-log-writer /tmp/exec-session.log 100 2
    ' </dev/null >/dev/null 2>&1 &
LAUNCH
# Release the producer only after the launch exec has returned.
in_container 'printf "start\n" >/tmp/exec-session-start' || fail "producer gate failed"
session_drained=0
for _ in $(seq 1 50); do
    if in_container 'grep -q "session line 29" /tmp/exec-session.log 2>/dev/null'; then
        session_drained=1
        break
    fi
    sleep 0.1
done
[ "$session_drained" = 1 ] || fail "log writer stopped after exec session closed"
echo "ok   bounded log writer (node, detached exec session)"

# Exercise the system-linked runtime offline, both with the image home and
# with an empty home mount (the layout used by persisted provider homes).
# Leave MISE_DATA_DIR unset so this tests mise's default system discovery.
for home_mode in image mounted; do
    run_args=(run --rm -i --network none --user node)
    if [ "$home_mode" = mounted ]; then
        run_args+=(--tmpfs /home/node:uid=1000,gid=1000,mode=700)
    fi
    docker "${run_args[@]}" \
        --entrypoint bash "$IMAGE" -s -- "$(field '.runtimes.bun')" <<'BUN_CHECK' \
        || fail "offline linked Bun checks failed ($home_mode home)"
set -euo pipefail
unset MISE_DATA_DIR
expected="$1"
project=$(mktemp -d)
trap 'rm -rf "$project"' EXIT
cd "$project"
printf '[tools]\nbun = "%s"\n' "$expected" >mise.toml
mise trust
mise install
runtime=$(mise where bun)
test "$(readlink -f "$runtime/bin/bun")" = /usr/local/bin/bun
test "$(readlink -f "$runtime/bin/bunx")" = /usr/local/bin/bun
test "$(mise exec -- bun --version)" = "$expected"
test "$(mise exec -- bunx --version)" = "$expected"
test "$(/opt/bun/bin/bunx --version)" = "$expected"
# A local executable proves bunx dispatch, not just Bun's version flag.
mkdir -p node_modules/.bin
printf '#!/bin/sh\nprintf linked-bunx-ok\n' >node_modules/.bin/linked-bunx-probe
chmod +x node_modules/.bin/linked-bunx-probe
test "$(/opt/bun/bin/bunx --no-install linked-bunx-probe)" = linked-bunx-ok
test "$(mise exec -- bunx --no-install linked-bunx-probe)" = linked-bunx-ok
BUN_CHECK
    echo "ok   offline linked bun/bunx (node, $home_mode home)"
done

# Login shells: Debian's /etc/profile replaces PATH. The check names the shell and
# the folder it lost. Root's run gets the PATH the backend gives root and a shell
# by absolute path: the image's PATH starts with folders node can write, and a
# `bash` or `sed` left there would run as root in place of the check.
docker exec -i -u node "$RUN" bash -s -- node \
    <"$(dirname "$0")/login-shell-path-test.sh" || fail "login shell PATH checks failed (node)"
docker exec -i --env PATH="$ROOT_PATH" -u root "$RUN" /bin/bash -s -- root \
    <"$(dirname "$0")/login-shell-path-test.sh" || fail "login shell PATH checks failed (root)"

# Versions: the manifest must name what is installed.
for entry in claude codex opencode2 grok pi playwright; do
    expected="$(field ".agents.\"$entry\"")"
    # Startup warnings belong on stderr; retain the CLI status and compare its
    # version output rather than the first line of a merged diagnostic stream.
    reported="$(in_container "$entry --version")" || fail "$entry is not runnable"
    case "$reported" in
        *"$expected"*) echo "ok   $entry $expected" ;;
        *) fail "$entry reports '$reported', the manifest says $expected" ;;
    esac
done
# OpenCode 2.x is the only OpenCode: a terminal's `opencode` is the image's
# wrapper around it, defaulting to the 2.x server's own database, never 1.x's
# `opencode.db`; no 1.x binary or launcher root is left.
expected="$(field '.agents."opencode2"')"
[ "$(field '.agents."opencode"')" = null ] || fail "the manifest still names an OpenCode 1.x"
reported="$(in_container 'opencode --version')" || fail "opencode is not runnable"
case "$reported" in
    *"$expected"*) echo "ok   opencode runs OpenCode $expected" ;;
    *) fail "opencode reports '$reported', not OpenCode $expected" ;;
esac
in_container 'test "$(readlink -f "$(command -v opencode)")" = /opt/opencode/bin/opencode &&
    test "$(stat -c %u /opt/opencode/bin/opencode)" = 0 &&
    grep -q "^exec /opt/opencode/bin/opencode2 " /opt/opencode/bin/opencode &&
    test ! -e /run/orkestrator-opencode &&
    ! grep -q "ORKESTRATOR_CAPABILITY opencode-launch=" /usr/local/bin/orkestrator-bridge-launch' \
    || fail "opencode is not the root-owned 2.x wrapper, or OpenCode 1.x's launch is still installed"
echo "ok   opencode is the 2.x wrapper; no 1.x launch"
for entry in bun node; do
    expected="$(field ".runtimes.\"$entry\"")"
    reported="$(in_container "$entry --version")"
    case "$reported" in
        *"$expected"*) echo "ok   $entry $expected" ;;
        *) fail "$entry reports '$reported', the manifest says $expected" ;;
    esac
done
in_container 'test -x "$(dirname "$(readlink -f "$(command -v codex)")")/codex-code-mode-host" || find /usr/local/share/npm-global -name codex-code-mode-host -type f | grep -q .' \
    || fail "codex-code-mode-host is missing"
echo "ok   codex code-mode host"

# Bridges: each listed bridge starts from its built entry point and is healthy.
bridge_environment() {
    case "$1" in
        claude-bridge) echo "CLAUDE_BRIDGE_TOKEN=$TOKEN" ;;
        codex-bridge) echo "CODEX_BRIDGE_TOKEN=$TOKEN CODEX_PATH=\$(command -v codex)" ;;
        cursor-bridge) echo "CURSOR_BRIDGE_TOKEN=$TOKEN CURSOR_BRIDGE_STATE_DIR=/tmp/cursor-state" ;;
        pi-bridge) echo "PI_BRIDGE_TOKEN=$TOKEN PI_AGENT_DIR=/tmp/pi-agent PI_SESSION_DIR=/tmp/pi-agent/sessions PI_BRIDGE_STATE_DIR=/tmp/pi-state" ;;
        acp-bridge) echo "ACP_BRIDGE_TOKEN=$TOKEN ACP_PROVIDER=grok ACP_STATE_DIR=/tmp/acp-state ACP_AGENT_PATH=\$(command -v grok)" ;;
    esac
}
bridge_port() {
    case "$1" in
        claude-bridge) echo 4097 ;;
        codex-bridge) echo 4098 ;;
        cursor-bridge) echo 4099 ;;
        acp-bridge) echo 4100 ;;
        pi-bridge) echo 4101 ;;
    esac
}
bridges="$(field '.bridges[]')"
[ -n "$bridges" ] || fail "the manifest lists no bridges"
for bridge in $bridges; do
    port="$(bridge_port "$bridge")"
    [ -n "$port" ] || fail "unknown bridge $bridge"
    in_container "test -f /opt/$bridge/dist/index.js" || fail "$bridge has no built entry point"
    arguments=""
    [ "$bridge" = acp-bridge ] && arguments="--provider=grok"
    docker exec -d -u node "$RUN" bash -c "cd /workspace; export PORT=$port HOSTNAME=127.0.0.1 CWD=/workspace $(bridge_environment "$bridge"); exec bun /opt/$bridge/dist/index.js $arguments > /tmp/$bridge.log 2>&1"
done
for bridge in $bridges; do
    port="$(bridge_port "$bridge")"
    healthy=0
    for _ in $(seq 1 60); do
        if in_container "curl -fsS -m 2 -H 'Authorization: Bearer $TOKEN' http://127.0.0.1:$port/global/health >/dev/null 2>&1"; then
            healthy=1
            break
        fi
        sleep 1
    done
    if [ "$healthy" != 1 ]; then
        in_container "tail -n 30 /tmp/$bridge.log" >&2 || true
        fail "$bridge did not answer /global/health on $port"
    fi
    echo "ok   $bridge /global/health"
done

# Only each bridge's runtime output ships, never its sources or tests (D-11).
for bridge in $bridges; do
    [ "$(in_container "ls -A /opt/$bridge")" = dist ] \
        || fail "/opt/$bridge holds more than its dist directory"
done
echo "ok   bridges ship only dist"

# The firewall's batched `ipset restore` builds the same sets as per-entry
# adds. Its own throwaway namespace (--network none) with NET_ADMIN, as root.
docker run --rm -i --network none --cap-add NET_ADMIN --user root \
    --label "orkestrator-image-smoke=$RUN" --entrypoint bash "$IMAGE" -s \
    <"$(dirname "$0")/firewall-restore-test.sh" || fail "ipset restore checks failed"

# The GitHub credential helper answers from the token file, for github.com only.
in_container 'f="$(mktemp)"; printf smoke-token > "$f"; export ORKESTRATOR_GITHUB_CREDENTIAL_FILE="$f"
    allowed="$(printf "protocol=https\nhost=github.com\n\n" | orkestrator-git-credential get)"
    refused="$(printf "protocol=https\nhost=example.com\n\n" | orkestrator-git-credential get)"
    rm -f "$f"
    [ "$allowed" = "$(printf "username=x-access-token\npassword=smoke-token")" ] && [ -z "$refused" ]' \
    || fail "orkestrator-git-credential did not answer from the token file"
echo "ok   github credential helper"

# Chromium, as the image's own verifier runs it.
in_container 'NODE_PATH=/usr/local/share/npm-global/lib/node_modules node /usr/local/share/verify-playwright.cjs' >/dev/null \
    || fail "Chromium did not launch for node"
echo "ok   chromium (node)"

# Root boundary (security H2): its own container, since it drains everything.
bash "$(dirname "$0")/root-boundary-smoke.sh" "$IMAGE" || fail "root ran code the node user planted"
echo "ok   root boundary"

echo "final image smoke: passed"
