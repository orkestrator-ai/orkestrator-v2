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
seccomp=$profile
lock=$config/lock
repo=ghcr.io/orkestrator-ai/orkestrator-v2-worker
label=dev.orkestrator.portable-worker
limits_label=dev.orkestrator.worker-limits
name=ork-worker
# Holds the stopped old container while an update starts its replacement.
previous=ork-worker-previous
volume=ork-worker-home
milestone='Starting the backend. Run worker-login with docker exec -it to join the tailnet.'
probing=no
standard=skipped
relaxed=skipped
mode="unset"
owner=
digest=
id=
state=unknown
started=
worker_image=
worker_limits=
locked=no
work=
replacement_logs=
interactive=no
ssh_enabled=false
if [ -t 1 ] && ( : </dev/tty ) 2>/dev/null; then interactive=yes; fi

say() { printf '%s\n' "$*"; }
quiet() { docker "$@" >/dev/null 2>&1; }

# Classify, never echo, even errors from Docker and lines with familiar prefixes.
classify() {
  case $1 in
    *"Worker limit not enforced."*) say limit-not-enforced ;;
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

# Relaxed mode only lifts namespace and mount restrictions. Offer it only
# for failures it can address, never for a missing device, a full disk or a timeout.
relaxable() {
  case $1 in
    failed-namespace-denied|failed-uid-mapping-failed|failed-proc-mount-failed|\
    failed-overlay-mount-failed|failed-nesting-denied|failed-engine-failed) return 0 ;;
  esac
  return 1
}

# Only the worker's fixed, content-free milestones can be copied verbatim.
log_tail() {
  docker logs --tail 12 "$1" 2>&1 | tail -c 16384 | while IFS= read -r line; do
    case $line in
      'Rootless namespace check passed.'|'Private engine ran an isolated container.'|\
      'No inner cgroups. Set resource limits on the outer worker.'|\
      "$milestone"|'A worker service exited. Stopping this session.') say "  $line" ;;
      *) say "  [filtered: $(classify "$line")]" ;;
    esac
  done
}

# A name alone is never authority to exec, stop or remove a container.
inspect_named() {
  found_id=
  found_state=unknown
  found_started=
  found_image=
  found_limits=
  record=$(docker container inspect --format \
    "{{.Id}} {{.State.Status}} {{.State.StartedAt}} {{.Config.Image}} {{index .Config.Labels \"$label\"}} {{index .Config.Labels \"$limits_label\"}}" \
    "$1" 2>/dev/null) || {
      if names=$(docker ps -a --filter "name=^/$1$" --format '{{.Names}}' 2>/dev/null) &&
         [ -z "$names" ]; then found_state=missing; fi
      return 0
    }
  IFS=' ' read -r container status since ref mark limits <<END
$record
END
  case $status in
    running|created|exited|paused|restarting|removing|dead) found_state=$status ;;
    *) return 0 ;;
  esac
  case $container in ''|*[!a-f0-9]*) return 0 ;; esac
  if [ -n "$owner" ] && [ "$mark" = "$owner" ]; then
    found_id=$container
    found_started=$since
    found_image=$ref
    found_limits=$limits
  fi
}

inspect_worker() {
  inspect_named "$name"
  id=$found_id
  state=$found_state
  started=$found_started
  worker_image=$found_image
  worker_limits=$found_limits
}

docker_details() {
  if ! command -v docker >/dev/null 2>&1; then
    say 'Docker: missing'
    say 'Security options: unavailable'
    return
  fi
  # Keep only the numeric release. Distribution builds append suffixes such as +dfsg1.
  client=$(docker --version 2>/dev/null | awk '
    $1 == "Docker" && $2 == "version" && match($3, /^[0-9]+\.[0-9]+\.[0-9]+/) && RLENGTH <= 24 {
      print substr($3, RSTART, RLENGTH); exit
    }')
  details=$(docker info --format '{{.ServerVersion}} {{.OSType}} {{.Architecture}} {{.DefaultRuntime}} {{json .SecurityOptions}} {{.OperatingSystem}}' 2>/dev/null) || {
    say "Docker: client ${client:-unknown}, engine unavailable"
    say 'Security options: unavailable'
    return
  }
  # Docker info can include custom names, paths, proxy URLs and credentials.
  printf '%s\n' "$details" | awk -v client="${client:-unknown}" '
    NR == 1 {
      version = (match($1, /^[0-9]+\.[0-9]+\.[0-9]+/) && RLENGTH <= 24 ? substr($1, RSTART, RLENGTH) : "unknown")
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
    passed|passed-no-inner-cgroups|declined|skipped|failed-limit-not-enforced|failed-namespace-denied|failed-uid-mapping-failed|\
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
  if [ -n "$owner" ] && [ -n "$digest" ]; then
    say "Settings: $mode, CPUs=$cpu memory=$memory pids=$pids"
    say "Tailscale SSH requested: $ssh_enabled"
    say "Image: $digest"
  fi
  if [ -n "$replacement_logs" ]; then
    say 'Replacement worker logs (filtered):'
    say "$replacement_logs"
  fi
  if [ -n "$id" ]; then
    say 'Last worker logs (filtered):'
    log_tail "$id"
  else
    say 'Last worker logs: unavailable (no matching worker)'
  fi
  say '--- end diagnostics ---'
}

fail() {
  if [ "$probing" = yes ]; then save_probes; fi
  # A failed replacement may have staged new values without committing them.
  if [ -n "$owner" ] && [ -f "$config/settings" ]; then load_settings || :; fi
  diagnostics "$1" >&2
  exit 1
}

valid_digest() {
  case $1 in sha256:*) hex=${1#sha256:} ;; *) return 1 ;; esac
  case $hex in *[!a-f0-9]*) return 1 ;; esac
  [ "${#hex}" -eq 64 ]
}

valid_count() {
  case $1 in ''|0*|*[!0-9]*) return 1 ;; esac
  [ "${#1}" -le 7 ] && [ "$1" -ge "$2" ] && [ "$1" -le "$3" ]
}

valid_limits() {
  if [ "$1" != unlimited ]; then valid_count "$1" 1 512 || return 1; fi
  case $2 in
    unlimited) ;;
    *g) valid_count "${2%g}" 1 4096 || return 1 ;;
    *m) valid_count "${2%m}" 512 4194304 || return 1 ;;
    *) return 1 ;;
  esac
  [ "$3" = unlimited ] || valid_count "$3" 256 4194304
}

load_settings() {
  # Read fields as data. Never source a configuration file.
  read -r saved_owner saved_mode saved_digest saved_cpu saved_memory saved_pids saved_ssh < "$config/settings" || return 1
  case $saved_owner in ''|*[!a-zA-Z0-9]*) return 1 ;; esac
  case $saved_mode in standard|relaxed) ;; *) return 1 ;; esac
  valid_limits "$saved_cpu" "$saved_memory" "$saved_pids" || return 1
  valid_digest "$saved_digest" || return 1
  # Older installations have six fields. Only an explicit opt-in enables SSH.
  case $saved_ssh in ''|false|true) ;; *) return 1 ;; esac
  ssh_enabled=${saved_ssh:-false}
  mode=$saved_mode
  owner=$saved_owner
  digest=$saved_digest
  cpu=$saved_cpu
  memory=$saved_memory
  pids=$saved_pids
}

read_state() {
  if [ -f "$config/probes" ]; then
    # Filter previous outcomes before including them in a pasteable report.
    read -r first second <"$config/probes" || :
    standard=$(probe_summary "${first:-}")
    relaxed=$(probe_summary "${second:-}")
  fi
  if [ -f "$config/settings" ]; then load_settings || return 1; fi
  return 0
}

save_probes() {
  probing=no
  printf '%s %s\n' "$standard" "$relaxed" >"$config/probes"
}

save_settings() {
  printf '%s %s %s %s %s %s %s\n' "$owner" "$mode" "$digest" "$cpu" "$memory" "$pids" "$ssh_enabled" \
    >"$work/settings" && mv -f "$work/settings" "$config/settings"
}

# One run at a time per installation, held from before the settings are read
# until exit. A symlink is created atomically and names the holder's PID.
take_lock() {
  for _ in 1 2 3; do
    if ln -s "$$" "$lock" 2>/dev/null; then
      locked=yes
      return 0
    fi
    holder=$(readlink "$lock" 2>/dev/null) || holder=
    case $holder in
      '') continue ;;
      *[!0-9]*) rm -f "$lock" ;;
      *)
        if kill -0 "$holder" 2>/dev/null; then break; fi
        rm -f "$lock" ;;
    esac
  done
  say 'Another ork-worker run is in progress. Wait for it to finish, then try again.' >&2
  say "If no other run is active, remove $lock." >&2
  exit 1
}

cleanup() {
  if [ -n "$work" ]; then
    rm -f "$work/status" "$work/profile" "$work/settings" "$work/pending"
    rmdir "$work" 2>/dev/null || :
  fi
  if [ "$locked" = yes ] && [ "$(readlink "$lock" 2>/dev/null)" = "$$" ]; then rm -f "$lock"; fi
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

# Docker can silently discard unsupported flags. Check the kernel's values
# before running either the probe or the service, even on older pinned images.
# Keep the case patterns balanced for macOS /bin/sh, which counts closing
# parentheses even inside a quoted here-document in a command substitution.
verify_limits=$(cat <<'CHECK_LIMITS'
root=$1 cpu=$2 memory=$3 pids=$4
shift 4
check() {
  if [ -f "$root/cgroup.controllers" ]; then
    if [ "$cpu" != unlimited ]; then
      read -r quota period <"$root/cpu.max" || return 1
      [ "$period" -gt 0 ] && [ "$quota" = "$((cpu * period))" ] || return 1
    fi
    mem_file=$root/memory.max
    pid_file=$root/pids.max
  else
    if [ "$cpu" != unlimited ]; then
      read -r quota <"$root/cpu/cpu.cfs_quota_us" || return 1
      read -r period <"$root/cpu/cpu.cfs_period_us" || return 1
      [ "$period" -gt 0 ] && [ "$quota" = "$((cpu * period))" ] || return 1
    fi
    mem_file=$root/memory/memory.limit_in_bytes
    pid_file=$root/pids/pids.max
  fi
  if [ "$memory" != unlimited ]; then
    case $memory in
      (*g) bytes=$((${memory%g} * 1073741824)) ;;
      (*m) bytes=$((${memory%m} * 1048576)) ;;
    esac
    read -r actual <"$mem_file" && [ "$actual" = "$bytes" ] || return 1
  fi
  if [ "$pids" != unlimited ]; then
    read -r actual <"$pid_file" && [ "$actual" = "$pids" ] || return 1
  fi
  return 0
}
check || { echo 'Worker limit not enforced.' >&2; exit 1; }
exec "$@"
CHECK_LIMITS
)

# Probe and service share the same limits, device and sandbox parameters.
run_worker() {
  purpose=$1
  shift
  if [ "$cpu:$memory:$pids" != unlimited:unlimited:unlimited ]; then
    set -- --cgroupns=private "$@" "$repo@$digest" sh -ec "$verify_limits" \
      check-limits /sys/fs/cgroup "$cpu" "$memory" "$pids" start
  else
    set -- "$@" "$repo@$digest" start
  fi
  if [ "$purpose" = probe ]; then set -- "$@" --check; fi
  if [ "$mode" = relaxed ]; then
    set -- --security-opt "seccomp=$seccomp" --security-opt systempaths=unconfined "$@"
  fi
  if [ "$pids" != unlimited ]; then set -- --pids-limit "$pids" "$@"; fi
  if [ "$memory" != unlimited ]; then set -- --memory "$memory" "$@"; fi
  if [ "$cpu" != unlimited ]; then set -- --cpus "$cpu" "$@"; fi
  docker run --pull=never --device=/dev/net/tun "$@"
}

probe() {
  say "Checking the $mode sandbox…"
  # A named scratch home that this run removes, so no probe leaves a volume behind.
  scratch=ork-worker-probe-${work##*.}
  quiet volume create --label "$label=probe" "$scratch" ||
    fail 'Could not create a scratch volume for the sandbox check.'
  passed=no
  if capture run_worker probe --rm --network none --mount "type=volume,src=$scratch,dst=/home/bun" &&
    printf '%s\n' "$output" | grep -qxF 'Private engine ran an isolated container.'; then
    passed=yes
  fi
  quiet volume rm "$scratch" || :
  if [ "$passed" = yes ]; then
    result=passed
    case $output in *'No inner cgroups.'*) result='passed-no-inner-cgroups' ;; esac
    return 0
  fi
  result=failed-$(classify "$output")
  return 1
}

# Stage the image's own seccomp policy. It replaces the saved copy only once
# a worker has passed with it.
extract_profile() {
  docker run --rm --pull=never --network none "$repo@$digest" \
    cat /usr/local/share/worker-seccomp.json >"$work/profile" 2>/dev/null &&
    [ -s "$work/profile" ] || return 1
  seccomp=$work/profile
}

keep_profile() {
  mv -f "$work/profile" "$profile" || fail 'Could not save the worker seccomp policy.'
  seccomp=$profile
}

# Reuse an interrupted setup's label so the volume it created stays usable.
claim_owner() {
  owner=
  if [ -f "$config/pending" ]; then
    read -r owner <"$config/pending" || :
    case $owner in ''|*[!a-zA-Z0-9]*) owner= ;; esac
  fi
  if [ -z "$owner" ]; then
    owner=${work##*.}
    if ! printf '%s\n' "$owner" >"$work/pending" || ! mv -f "$work/pending" "$config/pending"; then
      fail 'Could not save the installation label.'
    fi
  fi
}

configure() {
  pull_release
  digest=$resolved
  mode=standard
  if probe; then
    standard=$result
  else
    standard=$result
    if ! relaxable "$result"; then
      fail "The standard sandbox check failed (${result#failed-}). Relaxed mode cannot fix this. No worker was started."
    fi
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
    extract_profile || fail 'Could not extract the worker seccomp policy.'
    mode=relaxed
    if ! probe; then
      relaxed=$result
      fail 'Neither sandbox could run a nested container on this host.'
    fi
    relaxed=$result
    keep_profile
  fi
  claim_owner
  quiet volume create --label "$label=$owner" "$volume" || fail 'Could not create the worker volume.'
  ensure_volume
  save_settings || fail 'Could not save worker settings.'
  rm -f "$config/pending"
}

ensure_volume() {
  # Refuse an unrelated volume and never silently replace a lost home.
  [ "$(docker volume inspect --format "{{index .Labels \"$label\"}}" "$volume" 2>/dev/null)" = "$owner" ] ||
    fail 'Cannot use ork-worker-home. Check for a missing volume or one owned by another installation.'
}

# Limits changes reuse the same digest. Legacy workers have no limits label.
matches_settings() {
  [ "$worker_image" = "$repo@$digest" ] &&
    { [ -z "$worker_limits" ] || [ "$worker_limits" = "$cpu:$memory:$pids" ]; }
}

# An update that stopped before it finished leaves the old worker set aside.
recover() {
  inspect_named "$previous"
  [ -n "$found_id" ] || return 0
  aside=$found_id
  inspect_worker
  if [ -n "$id" ] && matches_settings; then
    quiet rm -f "$aside" || fail 'Could not remove the worker left by an interrupted update.'
    return 0
  fi
  if [ -n "$id" ]; then
    quiet rm -f "$id" || fail 'Could not remove an unfinished replacement worker.'
  elif [ "$state" != missing ]; then
    fail 'Cannot verify ownership of ork-worker. Check for an existing container with that name.'
  fi
  quiet rename "$aside" "$name" || fail 'Could not restore the worker after an interrupted update.'
  say 'Restored the previous worker after an interrupted update.'
  inspect_worker
}

# Wait for this boot's own milestone. Never report an exited worker as started.
boot_ok() {
  say 'Waiting for the worker to boot…'
  n=0
  while :; do
    inspect_worker
    if [ -z "$id" ]; then boot_error='Could not verify the worker.'; return 1; fi
    if [ "$state" != running ]; then boot_error='The worker stopped during startup.'; return 1; fi
    if docker logs --since "$started" "$id" 2>/dev/null | grep -qxF "$milestone"; then return 0; fi
    if [ "$n" -ge 300 ]; then boot_error='The worker did not finish booting.'; return 1; fi
    n=$((n + 1))
    sleep 1
  done
}

ensure_image() {
  quiet image inspect "$repo@$digest" || quiet pull "$repo@$digest" ||
    fail 'The pinned worker image is unavailable.'
}

create_worker() {
  run_worker service -d --name "$name" --hostname "$name" --label "$label=$owner" \
    --label "$limits_label=$cpu:$memory:$pids" \
    --stop-timeout 60 --mount "type=volume,src=$volume,dst=/home/bun" >/dev/null 2>&1 || return 1
  inspect_worker
  [ -n "$id" ]
}

launch() {
  if [ "$state" = dead ]; then
    # Docker cannot restart a dead container. Its home is on the volume.
    quiet rm -f "$id" || fail 'Docker could not remove the dead worker container.'
    state=missing
  fi
  case $state in
    missing)
      ensure_image
      create_worker || fail 'Docker could not create the worker.' ;;
    running) ;;
    paused) quiet unpause "$id" || fail 'Docker could not resume the paused worker.' ;;
    *) quiet start "$id" || fail 'Docker could not start the existing worker.' ;;
  esac
  boot_ok || fail "$boot_error"
}

# Check the candidate first, keep the old container until its replacement has
# booted, and restore it otherwise. The two never run on the volume together.
update() {
  pull_release
  if [ "$resolved" = "$digest" ]; then
    say 'The worker already uses the newest release.'
    launch
    return
  fi
  replace_worker
}

replace_worker() {
  current=$digest
  digest=$resolved
  if [ "$mode" = relaxed ] && [ "$digest" != "$current" ] && ! extract_profile; then
    digest=$current
    fail 'Could not extract the new worker seccomp policy. Keeping your current worker.'
  fi
  if ! probe; then
    digest=$current
    seccomp=$profile
    fail "The new worker failed the $mode sandbox check (${result#failed-}). Keeping your current worker."
  fi
  aside=
  if [ -n "$id" ]; then
    if ! quiet stop "$id"; then
      digest=$current
      fail 'Docker could not stop the old worker. Keeping your current worker.'
    fi
    if ! quiet rename "$id" "$previous"; then
      quiet start "$id" || :
      digest=$current
      fail 'Docker could not set the old worker aside. Keeping your current worker.'
    fi
    aside=$id
  fi
  state=missing
  if create_worker && boot_ok; then
    if save_settings; then
      if [ "$mode" = relaxed ] && [ "$digest" != "$current" ]; then keep_profile; fi
      if [ -n "$aside" ]; then quiet rm "$aside" || :; fi
      say "Updated the worker to $repo@$digest. CPUs=$cpu memory=$memory pids=$pids"
      return
    fi
    failure_reason='Could not save worker settings.'
  else
    failure_reason='The new worker did not start.'
  fi
  inspect_worker
  if [ -n "$id" ]; then
    replacement_logs=$(log_tail "$id")
    quiet rm -f "$id" || :
  fi
  digest=$current
  seccomp=$profile
  if [ -n "$aside" ]; then
    if quiet rename "$aside" "$name" && quiet start "$aside"; then
      fail "$failure_reason Restored the previous worker."
    fi
    fail "$failure_reason The previous worker could not be restored. Run ork-worker to retry."
  fi
  fail "$failure_reason Your saved worker image was kept."
}

ssh_help() {
  say 'Usage: ork-worker ssh [on | off]'
  say 'SSH gives permitted users access to the bun account, worker credentials and all environments.'
  say 'Restrict TCP 22 and Tailscale SSH to trusted operators and the bun user before enabling.'
}

configure_ssh() {
  [ -n "$owner" ] || fail 'Run ork-worker to set up this host first.'
  if [ "$1" = status ]; then
    say "Tailscale SSH requested: $ssh_enabled"
    if [ "$state" = running ]; then
      # Only a JSON boolean may leave the worker. Preferences are private, and
      # jq -r prints the string "false" like the boolean, so select booleans.
      # pipefail: a failed or timed-out query is unknown even if it printed.
      live=$(docker exec "$id" bash -eo pipefail -c '
        timeout 15 tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" debug prefs |
          jq -r ".RunSSH | booleans"
      ' 2>/dev/null) || live=unknown
      case $live in true|false) ;; *) live=unknown ;; esac
      say "Tailscale SSH in running worker: $live"
    fi
    ssh_help
    return
  fi
  case $state in
    running|created|exited|dead|missing) ;;
    *) fail 'Wait for the worker to be running or stopped before changing SSH.' ;;
  esac
  work=$(mktemp -d "$config/run.XXXXXXXXXXXX") || fail 'Cannot stage worker settings.'
  ssh_enabled=$1
  save_settings || fail 'Could not save the SSH setting.'
  if [ "$state" != running ]; then
    say "Tailscale SSH requested: $ssh_enabled. Takes effect at the next interactive worker sign-in."
    return
  fi
  # Change the owned daemon in place. Never re-pair, restart or recover a
  # container as a side effect of toggling SSH.
  docker exec "$id" sh -ec '
    timeout 15 tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" set --ssh="$1"
  ' worker-ssh "$ssh_enabled" >/dev/null 2>&1 ||
    fail 'SSH setting saved, but the live change was not confirmed. Retry when Tailscale is ready.'
  if [ "$ssh_enabled" = true ]; then
    say 'Tailscale SSH enabled. Connect as bun using the Tailscale name of the worker.'
    say 'Tailnet policy must allow TCP 22 and SSH for trusted operators.'
  else
    say 'Tailscale SSH disabled.'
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
      --advertise-tags=tag:ork-worker --accept-dns=false --accept-routes=false --ssh="$1" 2>&1 |
      while read -r line; do
        if [[ $line =~ ^https://login\.tailscale\.com/[^[:space:]]+$ ]]; then echo "$line"; fi
      done
  ' worker-login "$ssh_enabled" </dev/tty 2>/dev/null || fail 'Tailscale sign-in failed. Check the worker tag and tailnet policy.'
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
  # Allocate a TTY inside the container as worker-pair requires. With -t,
  # Docker carries the worker's stderr, including its startup refusal, on
  # stdout. Nothing from it goes to a file, to diagnostics or to a non-terminal.
  # A backend restart between the HTTP check and worker-pair can still
  # return that refusal. Only that refusal is safe to retry.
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
  say 'On the trusted command node, open Settings → Machines.'
  say '- New worker: choose Add machine → Tailscale / HTTPS and paste both values.'
  say '- Worker already added (after a restart or update): open that machine and, under'
  say '  Address and connection, save this address and code as its Connection token'
  say '  together. Adding it again would spend the code and be refused.'
  say "Machine name or HTTPS address: https://$dns"
  if [ "$ssh_enabled" = true ]; then say "Tailscale SSH: ssh bun@$dns (requires tailnet permission)"; fi
  say "Gateway token of that machine: $code"
  say 'Use this code once within two minutes. Clear “Also save on this device” if shown.'
}

limits_help() {
  say 'Usage: ork-worker limits unlimited | default | CPUS MEMORY PIDS'
  say 'Example: ork-worker limits 8 24g 8192 (each value can be unlimited).'
  say 'Changing limits restarts the worker. Run when idle, then pair again.'
}

main() {
  accept=no
  action=${1:-start}
  if [ "$action" != limits ] && [ "$action" != ssh ] && [ "$#" -gt 1 ]; then action=invalid; fi
  case $action in
    --accept-relaxed) action=start; accept=yes ;;
    ssh)
      case "$#:${2-}" in
        1:) ssh_request=status ;;
        2:on) ssh_request=true ;;
        2:off) ssh_request=false ;;
        *) ssh_help >&2; exit 2 ;;
      esac ;;
    limits)
      if [ "$#" = 1 ]; then
        read_state || fail 'Saved worker settings are invalid.'
        if [ -n "$owner" ]; then say "Saved limits: CPUs=$cpu memory=$memory pids=$pids"; fi
        limits_help
        return
      elif [ "$#" = 2 ] && { [ "$2" = unlimited ] || [ "$2" = default ]; }; then
        action=defaults
      elif [ "$#" != 4 ] || ! valid_limits "$2" "$3" "$4"; then
        action=invalid
      fi ;;
    start|doctor|update|stop) ;;
    *) action=invalid ;;
  esac
  if [ "$action" = invalid ]; then
    say 'Usage: ork-worker [--accept-relaxed | doctor | update | stop]' >&2
    ssh_help >&2
    limits_help >&2
    exit 2
  fi
  if [ "$action" = doctor ]; then
    read_state || fail 'Saved worker settings are invalid.'
    diagnostics
    return
  fi
  if ! mkdir -p "$config" || ! chmod 700 "$config"; then
    fail 'Cannot create the private worker directory.'
  fi
  trap cleanup EXIT
  trap 'exit 130' HUP INT TERM
  take_lock
  read_state || fail 'Saved worker settings are invalid.'
  command -v docker >/dev/null 2>&1 || fail 'Docker is missing. Install Docker Desktop or Docker Engine.'
  quiet info --format '{{.ServerVersion}}' ||
    fail 'Cannot reach Docker. Start Docker and check your access.'
  if [ -n "$owner" ] && [ "$action" != ssh ]; then recover; fi
  inspect_worker
  if [ "$state" != missing ] && [ -z "$id" ]; then
    fail 'Cannot verify ownership of ork-worker. Check for an existing container with that name.'
  fi
  if [ "$action" = ssh ]; then
    configure_ssh "$ssh_request"
    return
  fi
  if [ "$action" = stop ]; then
    case $state in
      missing|exited|created|dead) ;;
      *) quiet stop "$id" || fail 'Docker could not stop the worker.' ;;
    esac
    say 'Worker stopped.'
    return
  fi
  # With no previous container, an interruption before save_settings can
  # leave only a replacement. Reconcile it before the unchanged-limits path.
  if [ -n "$id" ] && ! matches_settings; then
    say 'The worker container does not match the saved image or limits. Recreating it on the same volume.'
    if ! quiet stop "$id" || ! quiet rm "$id"; then
      fail 'Docker could not replace the mismatched worker.'
    fi
    inspect_worker
  fi

  work=$(mktemp -d "$config/run.XXXXXXXXXXXX") || fail 'Cannot stage worker settings.'
  saved_limits=${cpu:-}:${memory:-}:${pids:-}
  if [ "$action" = limits ]; then
    cpu=$2 memory=$3 pids=$4
  elif [ "$action" = defaults ] || [ -z "$owner" ]; then
    cpu=unlimited memory=unlimited pids=unlimited
  fi
  if [ -z "$owner" ]; then
    [ "$action" != update ] || fail 'Run ork-worker to set up this host first.'
    standard=skipped
    relaxed=skipped
    probing=yes
    configure
    save_probes || fail 'Cannot save the probe results.'
    saved_limits=$cpu:$memory:$pids
  else
    ensure_volume
  fi
  if [ "$mode" = relaxed ] && [ ! -s "$profile" ]; then
    fail 'The saved seccomp profile is missing. Restore it before starting the worker.'
  fi
  if [ "$action" = update ]; then
    update
  elif [ "$saved_limits" != "$cpu:$memory:$pids" ]; then
    ensure_image
    resolved=$digest
    replace_worker
  else
    launch
  fi
  pair
}

main "$@"
WORKER
  chmod 700 "$temp"
  mv -f "$temp" "$bin/ork-worker"
  trap - EXIT
  installed=$bin/ork-worker
  found=$(command -v ork-worker 2>/dev/null) || found=
  if [ -z "$found" ]; then
    # A pipe cannot modify its parent shell. Add the command for future
    # shells and give the direct form for this one.
    line="export PATH=\"\$PATH:\$HOME/.local/bin\""
    add_path() {
      if ! grep -Fqx "$line" "$1" 2>/dev/null; then
        printf '\n# Orkestrator portable worker\n%s\n' "$line" >>"$1"
      fi
    }
    case ${SHELL:-} in
      */zsh) add_path "$HOME/.zshrc" ;;
      */bash)
        # Interactive shells read .bashrc. Login shells, the default in macOS
        # Terminal and over SSH, read only the first of these that exists and
        # often do not source .bashrc. Never create one that would mask .profile.
        add_path "$HOME/.bashrc"
        login=$HOME/.profile
        for candidate in "$HOME/.bash_profile" "$HOME/.bash_login"; do
          if [ -f "$candidate" ]; then login=$candidate; break; fi
        done
        add_path "$login" ;;
    esac
    echo 'Installed ~/.local/bin/ork-worker. Use that path until ork-worker is on your PATH.'
  elif [ "$found" != "$installed" ] &&
       ! (command -v realpath >/dev/null && [ "$(realpath "$found")" = "$(realpath "$installed")" ]) 2>/dev/null; then
    echo "Installed ~/.local/bin/ork-worker, but another ork-worker comes first on your PATH: $found" >&2
    echo "Run $installed instead, or remove or rename the other command." >&2
  fi
  exec "$installed" "$@"
}

install_worker "$@"
