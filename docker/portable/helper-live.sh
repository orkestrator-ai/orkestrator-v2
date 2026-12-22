#!/usr/bin/env bash
# Live check of the optional update helper, against a disposable worker on this
# Docker engine. Not part of any suite: it pushes three made-up releases of
# IMAGE to a registry on loopback, needs a host that can run a worker, and
# takes several minutes. It signs in to nothing and touches no real worker:
# every name in the ork-worker command is replaced by one of this run, and
# everything it creates is removed at the end. ACCEPT_RELAXED=1 consents to
# relaxed mode for that worker on a host whose standard sandbox check fails.
set -euo pipefail
image=${1:?usage: bash docker/portable/helper-live.sh IMAGE}
session_id=${SESSION_ID:-$(openssl rand -hex 16)}
run=orklive-$(openssl rand -hex 5)
home=$(mktemp -d)
session="orkestrator.agent-session=$session_id"
say() { printf '%s %s\n' "$(date +%T)" "$*"; }
cleanup() {
  status=$?
  if [[ $status != 0 ]]; then
    say "FAILED ($status)"
    docker logs --tail 60 "$run-helper" 2>&1 | grep -v orkworker_ || :
    cat "$home/output" 2>/dev/null || :
  fi
  docker rm -f -v "$run-helper" "$run-helper-next" "$run" "$run-previous" "$run-task" "$run-registry" >/dev/null 2>&1 || :
  docker volume rm "$run-home" >/dev/null 2>&1 || :
  docker images --format '{{.Repository}}:{{.Tag}}' | grep -F "/$run:" | xargs -r docker rmi >/dev/null 2>&1 || :
  docker images -q --filter "label=orkestrator.live-run=$run" | sort -u | xargs -r docker rmi -f >/dev/null 2>&1 || :
  rm -rf -- "$home"
}
trap cleanup EXIT
docker run -d --name "$run-registry" --label "$session" -p 127.0.0.1::5000 registry:3 >/dev/null
port=$(docker port "$run-registry" 5000/tcp | head -n 1)
repo=127.0.0.1:${port##*:}/$run

# The shipping command under this run's names, with this run's label.
docker run --rm --label "$session" --network none "$image" cat /usr/local/share/ork-worker-command |
  sed -e "s|^repo=.*|repo=$repo|" -e "s|^name=.*|name=$run|" -e "s|^previous=.*|previous=$run-previous|" \
    -e "s|^task=.*|task=$run-task|" -e "s|^volume=.*|volume=$run-home|" \
    -e "s|^helper=.*|helper=$run-helper|" -e "s|^helper_next=.*|helper_next=$run-helper-next|" \
    -e "s|^label=.*|label=dev.orkestrator.live-$run|" -e "s|scratch=ork-worker-probe-|scratch=$run-probe-|" \
    -e "s|docker run |docker run --label $session |" -e "s|quiet run |quiet run --label $session |" \
    -e "s|volume create |volume create --label $session |" > "$home/command"
if grep -n 'ghcr.io\|=ork-worker' "$home/command"; then echo 'A shipping name is left'; exit 1; fi

# release NUMBER [RUN]: a whole release 0.0.NUMBER-beta, command included.
bundled=$(docker run --rm --label "$session" --network none "$image" jq -er .version /opt/seed/node_modules/orkestrator/package.json)
release() {
  local context=$home/context-$1
  mkdir "$context"
  sed "2a\\
# live release $1" "$home/command" > "$context/ork-worker"
  cat > "$context/Dockerfile" <<DOCKERFILE
FROM $image
LABEL orkestrator.live-run=$run
USER root
COPY --chmod=644 ork-worker /usr/local/share/ork-worker-command
RUN cd /opt/seed/node_modules/orkestrator && grep -rlF --include='*.js' --include=package.json '$bundled' . | xargs sed -i 's/${bundled//./\\.}/0.0.$1-beta/g'${2:+ && $2}
USER bun
DOCKERFILE
  docker build -q -t "$repo:v$1" "$context" >/dev/null
  docker push -q "$repo:v$1" >/dev/null
}
publish() {
  for tag in release beta latest; do
    docker tag "$repo:v$1" "$repo:$tag"
    docker push -q "$repo:$tag" >/dev/null
  done
}
worker() { HOME=$home "$home/.local/bin/ork-worker" "$@" > "$home/output" 2>&1; }
# One backend command, with the token read and used inside the worker only.
invoke() {
  docker exec -i -e BODY="$1" "$run" bun --no-env-file - <<'BUN'
const { token } = await Bun.file(process.env.XDG_RUNTIME_DIR + "/gateway-auth.json").json();
const response = await fetch("http://127.0.0.1:38443/__orkestrator/invoke", { method: "POST",
  headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: process.env.BODY });
console.log(await response.text());
BUN
}
snapshot() { invoke '{"command":"get_host_maintenance","args":{}}' 2>/dev/null | jq -c "$1" 2>/dev/null || echo unreachable; }
job() { snapshot '.. | objects | select(has("fromVersion")) | [.state, .targetVersion, .error, .note]' | head -n 1; }
request() { invoke '{"command":"request_host_update","args":{}}' >/dev/null; }
# Wait for a job state, and print each state on the way.
settle() {
  local wanted=$1 last='' now
  for _ in {1..300}; do
    now=$(job)
    if [[ $now != "$last" ]]; then say "  job $now"; last=$now; fi
    if [[ $now == "[\"$wanted\""* ]]; then return 0; fi
    case $now in '["succeeded"'*|'["failed"'*) return 1 ;; esac
    sleep 2
  done
  return 1
}
digest() { docker inspect --format '{{.Config.Image}}' "$1"; }
token() { docker exec "$run" sh -c 'sha256sum < "$XDG_RUNTIME_DIR/gateway-auth.json"'; }
# Container, backend, command and helper on one release.
on() {
  local wanted
  wanted=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$repo:v$1" | grep -F "$repo@" | head -n 1)
  test "$(digest "$run")" = "$wanted"
  test "$(docker exec "$run" worker-admin backend)" = "backend=0.0.$1-beta"
  grep -qx "# live release $1" "$home/.local/bin/ork-worker"
  for _ in {1..60}; do if [[ $(digest "$run-helper" 2>/dev/null) == "$wanted" ]]; then break; fi; sleep 1; done
  test "$(digest "$run-helper")" = "$wanted"
  test -z "$(docker ps -aq --filter "name=^/$run-(helper-next|previous|task)$")"
}
ready() { docker exec "$run" worker-admin ready 900 >/dev/null; }

say 'Preparing three releases'
release 1 & release 2 & release 3 "echo 'process.exit(1)' > dist/main.js" & wait
publish 1
mkdir -p "$home/.local/bin"
install -m 700 "$home/context-1/ork-worker" "$home/.local/bin/ork-worker"
say 'Setting up the worker'
worker ${ACCEPT_RELAXED:+--accept-relaxed}
ready
if docker inspect "$run-helper" >/dev/null 2>&1; then echo 'A helper runs by default'; exit 1; fi
snapshot '.. | objects | select(has("containerOutdated"))'

say 'Turning the helper on'
worker helper on
for _ in {1..30}; do if snapshot . | grep -q '"helper":true'; then break; fi; sleep 1; done
snapshot . | grep -q '"helper":true'
on 1
docker inspect --format 'helper: network={{.HostConfig.NetworkMode}} ports={{json .NetworkSettings.Ports}} user={{.Config.User}} readonly={{.HostConfig.ReadonlyRootfs}} cap-drop={{.HostConfig.CapDrop}} restart={{.HostConfig.RestartPolicy.Name}}
{{range .Mounts}}helper mount: {{.Type}} -> {{.Destination}}
{{end}}' "$run-helper"
test "$(docker inspect --format '{{len .Mounts}} {{.HostConfig.NetworkMode}} {{len .NetworkSettings.Ports}}' "$run-helper")" = '2 none 0'
test "$(docker exec "$run-helper" sh -c 'ls /sys/class/net')" = lo
test "$(docker inspect --format '{{range .Mounts}}{{.Destination}} {{end}}' "$run")" = '/home/bun '
docker exec "$run" sh -c 'test ! -e /run/ork-worker-docker.sock && test ! -S /var/run/docker.sock'
say 'The helper has two mounts, no network and no port. The worker has no host socket'

saved=$(token)
publish 2
say 'Updating to release 2 through the backend'
request
settle succeeded
on 2
test "$(token)" = "$saved"
say 'Container, backend, command and helper are on release 2 with the same gateway token'

# The helper waits between restarts. This run cannot.
rm -f "$home/.config/ork-worker/helper-runs"
publish 3
say 'Updating to release 3, whose backend cannot start'
request
if settle succeeded; then exit 1; fi
job | grep -q 'Restored the previous worker'
ready
on 2
test "$(token)" = "$saved"
say 'The previous worker is back and the job has the reason'

say 'Asking again at once, which must not restart the worker'
started=$(docker inspect --format '{{.State.StartedAt}}' "$run")
sleep 30
request
if settle succeeded; then exit 1; fi
job | grep -q 'Try again in'
test "$(docker inspect --format '{{.State.StartedAt}}' "$run")" = "$started"

rm -f "$home/.config/ork-worker/helper-runs"
release 4
publish 4
say 'Canceling during the countdown'
sleep 30
request
settle awaiting-restart
invoke '{"command":"cancel_host_update","args":{}}' >/dev/null
sleep 5
test "$(docker inspect --format '{{.State.StartedAt}}' "$run")" = "$started"
say 'Nothing was replaced'

say 'Updating to release 4, with the helper killed while the old worker is set aside'
sleep 30
request
settle awaiting-restart
for _ in {1..1200}; do if docker inspect "$run-previous" >/dev/null 2>&1; then break; fi; sleep .1; done
docker restart -t 0 "$run-helper" >/dev/null
worker doctor || :
for _ in {1..300}; do
  now=$(job)
  case $now in '["succeeded"'*|'["failed"'*) break ;; esac
  sleep 2
done
say "  job $now"
[[ $now == '["succeeded"'* || $now == '["failed"'*interrupted* ]]
ready
if [[ $now == '["succeeded"'* ]]; then on 4; else on 2; fi
test "$(token)" = "$saved"
say 'One worker and one helper remain'

say 'Host command and helper at the same time'
rm -f "$home/.config/ork-worker/helper-runs"
sleep 30
request
for _ in {1..200}; do if [[ $(readlink "$home/.config/ork-worker/lock") == helper.* ]]; then break; fi; sleep .1; done
if worker update; then exit 1; fi
grep -q 'The update helper is working on this worker' "$home/output"
invoke '{"command":"cancel_host_update","args":{}}' >/dev/null
for _ in {1..120}; do if [[ ! -L $home/.config/ork-worker/lock ]]; then break; fi; sleep 1; done
worker update
on 4

say 'Stopping the worker, then restarting the helper'
worker stop
docker restart -t 0 "$run-helper" >/dev/null
sleep 8
test "$(docker inspect --format '{{.State.Status}}' "$run")" = exited
worker
ready
started=$(docker inspect --format '{{.State.StartedAt}}' "$run")
worker helper off
if docker inspect "$run-helper" >/dev/null 2>&1; then exit 1; fi
test "$(docker inspect --format '{{.State.StartedAt}}' "$run")" = "$started"
say 'The helper is off and nothing else changed'
