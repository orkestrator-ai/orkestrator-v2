#!/bin/sh
# The entire launcher travels in one download. The final call is deliberately
# outside the function so a truncated curl | sh cannot install half a script.
install_worker() {
  set -eu
  umask 077
  bin=$HOME/.local/bin
  mkdir -p "$bin"
  if [ -e "$bin/ork-worker" ] && ! grep -qxF '# Orkestrator portable worker launcher' "$bin/ork-worker"; then
    echo 'Another command already occupies ~/.local/bin/ork-worker.' >&2
    exit 1
  fi
  temp=$(mktemp "$bin/.ork-worker.XXXXXXXX")
  trap 'rm -f "$temp"' EXIT
  cat >"$temp" <<'WORKER'
#!/bin/sh
# Orkestrator portable worker launcher
set -u
umask 077
export LC_ALL=C
config=$HOME/.config/ork-worker
profile=$config/seccomp.json
repo=ghcr.io/orkestrator-ai/orkestrator-v2-worker
label=dev.orkestrator.portable-worker
name=ork-worker
volume=ork-worker-home
probing=no
standard=skipped
relaxed=skipped
mode="unset"
owner=
id=
state=unknown
interactive=no
if [ -t 1 ] && ( : </dev/tty ) 2>/dev/null; then interactive=yes; fi

say() { printf '%s\n' "$*"; }
quiet() { docker "$@" >/dev/null 2>&1; }

# Classify, never echo, even errors from Docker and lines with familiar prefixes.
classify() {
  case $1 in
    *"Namespace creation denied"*) say namespace-denied ;;
    *"UID/GID mapping failed"*) say uid-mapping-failed ;;
    *"Nested /proc mount failed"*) say proc-mount-failed ;;
    *"Overlay mount failed"*) say overlay-mount-failed ;;
    *"Operation denied"*) say nesting-denied ;;
    *"Probe timed out"*) say timeout ;;
    *"/dev/net/tun"*) say tun-unavailable ;;
    *"active seccomp filter"*) say seccomp-required ;;
    *"Private Docker engine exited"*|*"ready rootless engine"*) say engine-failed ;;
    *"Child container."*) say child-failed ;;
    *"Image import."*) say import-failed ;;
    *"Probe cleanup."*) say cleanup-failed ;;
    *"No inner cgroups."*) say no-inner-cgroups ;;
    *"no space left"*) say disk-full ;;
    *"permission denied"*) say access-denied ;;
    *"denied"*|*"unauthorized"*) say registry-access-denied ;;
    *"manifest unknown"*|*"not found"*) say not-found ;;
    *"timeout"*|*"timed out"*) say timeout ;;
    *) say unknown ;;
  esac
}

# Only the worker's fixed, content-free milestones can be copied verbatim.
log_tail() {
  docker logs --tail 12 "$id" 2>&1 | tail -c 16384 | while IFS= read -r line; do
    case $line in
      'Rootless namespace check passed.'|'Private engine ran an isolated container.'|\
      'No inner cgroups. Set resource limits on the outer worker.'|\
      'Starting the backend. Run worker-login with docker exec -it to join the tailnet.'|\
      'A worker service exited. Stopping this session.') say "  $line" ;;
      *) say "  [filtered: $(classify "$line")]" ;;
    esac
  done
}

# A name alone is never authority to exec, stop or remove a container.
inspect_worker() {
  id=
  state=unknown
  record=$(docker container inspect --format \
    "{{.Id}} {{.State.Status}} {{index .Config.Labels \"$label\"}}" "$name" 2>/dev/null) || {
      if names=$(docker ps -a --filter "name=^/$name$" --format '{{.Names}}' 2>/dev/null) &&
         [ -z "$names" ]; then state=missing; fi
      return
    }
  IFS=' ' read -r container status mark <<END
$record
END
  case $status in
    running|created|exited|paused|restarting|removing|dead) state=$status ;;
    *) return ;;
  esac
  case $container in ''|*[!a-f0-9]*) return ;; esac
  if [ -n "$owner" ] && [ "$mark" = "$owner" ]; then id=$container; fi
}

docker_details() {
  if ! command -v docker >/dev/null 2>&1; then
    say 'Docker: missing'
    say 'Security options: unavailable'
    return
  fi
  client=$(docker --version 2>/dev/null | awk '$3 ~ /^[0-9]+\.[0-9]+\.[0-9]+,$/ { sub(/,$/,"",$3); print $3; exit }')
  details=$(docker info --format '{{.ServerVersion}} {{.OSType}} {{.Architecture}} {{.DefaultRuntime}} {{json .SecurityOptions}} {{.OperatingSystem}}' 2>/dev/null) || {
    say "Docker: client ${client:-unknown}, engine unavailable"
    say 'Security options: unavailable'
    return
  }
  # Docker info can include custom names, paths, proxy URLs and credentials.
  printf '%s\n' "$details" | awk -v client="${client:-unknown}" '
    NR == 1 {
      version = ($1 ~ /^[0-9]+\.[0-9]+\.[0-9]+$/ ? $1 : "unknown")
      os = ($2 == "linux" ? $2 : "other")
      arch = ($3 ~ /^(arm64|aarch64|x86_64|amd64)$/ ? $3 : "other")
      runtime = ($4 ~ /^(runc|io.containerd.runc.v2|crun|runsc)$/ ? $4 : "other")
      print "Docker: client " client ", engine " version, os "/" arch, runtime, ($0 ~ /Docker Desktop/ ? "(Desktop)" : "")
      printf "Security options: seccomp=%s apparmor=%s selinux=%s rootless=%s userns=%s cgroupns=%s\n",
        /name=seccomp/ ? "yes" : "no", /name=apparmor/ ? "yes" : "no",
        /name=selinux/ ? "yes" : "no", /name=rootless/ ? "yes" : "no",
        /name=userns/ ? "yes" : "no", /name=cgroupns/ ? "yes" : "no"
    }'
}

probe_summary() {
  case $1 in
    passed|passed-no-inner-cgroups|declined|skipped|failed-namespace-denied|failed-uid-mapping-failed|\
    failed-proc-mount-failed|failed-overlay-mount-failed|failed-nesting-denied|failed-timeout|\
    failed-tun-unavailable|failed-seccomp-required|failed-engine-failed|failed-child-failed|\
    failed-import-failed|failed-cleanup-failed|failed-no-inner-cgroups|failed-disk-full|\
    failed-access-denied|failed-registry-access-denied|failed-not-found|failed-unknown) say "$1" ;;
    *) say unknown ;;
  esac
}

diagnostics() {
  say '--- ork-worker diagnostics ---'
  if [ "$#" -gt 0 ]; then say "ork-worker: $1"; fi
  say "Host: $(uname -s) $(uname -m)"
  docker_details
  say "Probes: standard=$standard relaxed=$relaxed"
  inspect_worker
  say "Container: $state"
  if [ -n "$owner" ]; then
    say "Settings: $mode, CPUs=$cpu memory=$memory pids=$pids"
    say "Image: $digest"
  fi
  if [ -n "$id" ]; then
    say 'Last worker logs (filtered):'
    log_tail
  else
    say 'Last worker logs: unavailable (no matching worker)'
  fi
  say '--- end diagnostics ---'
}

fail() {
  if [ "$probing" = yes ]; then save_probes; fi
  diagnostics "$1" >&2
  exit 1
}

valid_digest() {
  case $1 in sha256:*) hex=${1#sha256:} ;; *) return 1 ;; esac
  case $hex in *[!a-f0-9]*) return 1 ;; esac
  [ "${#hex}" -eq 64 ]
}

load_settings() {
  # Read fields as data. Never source a configuration file.
  read -r saved_owner saved_mode saved_digest cpu memory pids < "$config/settings" || return 1
  case $saved_owner in ''|*[!a-zA-Z0-9]*) return 1 ;; esac
  case $saved_mode in standard|relaxed) ;; *) return 1 ;; esac
  case $cpu:$memory:$pids in [12]:4g:4096) ;; *) return 1 ;; esac
  valid_digest "$saved_digest" || return 1
  mode=$saved_mode
  owner=$saved_owner
  digest=$saved_digest
}

save_probes() {
  probing=no
  printf '%s %s\n' "$standard" "$relaxed" >"$config/probes"
}

save_settings() {
  if ! printf '%s %s %s %s %s %s\n' "$owner" "$mode" "$digest" "$cpu" "$memory" "$pids" \
    >"$work/settings" || ! mv -f "$work/settings" "$config/settings"; then
    fail 'Could not save worker settings.'
  fi
}

# Keep a bounded tail in memory. POSIX pipelines only return the final
# command's status, so pass the producer's status separately.
capture() {
  output=$({ "$@" 2>&1; printf '%s\n' "$?" >"$work/status"; } | tail -c 16384)
  [ "$(cat "$work/status")" = 0 ]
}

pull_release() {
  say 'Pulling the portable worker…'
  # Read this pull's manifest digest, never the first RepoDigest of a
  # possibly retagged local image. Keep just the small final status lines.
  tag=release
  if ! capture docker pull "$repo:$tag"; then
    reason=$(classify "$output")
    # Bootstrap before the first release that publishes the moving tag.
    if [ "$reason" != not-found ]; then
      fail "Could not pull the worker from GHCR ($reason)."
    fi
    tag=2.42.1-beta
    say "Release tag unavailable. Checking the bootstrap version $tag."
    capture docker pull "$repo:$tag" ||
      fail "Could not pull the bootstrap worker from GHCR ($(classify "$output"))."
  fi
  resolved=$(printf '%s\n' "$output" | awk '/^Digest: sha256:/ {print $2}')
  if ! valid_digest "$resolved" || ! quiet image inspect "$repo@$resolved"; then
    fail 'Docker could not verify the pulled worker digest.'
  fi
  if [ "$tag" != release ] && [ -n "$owner" ] && [ "$resolved" != "$digest" ]; then
    fail 'The release tag is unavailable. Keeping your current worker.'
  fi
  say "Worker image: $repo@$resolved"
}

# Probe and service share the same limits, device and sandbox parameters.
run_worker() {
  if [ "$mode" = relaxed ]; then
    set -- --security-opt "seccomp=$profile" --security-opt systempaths=unconfined "$@"
  fi
  docker run --pull=never --device=/dev/net/tun --cpus "$cpu" --memory "$memory" \
    --pids-limit "$pids" "$@"
}

probe() {
  say "Checking the $mode sandbox…"
  if capture run_worker --rm --network none --mount type=volume,dst=/home/bun \
    "$repo@$digest" start --check &&
    printf '%s\n' "$output" | grep -qxF 'Private engine ran an isolated container.'; then
    result=passed
    case $output in *'No inner cgroups.'*) result=passed-no-inner-cgroups ;; esac
    return 0
  fi
  result=failed-$(classify "$output")
  return 1
}

configure() {
  pull_release
  digest=$resolved
  cpu=2
  if [ "$cores" = 1 ]; then cpu=1; fi
  memory=4g
  pids=4096
  mode=standard
  if probe; then
    standard=$result
  else
    standard=$result
    say "The standard sandbox failed. Relaxed mode allows extra namespace and mount operations"
    say "and removes Docker's masking and read-only protection for sensitive system paths."
    say 'This weakens isolation for the probe and the running worker. Seccomp stays active.'
    if [ "$accept" != yes ]; then
      answer=
      if [ "$interactive" = yes ]; then
        printf 'Allow relaxed mode? [y/N] '
        IFS= read -r answer </dev/tty || answer=
        say ''
      fi
      case $answer in
        y|Y|yes|YES|Yes) ;;
        *) relaxed=declined; fail 'Relaxed mode was not approved. No worker was started.' ;;
      esac
    fi
    if ! docker run --rm --pull=never --network none "$repo@$digest" \
      cat /usr/local/share/worker-seccomp.json >"$work/profile" 2>/dev/null ||
      [ ! -s "$work/profile" ] || ! mv -f "$work/profile" "$profile"; then
      fail 'Could not extract the worker seccomp policy.'
    fi
    mode=relaxed
    if ! probe; then
      relaxed=$result
      fail 'Neither sandbox could run a nested container on this host.'
    fi
    relaxed=$result
  fi
  owner=${work##*.}
  quiet volume create --label "$label=$owner" "$volume" || fail 'Could not create the worker volume.'
  ensure_volume
  save_settings
}

ensure_volume() {
  # Refuse an unrelated volume and never silently replace a lost home.
  [ "$(docker volume inspect --format "{{index .Labels \"$label\"}}" "$volume" 2>/dev/null)" = "$owner" ] ||
    fail 'Cannot use ork-worker-home. Check for a missing volume or one owned by another installation.'
}

launch() {
  if [ "$state" = missing ]; then
    quiet image inspect "$repo@$digest" || quiet pull "$repo@$digest" ||
      fail 'The pinned worker image is unavailable.'
    run_worker -d --name "$name" --hostname "$name" --label "$label=$owner" \
      --stop-timeout 60 --mount "type=volume,src=$volume,dst=/home/bun" \
      "$repo@$digest" >/dev/null 2>&1 || fail 'Docker could not create the worker.'
    inspect_worker
    [ -n "$id" ] || fail 'Could not verify the new worker.'
  elif [ "$state" != running ]; then
    quiet start "$id" || fail 'Docker could not start the existing worker.'
  fi
}

pair() {
  if [ "$interactive" != yes ]; then
    say 'Worker started. Run ork-worker in a private terminal to sign in and pair.'
    return
  fi
  say 'Waiting for the private engine and Tailscale…'
  docker exec "$id" sh -ec '
    for i in $(seq 1 180); do
      if [ -S "$XDG_RUNTIME_DIR/ts.sock" ]; then exit 0; fi
      sleep 1
    done
    exit 1' >/dev/null 2>&1 || fail 'Tailscale did not start. Check the worker logs below.'

  # Use the image's worker-login settings but separate sign-in and Serve
  # from worker-pair. Older images try to mint a code before provisioning ends.
  say 'If prompted, approve the Tailscale link on a trusted device.'
  # Only relay the sign-in link. Bash runs inside the image and preserves
  # tailscale's exit status even when it is already connected and prints nothing.
  docker exec -it "$id" timeout 600 bash -eo pipefail -c '
    tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" up --hostname="$(hostname)" \
      --advertise-tags=tag:ork-worker --accept-dns=false --accept-routes=false 2>&1 |
      while read -r line; do
        if [[ $line =~ ^https://login\.tailscale\.com/[^[:space:]]+$ ]]; then echo "$line"; fi
      done
  ' </dev/tty 2>/dev/null || fail 'Tailscale sign-in failed. Check the worker tag and tailnet policy.'
  docker exec "$id" sh -ec '
    timeout 60 tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" serve --bg --https=443 http://127.0.0.1:38443
  ' >/dev/null 2>&1 || fail 'Tailscale Serve failed. Check that HTTPS and MagicDNS are enabled.'

  say 'Waiting for the worker backend…'
  docker exec "$id" sh -ec '
    for i in $(seq 1 300); do
      if curl --silent --output /dev/null --max-time 3 http://127.0.0.1:38443/; then exit 0; fi
      sleep 1
    done
    exit 1' >/dev/null 2>&1 || fail 'The worker backend did not become ready.'
  dns=$(docker exec "$id" sh -ec '
    tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" status --json |
      jq -er ".Self.DNSName | rtrimstr(\".\")"
  ' 2>/dev/null) || fail 'Could not read the Tailscale address.'
  case $dns in
    *[!a-zA-Z0-9.-]*|.*|*..*) fail 'Unexpected Tailscale address.' ;;
    *.*.ts.net) ;;
    *) fail 'Missing Tailscale HTTPS address.' ;;
  esac
  # Allocate a TTY inside the container as worker-pair requires. Nothing
  # from its output goes to a file, to diagnostics or to a non-terminal.
  # A backend restart between the HTTP check and worker-pair can still
  # return its startup refusal. Only that refusal is safe to retry.
  retries=3
  until reply=$(docker exec -t "$id" worker-pair 2>/dev/null); do
    case $reply in
      *'Backend still starting.'*) ;;
      *) fail 'The worker could not issue a pairing code.' ;;
    esac
    [ "$retries" -gt 0 ] || fail 'The worker backend did not stay ready.'
    retries=$((retries - 1))
    sleep 1
  done
  code=$(printf '%s\n' "$reply" | tr -d '\r' | awk '/^orkpair_[A-Za-z0-9_-]+$/ && length == 51')
  [ "${#code}" = 51 ] || fail 'The worker did not return a valid pairing code.'
  say ''
  say 'On the trusted command node, open Settings → Machines → Add machine → Tailscale / HTTPS.'
  say "Machine name or HTTPS address: https://$dns"
  say "Gateway token of that machine: $code"
  say 'Use this code once within two minutes. Clear “Also save on this device” if shown.'
}

cleanup() {
  rm -f "$work/status" "$work/profile" "$work/settings"
  rmdir "$work"
}

main() {
  accept=no
  action=${1:-start}
  case $action in
    --accept-relaxed) action=start; accept=yes ;;
    start|doctor|update|stop) ;;
    *) action=invalid ;;
  esac
  if [ "$#" -gt 1 ] || [ "$action" = invalid ]; then
    say 'Usage: ork-worker [--accept-relaxed | doctor | update | stop]' >&2
    exit 2
  fi
  if [ -f "$config/probes" ]; then
    # Filter previous outcomes before including them in a pasteable report.
    read -r first second <"$config/probes" || :
    standard=$(probe_summary "$first")
    relaxed=$(probe_summary "$second")
  fi
  if [ -f "$config/settings" ]; then
    load_settings || fail 'Saved worker settings are invalid.'
  fi
  if [ "$action" = doctor ]; then diagnostics; return; fi
  command -v docker >/dev/null 2>&1 || fail 'Docker is missing. Install Docker Desktop or Docker Engine.'
  cores=$(docker info --format '{{.NCPU}}' 2>/dev/null) ||
    fail 'Cannot reach Docker. Start Docker and check your access.'
  inspect_worker
  if [ "$state" != missing ] && [ -z "$id" ]; then
    fail 'Cannot verify ownership of ork-worker. Check for an existing container with that name.'
  fi
  if [ "$action" = stop ]; then
    case $state in
      missing|exited|created) ;;
      *) quiet stop "$id" || fail 'Docker could not stop the worker.' ;;
    esac
    say 'Worker stopped.'
    return
  fi

  if ! mkdir -p "$config" || ! chmod 700 "$config"; then
    fail 'Cannot create the private worker directory.'
  fi
  work=$(mktemp -d "$config/run.XXXXXXXXXXXX") || fail 'Cannot stage worker settings.'
  trap cleanup EXIT
  if [ -z "$owner" ]; then
    [ "$action" = start ] || fail 'Run ork-worker to set up this host first.'
    standard=skipped
    relaxed=skipped
    probing=yes
    configure
    save_probes || fail 'Cannot save the probe results.'
  else
    ensure_volume
  fi
  if [ "$mode" = relaxed ] && [ ! -s "$profile" ]; then
    fail 'The saved seccomp profile is missing. Restore it before starting the worker.'
  fi
  if [ "$action" = update ]; then
    pull_release
    if [ -n "$id" ]; then
      if ! quiet stop "$id" || ! quiet rm "$id"; then
        fail 'Docker could not replace the old worker.'
      fi
    fi
    digest=$resolved
    save_settings
    state=missing
  fi
  launch
  pair
}

main "$@"
WORKER
  chmod 700 "$temp"
  mv -f "$temp" "$bin/ork-worker"
  trap - EXIT
  if ! command -v ork-worker >/dev/null 2>&1; then
    # A pipe cannot modify its parent shell. Add the command for future
    # interactive shells and give the direct form for this one.
    case ${SHELL:-} in
      */zsh) rc=$HOME/.zshrc ;;
      */bash) rc=$HOME/.bashrc ;;
      *) rc= ;;
    esac
    line="export PATH=\"\$PATH:\$HOME/.local/bin\""
    if [ -n "$rc" ] && ! grep -Fqx "$line" "$rc" 2>/dev/null; then
      printf '\n# Orkestrator portable worker\n%s\n' "$line" >>"$rc"
    fi
    echo 'Installed ~/.local/bin/ork-worker. Use that path until ork-worker is on your PATH.'
  fi
  exec "$bin/ork-worker" "$@"
}

install_worker "$@"
