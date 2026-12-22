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
# Short administration steps on the volume, only while no worker runs on it.
task=ork-worker-task
volume=ork-worker-home
command_file=$HOME/.local/bin/ork-worker
# The optional update helper: a second container beside the worker that holds
# the Docker socket of the host and runs this same command. Off by default.
helper=ork-worker-helper
# Its successor from a new release, until that has taken over.
helper_next=ork-worker-helper-next
helper_socket=/run/ork-worker-docker.sock
# With the helper on, command_file links here: the helper reaches this
# directory only, and replaces the command without the rest of the home.
linked_command=$config/bin/ork-worker
# Set only inside the helper container.
helping=no
if [ "${ORK_WORKER_HELPER:-}" = 1 ]; then helping=yes; fi
# worker-admin steps, only in an image that has them, which its own copy of this
# command proves. An image from before full updates keeps no access and cannot
# answer for its backend, so there this does nothing and succeeds. Every other
# failure to run the step, also a missing or broken executable, is a failure.
# shellcheck disable=SC2016
if_full='[ ! -s /usr/local/share/ork-worker-command ] || exec worker-admin "$@"'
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
me=
work=
self=
scratch_dir=${TMPDIR:-/tmp}
# While the helper only prepares: this file appears once the worker no longer
# asks for the update.
withdrawn_file=
if [ "$helping" = yes ]; then withdrawn_file=${ORK_WORKER_WITHDRAWN:-}; fi
bounded_run=no
refresh_tried=no
helper_flag=
helper_done=no
resuming=no
request_id=
request_state=
request_version=
request_message=
request_digest=
recovered=
replacement_logs=
channel=
release_version=
full_updates=no
update_id=
incomplete=
interactive=no
ssh_enabled=false
if [ -t 1 ] && ( : </dev/tty ) 2>/dev/null; then interactive=yes; fi

say() { printf '%s\n' "$*"; }
quiet() { docker "$@" >/dev/null 2>&1; }
# Nothing in the worker, the registry or a sandbox check may hold the helper
# up for good. Nobody watches it, and it holds the lock meanwhile.
if [ "$helping" = yes ]; then
  docker() {
    case $1 in
      exec) timeout 2400 docker "$@" ;;
      pull) limited 1800 "$@" ;;
      run) if [ "$bounded_run" = yes ]; then limited 900 "$@"; else command docker "$@"; fi ;;
      *) command docker "$@" ;;
    esac
  }
fi
# One Docker call that ends after $1 seconds, or once the update that it
# prepares is withdrawn.
limited() {
  limit=$1
  shift
  if [ -z "$withdrawn_file" ]; then
    timeout -k 10 "$limit" docker "$@"
    return
  fi
  timeout -k 10 "$limit" docker "$@" &
  call=$!
  { until [ -e "$withdrawn_file" ]; do sleep 1; done; kill "$call"; } >/dev/null 2>&1 &
  watcher=$!
  wait "$call"
  limited_status=$?
  kill "$watcher" 2>/dev/null
  wait "$watcher" 2>/dev/null
  return "$limited_status"
}
withdrawn() { [ -n "$withdrawn_file" ] && [ -e "$withdrawn_file" ]; }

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
      'No saved Tailscale sign-in. Run ork-worker to sign in.'|\
      'The saved Tailscale sign-in could not be used. Run ork-worker to sign in again.'|\
      'No saved pairing. Run ork-worker to pair.'|\
      'The saved pairing token could not be used. Run ork-worker to pair again.'|\
      'Cannot save the sign-in and pairing on the worker volume. The next start needs them again.'|\
      'Tailscale has not answered yet. The saved sign-in was kept.'|\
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
    helper_status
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
  if withdrawn; then set -- 'The update was withdrawn while it was being prepared.'; fi
  if [ "$helping" = yes ]; then helper_failed "$1"; fi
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
# until exit, by this command on the host or in the update helper. A symlink is
# created atomically and names its holder: "<pid>.<nonce>" on the host, or
# "helper.<container id>.<nonce>". A process ID means nothing on the other side
# of a container, so each side judges a holder only by what it can really see.
take_lock() {
  me=$$.${work##*.}
  if [ "$helping" = yes ]; then me=helper.$self.${work##*.}; fi
  waited=0
  until acquire "$lock"; do
    # Nobody watches the helper, so it waits for a run on the host to finish.
    if [ "$helping" = yes ] && [ "$waited" -lt 60 ] && ! withdrawn; then
      waited=$((waited + 1))
      sleep 5
      continue
    fi
    if [ "$helping" = yes ]; then
      fail 'Another ork-worker run on the Docker host is in progress. If none is, run ork-worker there once.'
    fi
    case $seen in
      helper.*)
        if ! quiet info --format '{{.ServerVersion}}'; then
          fail 'Cannot reach Docker. Start Docker and check your access.'
        fi
        say 'The update helper is working on this worker.' >&2 ;;
    esac
    say 'Another ork-worker run is in progress. Wait for it to finish, then try again.' >&2
    say "If no other run is active, remove $lock." >&2
    exit 1
  done
  locked=yes
  # Claims on locks that are gone. Nobody can act on them any more.
  rm -f "$config"/break-*
}

acquire() {
  for _ in 1 2 3 4 5; do
    if ln -s "$me" "$1" 2>/dev/null; then return 0; fi
    seen=$(readlink "$1" 2>/dev/null) || continue
    if lock_held "$seen"; then return 1; fi
    break_lock "$1" "$seen"
  done
  return 1
}

# Removing a dead holder's lock must never remove a new one that another run
# has taken since. So only the run that holds the claim for this very holder
# removes it, after a second look. Holders are unique and never come back.
break_lock() {
  case $2 in *[!a-zA-Z0-9.]*) rm -f "$1"; return 0 ;; esac
  acquire "$config/break-$2" || return 0
  if [ "$(readlink "$1" 2>/dev/null)" = "$2" ]; then rm -f "$1"; fi
  rm -f "$config/break-$2"
}

# Whether this holder may still be at work. In doubt it is.
lock_held() {
  case $1 in
    helper.*)
      holder=${1#helper.}
      holder=${holder%%.*}
      case $holder in ''|*[!a-f0-9]*) return 1 ;; esac
      # The helper starts one run at a time, so its own lock is a leftover.
      if [ "$helping" = yes ] && [ "$holder" = "$self" ]; then return 1; fi
      if active=$(docker container inspect --format '{{.State.Running}}' "$holder" 2>/dev/null); then
        [ "$active" != false ]
        return
      fi
      # Gone only when Docker answers and does not list it.
      if active=$(docker ps -a --filter "id=$holder" --format '{{.ID}}' 2>/dev/null) &&
         [ -z "$active" ]; then return 1; fi
      return 0 ;;
  esac
  # From inside the helper a process of the host cannot be seen.
  if [ "$helping" = yes ]; then return 0; fi
  holder=${1%%.*}
  case $holder in ''|*[!0-9]*) return 1 ;; esac
  kill -0 "$holder" 2>/dev/null
}

cleanup() {
  if [ -n "$work" ]; then
    rm -f "$work/status" "$work/profile" "$work/settings" "$work/pending" "$work/update" \
      "$work/environments" "$work/command" "$work/challenge" "$work/answer" \
      "$work/helper" "$work/runs"
    rmdir "$work" 2>/dev/null || :
  fi
  if [ "$locked" = yes ] && [ "$(readlink "$lock" 2>/dev/null)" = "$me" ]; then rm -f "$lock"; fi
}

# Keep a bounded tail in memory. POSIX pipelines only return the final
# command's status, so pass the producer's status separately.
capture() {
  output=$({ "$@" 2>&1; printf '%s\n' "$?" >"$work/status"; } | tail -c 16384)
  [ "$(cat "$work/status")" = 0 ]
}

# Read this pull's manifest digest, never the first RepoDigest of a possibly
# retagged local image. Keep just the small final status lines.
pull_tag() {
  if ! capture docker pull "$repo:$1"; then
    reason=$(classify "$output")
    case $(cat "$work/status") in 124|137) reason=timeout ;; esac
    return 1
  fi
  resolved=$(printf '%s\n' "$output" | awk '/^Digest: sha256:/ {print $2}')
  if ! valid_digest "$resolved" || ! quiet image inspect "$repo@$resolved"; then
    fail 'Docker could not verify the pulled worker digest.'
  fi
}

# First setup has no update channel yet, so it takes the newest release.
pull_release() {
  say 'Pulling the portable worker…'
  if ! pull_tag release; then
    # Bootstrap before the first release that publishes the moving tag.
    if [ "$reason" != not-found ]; then
      fail "Could not pull the worker from GHCR ($reason)."
    fi
    say 'Release tag unavailable. Checking the bootstrap version 2.42.1-beta.'
    pull_tag 2.42.1-beta || fail "Could not pull the bootstrap worker from GHCR ($reason)."
  fi
  say "Worker image: $repo@$resolved"
}

valid_version() {
  printf '%s\n' "$1" | awk 'NR == 1 && length <= 64 &&
    /^[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta)(\.[0-9]+)?)?$/ { ok = 1 } END { exit !(ok && NR == 1) }'
}

# The backend's own order: numeric, then alpha < beta < stable, with a bare
# prerelease before its numbered successors.
newer() {
  printf '%s %s\n' "$1" "$2" | awk '
    function key(text, out, parts, core, suffix) {
      split(text, parts, "-")
      split(parts[1], core, ".")
      out[1] = core[1] + 0; out[2] = core[2] + 0; out[3] = core[3] + 0
      out[4] = 2; out[5] = -1
      if (parts[2] != "") {
        split(parts[2], suffix, ".")
        out[4] = (suffix[1] == "beta" ? 1 : 0)
        if (suffix[2] != "") out[5] = suffix[2] + 0
      }
    }
    { key($1, a); key($2, b)
      for (i = 1; i <= 5; i++) if (a[i] != b[i]) exit !(a[i] > b[i])
      exit 1 }'
}

# A channel also accepts every more stable release.
allowed() {
  case $channel:$1 in
    unstable:*) return 0 ;;
    *-alpha*) return 1 ;;
    beta:*) return 0 ;;
    *-*) return 1 ;;
  esac
  return 0
}

# What an image bundles, and whether it can activate that release and keep a
# sign-in. Images from before full updates answer with their version only.
read_release() {
  release_version=
  full_updates=no
  answer=$(docker run --rm --pull=never --network none "$repo@$1" sh -c '
    jq -r .version /opt/seed/node_modules/orkestrator/package.json
    if [ -s /usr/local/share/ork-worker-command ]; then echo full-updates; fi
  ' 2>/dev/null) || return 1
  release_version=${answer%%
*}
  valid_version "$release_version" || return 1
  case $answer in *'
full-updates') full_updates=yes ;; esac
}

# One administration step at a time, and never beside a running worker.
run_task() {
  docker run --rm --pull=never --network none --name "$task" --label "$label=$owner" "$@"
}

admin_task() {
  image=$1
  shift
  answer=$(run_task --mount "type=volume,src=$volume,dst=/home/bun" "$repo@$image" worker-admin "$@" 2>/dev/null)
}

# Settings live in the worker's own store. Read it directly: any release's
# backend keeps it there, and it is readable while the backend is down. Only
# one of the three channel names may leave the container. The backend saves its
# default at its first start, so a missing choice is no choice: never guess a
# channel from the installed release, which could opt a machine into prereleases.
channel_query='
  const { Database } = require("bun:sqlite");
  const db = new Database(process.env.HOME + "/worker/orkestrator.sqlite", { readonly: true });
  db.run("PRAGMA busy_timeout = 5000");
  const row = db.query("SELECT document FROM stores WHERE name = ?").get("host-maintenance");
  const saved = JSON.parse(row.document).updateChannel;
  if (!["stable", "beta", "unstable"].includes(saved)) process.exit(1);
  console.log(saved);
'
read_channel() {
  if [ "$state" = running ]; then
    channel=$(docker exec -w /opt/seed "$id" bun --no-env-file -e "$channel_query" 2>/dev/null) || channel=
  else
    channel=$(run_task -w /opt/seed --mount "type=volume,src=$volume,dst=/home/bun" "$repo@$digest" \
      bun --no-env-file -e "$channel_query" 2>/dev/null) || channel=
  fi
  case $channel in
    stable) say 'Update channel: Stable.' ;;
    beta) say 'Update channel: Beta.' ;;
    unstable) say 'Update channel: Unstable.' ;;
    *)
      channel=stable
      say "Could not read this machine's update channel. Checking Stable releases only." ;;
  esac
}

# The moving tags name the newest release of each channel: latest (Stable),
# beta (Beta and Stable) and release (all). The beta tag can be missing or
# behind, so Beta compares all three and takes the newest it accepts. Never
# trust a tag for that: check the version inside the image.
find_release() {
  case $channel in
    unstable) tags=release ;;
    beta) tags='beta release latest' ;;
    *) tags=latest ;;
  esac
  say 'Pulling the portable worker…'
  seen=
  best=
  for tag in $tags; do
    if ! pull_tag "$tag"; then
      [ "$reason" = not-found ] || fail "Could not pull the worker from GHCR ($reason)."
      continue
    fi
    case $seen in *"$resolved"*) continue ;; esac
    seen="$seen $resolved"
    read_release "$resolved" || fail 'Could not read the release of the pulled worker image.'
    if ! allowed "$release_version"; then
      say "Skipping $release_version, which this update channel does not accept."
    elif [ -z "$best" ] || newer "$release_version" "$best"; then
      best=$release_version
      best_digest=$resolved
      best_full=$full_updates
    fi
  done
  [ -n "$best" ] || return 1
  release_version=$best
  resolved=$best_digest
  full_updates=$best_full
  say "Newest worker release for this channel: $release_version ($repo@$resolved)"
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
  bounded_before=$bounded_run
  bounded_run=yes
  # The helper can cut this check off, and then has to find its container.
  set --
  if [ "$helping" = yes ]; then set -- --name "$scratch"; fi
  if capture run_worker probe --rm "$@" --network none --mount "type=volume,src=$scratch,dst=/home/bun" &&
    printf '%s\n' "$output" | grep -qxF 'Private engine ran an isolated container.'; then
    passed=yes
  fi
  bounded_run=$bounded_before
  # A client that was cut off leaves its container running.
  if [ "$passed" = no ] && [ "$helping" = yes ]; then quiet rm -f "$scratch" || :; fi
  quiet volume rm "$scratch" || :
  if [ "$passed" = yes ]; then
    result=passed
    case $output in *'No inner cgroups.'*) result='passed-no-inner-cgroups' ;; esac
    return 0
  fi
  result=failed-$(classify "$output")
  case $(cat "$work/status") in 124|137) result='failed-timeout' ;; esac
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

owns_volume() {
  [ "$(docker volume inspect --format "{{index .Labels \"$label\"}}" "$volume" 2>/dev/null)" = "$owner" ]
}

ensure_volume() {
  # Refuse an unrelated volume and never silently replace a lost home.
  owns_volume ||
    fail 'Cannot use ork-worker-home. Check for a missing volume or one owned by another installation.'
}

# Limits changes reuse the same digest. Legacy workers have no limits label.
matches_settings() {
  [ "$worker_image" = "$repo@$digest" ] &&
    { [ -z "$worker_limits" ] || [ "$worker_limits" = "$cpu:$memory:$pids" ]; }
}

# What an unfinished update was doing: "id old-digest new-digest version".
# It exists from before the backend changes until the update is committed.
read_update() {
  update_id=
  [ -f "$config/update" ] || return 1
  read -r update_id update_from update_to update_version <"$config/update" || :
  case $update_id in ''|*[!a-zA-Z0-9]*) update_id= ;; esac
  if [ -z "$update_id" ] || ! valid_digest "$update_from" || ! valid_digest "$update_to" ||
     ! valid_version "$update_version"; then
    fail "The record of an unfinished update is damaged. Inspect $config/update before removing it."
  fi
}

begin_update() {
  update_id=${work##*.}
  printf '%s %s %s %s\n' "$update_id" "$1" "$2" "$3" >"$work/update" &&
    mv -f "$work/update" "$config/update"
}

# With no worker running: point the volume back at the backend release from
# before this update. Repeating it is safe.
restore_backend() {
  quiet image inspect "$repo@$1" || quiet pull "$repo@$1" || return 1
  admin_task "$1" restore "$update_id" || return 1
  rm -f "$config/update"
  update_id=
}

# The new digest is saved, so the update is committed. This command is all that
# can still be behind. The note outlives an interruption or a failed refresh.
commit_update() {
  if printf '%s\n' "$digest" >"$config/refresh"; then rm -f "$config/update"; fi
  update_id=
  if [ "$helping" = yes ]; then write_request "$request_id" finishing "$request_version"; fi
}

# A later run retries the command that a committed update still owes.
retry_refresh() {
  [ -f "$config/refresh" ] || return 0
  refresh_command ||
    say 'The ork-worker command is still from an earlier release. Run ork-worker update to retry.'
}

# The seccomp policy belongs to the committed image, whose digest is $digest.
settle_profile() {
  [ "$mode" = relaxed ] || return 0
  ensure_image
  extract_profile || fail 'Could not extract the worker seccomp policy.'
  keep_profile
}

# Commit an update that finished without its run, and drop what only that run
# still needed.
settle_update() {
  if [ "$digest" != "$update_to" ]; then
    digest=$update_to
    save_settings || fail 'Could not save worker settings.'
  fi
  settle_profile
  if [ -n "$aside" ]; then
    quiet rm -f "$aside" || fail 'Could not remove the worker left by an interrupted update.'
  fi
  commit_update
  recovered=finished
  say "Finished an interrupted update to $update_version."
}

# Leave one worker, on either the old or the new release, whatever moment the
# previous run stopped at.
recover() {
  inspect_named "$task"
  if [ -n "$found_id" ]; then
    quiet rm -f "$found_id" || fail 'Could not remove an unfinished administration step.'
  fi
  inspect_named "$previous"
  aside=$found_id
  updating=no
  if read_update; then updating=yes; fi
  if [ -z "$aside" ] && [ "$updating" = no ]; then return 0; fi
  inspect_worker
  if [ -z "$id" ] && [ "$state" != missing ]; then
    fail 'Cannot verify ownership of ork-worker. Check for an existing container with that name.'
  fi
  if [ "$updating" = no ]; then
    if [ -n "$id" ] && matches_settings; then
      settle_profile
      quiet rm -f "$aside" || fail 'Could not remove the worker left by an interrupted update.'
      return 0
    fi
  elif [ "$update_from" != "$update_to" ] && [ "$digest" = "$update_to" ]; then
    # Saving the new digest committed it. Only tidying up was left.
    settle_update
    return 0
  elif [ -n "$id" ] && [ "$state" = running ] && [ "$worker_image" = "$repo@$update_to" ] &&
       { [ -z "$worker_limits" ] || [ "$worker_limits" = "$cpu:$memory:$pids" ]; } &&
       docker exec "$id" worker-admin ready 5 "$update_version" >/dev/null 2>&1; then
    # The run stopped, but its update finished without it.
    settle_update
    return 0
  fi
  if [ -n "$id" ]; then
    if [ -z "$aside" ] && [ "$worker_image" = "$repo@$digest" ]; then
      quiet stop "$id" || fail 'Docker could not stop the worker.'
    else
      quiet rm -f "$id" || fail 'Could not remove an unfinished replacement worker.'
    fi
  fi
  if [ "$updating" = yes ]; then
    restore_backend "$update_to" || fail 'Could not restore the previous backend release. Run ork-worker to retry.'
  fi
  if [ -n "$aside" ]; then
    quiet rename "$aside" "$name" || fail 'Could not restore the worker after an interrupted update.'
  fi
  recovered=restored
  say 'Put the previous worker back after an interrupted update.'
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

# Put the saved SSH choice into the sign-in on the volume while no worker runs
# on it. tailscaled follows what it finds there from its first moment, so no
# worker starts before this succeeded.
apply_ssh() {
  quiet image inspect "$repo@$digest" || quiet pull "$repo@$digest" || return 1
  run_task --mount "type=volume,src=$volume,dst=/home/bun" "$repo@$digest" \
    sh -c "$if_full" worker-admin ssh "$ssh_enabled" >/dev/null 2>&1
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
    missing|created|exited)
      ensure_image
      apply_ssh || fail 'Could not apply the saved SSH setting, so the worker was not started. Run ork-worker to retry.' ;;
  esac
  case $state in
    missing)
      create_worker || fail 'Docker could not create the worker.' ;;
    running) ;;
    paused) quiet unpause "$id" || fail 'Docker could not resume the paused worker.' ;;
    *) quiet start "$id" || fail 'Docker could not start the existing worker.' ;;
  esac
  boot_ok || fail "$boot_error"
}

# Remember which container environments run, by ID, until they run again. The
# private engine does not restart them by itself, so an update that cannot list
# them must stop here, while they still run.
environments_unknown='Could not list the running environments, so the worker was not stopped. Rerun this command, or run ork-worker stop first to go on without starting them again.'
record_environments() {
  [ "$state" = running ] || return 0
  if ! list=$(docker exec "$id" docker ps --filter label=environment-id \
    --format '{{.Label "environment-id"}}' 2>/dev/null); then return 1; fi
  # Keep those an interrupted run still owes, and accept only plain IDs.
  { if [ -f "$config/environments" ]; then cat "$config/environments"; fi; printf '%s\n' "$list"; } |
    awk '/^[A-Za-z0-9_-]+$/ && length <= 100 && !seen[$0]++' >"$work/environments" &&
    mv -f "$work/environments" "$config/environments"
}

restart_environments() {
  [ -f "$config/environments" ] || return 0
  if [ -s "$config/environments" ]; then
    set --
    while IFS= read -r environment; do set -- "$@" "$environment"; done <"$config/environments"
    say "Starting the $# container environment(s) that were running…"
    answer=$(docker exec "$id" sh -c "$if_full" worker-admin start-environments "$@" 2>/dev/null)
    status=$?
    case $status:$answer in
      0:failed=0) say 'Container environments are running again.' ;;
      1:failed=*)
        incomplete="${answer#failed=} of $# container environments did not start again. Start them in Orkestrator." ;;
      # An image from before full updates has no such step.
      0:) say 'This release cannot start container environments again by itself. Start them in Orkestrator.' ;;
      *) incomplete='Container environments that were running are stopped. Start them in Orkestrator.' ;;
    esac
  fi
  rm -f "$config/environments"
}

# A new release may first download its agent tools. The launcher's own
# evidence ends the wait early when the backend cannot start.
backend_ready() {
  say 'Waiting for the worker backend. A new release may download agent tools first…'
  if docker exec "$id" sh -c "$if_full" worker-admin ready 1800 "$@" >/dev/null 2>&1; then return 0; fi
  boot_error='The worker backend did not become ready.'
  return 1
}

# Replace this command with the one in the verified image. The running shell
# keeps reading the old file, which the rename leaves intact.
refresh_command() {
  install_command || return 1
  rm -f "$config/refresh"
}

install_command() {
  target=$command_file
  if [ "$helping" = yes ] || command_linked; then target=$linked_command; fi
  docker run --rm --pull=never --network none "$repo@$digest" \
    cat /usr/local/share/ork-worker-command >"$work/command" 2>/dev/null || return 1
  # Only a complete launcher: marker first, its final call last.
  # shellcheck disable=SC2016
  last='main "$@"'
  if [ "$(sed -n 2p "$work/command")" != '# Orkestrator portable worker launcher' ] ||
     [ "$(tail -n 1 "$work/command")" != "$last" ] || ! sh -n "$work/command" 2>/dev/null; then
    return 1
  fi
  if [ -e "$target" ]; then
    grep -qxF '# Orkestrator portable worker launcher' "$target" || return 1
    if cmp -s "$work/command" "$target"; then return 0; fi
  fi
  staged=$(mktemp "${target%/*}/.ork-worker.XXXXXXXX") || return 1
  if cat "$work/command" >"$staged" && chmod 700 "$staged" && mv -f "$staged" "$target"; then
    say 'Updated the ork-worker command.'
    return 0
  fi
  rm -f "$staged"
  return 1
}

# The newest release for this machine's channel, or the current one.
choose_release() {
  ensure_image
  read_release "$digest" || fail 'Could not read the release of the current worker image.'
  current_version=$release_version
  current_full=$full_updates
  read_channel
  if ! find_release; then
    say 'No worker release is published for this channel yet. Keeping the current one.'
    resolved=$digest
  elif [ "$resolved" != "$digest" ] && newer "$current_version" "$release_version"; then
    say "The worker container already runs $current_version. It is never downgraded."
    resolved=$digest
  elif [ "$resolved" = "$digest" ]; then
    say 'The worker container already uses the newest release for this channel.'
  fi
  if [ "$resolved" = "$digest" ]; then
    release_version=$current_version
    full_updates=$current_full
  fi
}

# The release that the helper prepared and reported, by digest. The tags can
# name another one since, which nobody checked or agreed to.
use_prepared() {
  if ! valid_digest "$request_digest" || ! quiet image inspect "$repo@$request_digest"; then
    fail 'The prepared worker image is no longer available. Start the update again.'
  fi
  ensure_image
  read_release "$digest" || fail 'Could not read the release of the current worker image.'
  current_version=$release_version
  current_full=$full_updates
  read_channel
  resolved=$request_digest
  [ "$resolved" != "$digest" ] || return 0
  read_release "$resolved" || fail 'Could not read the release of the prepared worker image.'
  if newer "$current_version" "$release_version"; then
    fail "The worker container already runs $current_version. It is never downgraded."
  fi
  allowed "$release_version" ||
    fail "This update channel no longer accepts $release_version. Start the update again."
}

# Bring the container, the backend and this command to one release. Each part
# is compared on its own, so a run that finds one of them behind updates it.
update() {
  if [ "$state" = paused ]; then
    quiet unpause "$id" || fail 'Docker could not resume the paused worker.'
    inspect_worker
  fi
  if [ "$helping" = yes ]; then use_prepared; else choose_release; fi
  if [ "$resolved" = "$digest" ]; then
    launch
    [ "$full_updates" = yes ] || return 0
    update_backend
  else
    if [ "$full_updates" = no ]; then
      say "$release_version predates full updates. Only the container changes. The backend keeps its own updater."
    elif [ "$current_full" = no ]; then
      say 'This worker has no saved sign-in. After this update it needs one last sign-in and pairing.'
      say 'Later updates and restarts need neither.'
    fi
    replace_worker "$full_updates"
    [ "$full_updates" = yes ] || return 0
  fi
  refresh_command ||
    fail "The worker runs $release_version, but the ork-worker command could not be updated. Rerun ork-worker update."
  if [ "$backend_version" = "$release_version" ]; then
    say "The container, backend and ork-worker command are on $release_version."
  else
    say "The container and ork-worker command are on $release_version. The backend keeps $backend_version."
  fi
}

read_backend() {
  case $answer in backend=*) backend_version=${answer#backend=} ;; *) return 1 ;; esac
  valid_version "$backend_version"
}

# The container is current. Activate its bundled release if the backend on
# the volume is older, in the same container.
update_backend() {
  if ! answer=$(docker exec "$id" worker-admin backend 2>/dev/null) || ! read_backend; then
    fail 'Could not read the release of the worker backend.'
  fi
  if ! newer "$release_version" "$backend_version"; then return; fi
  if ! allowed "$release_version"; then
    say "The backend stays on $backend_version: this update channel does not accept $release_version."
    return
  fi
  say "Updating the backend from $backend_version to $release_version…"
  before=$backend_version
  record_environments || fail "$environments_unknown"
  begin_update "$digest" "$digest" "$release_version" || fail 'Could not record the update.'
  if quiet stop "$id" && admin_task "$digest" activate "$update_id" && read_backend && apply_ssh &&
     quiet start "$id" && boot_ok && backend_ready "$backend_version"; then
    commit_update
    return
  fi
  inspect_worker
  if [ -n "$id" ]; then replacement_logs=$(log_tail "$id"); fi
  if [ -n "$id" ] && quiet stop "$id" && restore_backend "$digest" && apply_ssh &&
     quiet start "$id" && boot_ok && backend_ready "$before"; then
    restart_environments
    [ -z "$incomplete" ] || say "$incomplete" >&2
    fail "The backend did not start on $release_version. Restored $before."
  fi
  fail "The backend did not start on $release_version, and $before did not come back either. Run ork-worker to retry."
}

# Check the candidate first, keep the old container until its replacement and
# its backend are ready, and restore both otherwise. The two never run on the
# volume together. With "yes", the replacement's bundled backend goes with it.
replace_worker() {
  activate=$1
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
  if ! record_environments; then
    digest=$current
    seccomp=$profile
    fail "$environments_unknown"
  fi
  aside=
  if [ -n "$id" ]; then
    if ! quiet stop "$id"; then
      digest=$current
      fail 'Docker could not stop the old worker. Keeping your current worker.'
    fi
    if ! quiet rename "$id" "$previous"; then
      digest=$current
      if apply_ssh; then quiet start "$id" || :; fi
      fail 'Docker could not set the old worker aside. Keeping your current worker.'
    fi
    aside=$id
  fi
  state=missing
  id=
  failure_reason='The new worker did not start.'
  backend_version=
  if activate_backend && prepare_ssh && create_worker && boot_ok; then
    # shellcheck disable=SC2086
    if ! backend_ready $backend_version; then
      failure_reason='The new worker backend did not become ready.'
    elif save_settings; then
      if [ "$mode" = relaxed ] && [ "$digest" != "$current" ]; then keep_profile; fi
      if [ -n "$aside" ]; then quiet rm "$aside" || :; fi
      if [ "$activate" = yes ]; then commit_update; fi
      say "Updated the worker to $repo@$digest. CPUs=$cpu memory=$memory pids=$pids"
      return
    else
      failure_reason='Could not save worker settings.'
    fi
  fi
  inspect_worker
  if [ -n "$id" ]; then
    replacement_logs=$(log_tail "$id")
    quiet rm -f "$id" || :
    inspect_worker
  fi
  # Nothing else may touch the volume while the replacement could still run on
  # it. The records stay, so the next run removes it first and then restores.
  if [ "$state" != missing ]; then
    digest=$current
    seccomp=$profile
    fail "$failure_reason It could not be removed either, so nothing was restored. Run ork-worker to retry."
  fi
  failed=$digest
  digest=$current
  seccomp=$profile
  if [ -n "$update_id" ] && ! restore_backend "$failed"; then
    fail "$failure_reason The previous backend release could not be restored. Run ork-worker to retry."
  fi
  if [ -n "$aside" ]; then
    if quiet rename "$aside" "$name" && apply_ssh && quiet start "$aside" && boot_ok && backend_ready; then
      restart_environments
      [ -z "$incomplete" ] || say "$incomplete" >&2
      advice=
      if [ "${current_full:-yes}" = no ]; then advice=' Run ork-worker to sign in and pair again.'; fi
      fail "$failure_reason Restored the previous worker.$advice"
    fi
    fail "$failure_reason The previous worker did not come back either. Run ork-worker to retry."
  fi
  fail "$failure_reason Your saved worker image was kept."
}

activate_backend() {
  [ "$activate" = yes ] || return 0
  begin_update "$current" "$digest" "$release_version" || return 1
  if admin_task "$digest" activate "$update_id" && read_backend; then return 0; fi
  failure_reason='The new backend release could not be installed.'
  return 1
}

prepare_ssh() {
  if apply_ssh; then return 0; fi
  failure_reason='Could not apply the saved SSH setting to the new worker.'
  return 1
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
  ssh_enabled=$1
  save_settings || fail 'Could not save the SSH setting.'
  if [ "$state" != running ]; then
    # Change the stopped worker too, so that no way of starting it brings the
    # old setting back. A missing volume is for the next start to report.
    if owns_volume && ! apply_ssh; then
      fail 'SSH setting saved, but not yet applied to the stopped worker. Start it only with ork-worker, which applies the setting first.'
    fi
    say "Tailscale SSH requested: $ssh_enabled. Takes effect when the worker next starts."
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

# A saved sign-in comes back with the worker. Confirm the SSH choice on the
# live daemon, and ask only for what is missing.
finish() {
  if [ -f "$config/environments" ]; then
    backend_ready || fail "$boot_error"
    restart_environments
  fi
  identity=$(docker exec "$id" worker-admin identity 2>/dev/null) || identity=
  case $identity in
    'signin=saved pairing='*|'signin=offline pairing='*)
      # shellcheck disable=SC2016
      docker exec "$id" sh -ec '
        timeout 15 tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" set --ssh="$1"
      ' worker-ssh "$ssh_enabled" >/dev/null 2>&1 ||
        fail 'The worker started, but its Tailscale SSH setting was not confirmed. Run ork-worker to retry.' ;;
  esac
  case $identity in
    'signin=saved pairing=saved')
      say 'The worker kept its Tailscale sign-in and pairing. The command node reconnects by itself.'
      say 'To pair another command node, run ork-worker pair.' ;;
    'signin=offline pairing=saved')
      say 'The worker kept its Tailscale sign-in and pairing, but Tailscale has not connected yet.'
      say 'Check the network of this host if the command node does not reconnect.' ;;
    *) pair ;;
  esac
  # The update itself is done, so for the helper this is only a note.
  [ -z "$incomplete" ] || [ "$helping" = yes ] || fail "$incomplete"
}

confirm_reset() {
  say 'Reset removes the saved Tailscale sign-in and pairing token and restarts the worker, which'
  say 'interrupts running agents. Command nodes lose access until you sign in and pair again.'
  say 'Projects, settings and provider sign-ins stay.'
  if [ "$1" = --yes ]; then return 0; fi
  answer=
  if [ "$interactive" = yes ]; then
    printf 'Reset access to this worker? [y/N] '
    IFS= read -r answer </dev/tty || answer=
    say ''
  fi
  case $answer in y|Y|yes|YES|Yes) return 0 ;; esac
  say 'Nothing was changed. Confirm in a terminal, or pass ork-worker reset --yes.'
  return 1
}

# The request outlives an interruption: the next run finishes it before the
# worker can come back with the old token.
reset_access() {
  : >"$config/reset" || fail 'Could not record the reset.'
  if [ "$state" = paused ]; then quiet unpause "$id" || :; inspect_worker; fi
  if [ "$state" = running ]; then
    record_environments || say 'Could not list the running environments. Check them after this.'
    # Best effort. It ends this device's key in the tailnet when online.
    # shellcheck disable=SC2016
    docker exec "$id" sh -ec '
      timeout 15 tailscale --socket="$XDG_RUNTIME_DIR/ts.sock" logout
    ' >/dev/null 2>&1 || :
  fi
  case $state in
    missing|exited|created|dead) ;;
    *) quiet stop "$id" || fail 'Docker could not stop the worker. Run ork-worker to finish the reset.' ;;
  esac
  inspect_worker
  ensure_image
  read_release "$digest" || fail 'Could not read the worker image. Run ork-worker to finish the reset.'
  # An older image keeps both in memory, so its restart is the whole reset.
  if [ "$full_updates" = yes ] && ! admin_task "$digest" forget; then
    fail 'Could not remove the saved sign-in and pairing. Run ork-worker to finish the reset.'
  fi
  rm -f "$config/reset"
  say 'Removed the saved Tailscale sign-in and pairing token. The old token no longer works.'
  say 'The device may still be listed in your tailnet. Remove it in the Tailscale admin console under Machines.'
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
  say '- Worker already added: open that machine and, under'
  say '  Address and connection, save this address and code as its Connection token'
  say '  together. Adding it again would spend the code and be refused.'
  say "Machine name or HTTPS address: https://$dns"
  if [ "$ssh_enabled" = true ]; then say "Tailscale SSH: ssh bun@$dns (requires tailnet permission)"; fi
  say "Gateway token of that machine: $code"
  say 'Use this code once within two minutes. Clear “Also save on this device” if shown.'
}

helper_help() {
  say 'Usage: ork-worker helper [on | off]'
  say 'The update helper lets Settings update the container, backend and ork-worker command together.'
  say 'It is a second container that holds the Docker socket of this host. That is effectively'
  say 'administrator access to the host. The worker never gets the socket. Off by default.'
}

helper_status() {
  if ! helper_on; then say 'Update helper: off'; return; fi
  inspect_named "$helper"
  say "Update helper: on, container $found_state"
}

# "on <user> <group> <label>", the socket and this directory, both as the
# engine sees them. Read as data and handed to Docker only when plain.
load_helper() {
  helper_flag=
  [ -f "$config/helper" ] || return 1
  { read -r helper_flag helper_user helper_group helper_label
    IFS= read -r socket_source
    IFS= read -r config_source; } <"$config/helper" || :
  [ "$helper_flag" = on ] || return 1
  case $helper_user in *[!0-9:]*|:*|*:|*:*:*) return 1 ;; *:*) ;; *) return 1 ;; esac
  case $helper_group in ''|*[!0-9]*) return 1 ;; esac
  case $helper_label in keep|disable) ;; *) return 1 ;; esac
  mountable "$socket_source" && mountable "$config_source"
}

helper_on() { load_helper; }

# Docker reads a mount as comma-separated fields.
mountable() {
  case $1 in *[,\"]*|*'
'*) return 1 ;; /*) return 0 ;; esac
  return 1
}

# Everything the helper can reach: the Docker socket and the private directory
# of this command. No network, no port, no capability and no writable image.
run_helper() {
  run_action=$1
  run_image=$2
  shift 2
  if [ "$helper_label" = disable ]; then set -- --security-opt label=disable "$@"; fi
  docker run --pull=never --network none --read-only --tmpfs /tmp --cap-drop ALL \
    --security-opt no-new-privileges --memory 512m --pids-limit 256 --workdir / \
    --user "$helper_user" --group-add "$helper_group" --label "$label=$owner" \
    --env ORK_WORKER_HELPER=1 --env HOME=/ork-worker --env DOCKER_CONFIG=/tmp/docker \
    --env "DOCKER_HOST=unix://$helper_socket" \
    --mount "type=bind,src=$socket_source,dst=$helper_socket" \
    --mount "type=bind,src=$config_source,dst=/ork-worker/.config/ork-worker" \
    "$@" "$repo@$run_image" sh /usr/local/share/ork-worker-command "$run_action"
}

# A trial with the helper's own settings. It must reach this very engine, and
# read and write this very directory as its owner.
helper_works() {
  engine=$(docker info --format '{{.ID}}' 2>/dev/null) || return 1
  [ -n "$engine" ] || return 1
  rm -f "$work/answer"
  printf '%s\n' "${work##*.}" >"$work/challenge" || return 1
  reached=$(run_helper helper-check "$1" --rm --env "ORK_WORKER_CHECK=${work##*/}" 2>/dev/null) || return 1
  [ "$reached" = "$engine" ] && cmp -s "$work/challenge" "$work/answer" &&
    [ -n "$(find "$work/answer" -user "$(id -u)" 2>/dev/null)" ]
}

helper_check() {
  case ${ORK_WORKER_CHECK:-} in run.*) ;; *) return 1 ;; esac
  case ${ORK_WORKER_CHECK#run.} in ''|*[!a-zA-Z0-9]*) return 1 ;; esac
  cp "$config/$ORK_WORKER_CHECK/challenge" "$config/$ORK_WORKER_CHECK/answer" &&
    docker info --format '{{.ID}}'
}

# The socket is not always at /var/run/docker.sock, and with Docker Desktop
# and other virtual machines the engine sees another path than this host. So
# try the endpoint in use and the usual path, and accept only what works.
find_socket() {
  endpoint=${DOCKER_HOST:-}
  if [ -z "$endpoint" ]; then
    endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) || endpoint=
  fi
  case $endpoint in
    unix:///*) ;;
    '') refusal='Docker did not report where its socket is.'; return 1 ;;
    *) refusal='This host reaches Docker over a network connection, not through a local socket.'; return 1 ;;
  esac
  config_source=$config
  if ! mountable "$config_source"; then
    refusal="Docker cannot mount $config because of a character in its path."
    return 1
  fi
  helper_label=keep
  case $(docker info --format '{{json .SecurityOptions}}' 2>/dev/null) in
    *name=selinux*) helper_label=disable ;;
  esac
  for socket_source in "${endpoint#unix://}" /var/run/docker.sock; do
    mountable "$socket_source" || continue
    set --
    if [ "$helper_label" = disable ]; then set -- --security-opt label=disable; fi
    # shellcheck disable=SC2016
    helper_group=$(docker run --rm --pull=never --network none --user 0:0 --cap-drop ALL "$@" \
      --mount "type=bind,src=$socket_source,dst=$helper_socket,readonly" "$repo@$digest" \
      sh -c 'test -S "$1" && stat -c %g "$1"' find-socket "$helper_socket" 2>/dev/null) || continue
    case $helper_group in ''|*[!0-9]*) continue ;; esac
    # Root in a rootless engine or a virtual machine is this user on the host.
    for helper_user in "$(id -u):$(id -g)" 0:0; do
      if helper_works "$digest"; then return 0; fi
    done
  done
  refusal='No container could use the Docker socket of this host with your own file access.'
  return 1
}

command_linked() { [ "$(readlink "$command_file" 2>/dev/null)" = "$linked_command" ]; }

# A download can have put a newer file in place of the link.
link_command() {
  if command_linked && [ -s "$linked_command" ]; then return 0; fi
  grep -qxF '# Orkestrator portable worker launcher' "$command_file" 2>/dev/null || return 1
  mkdir -p "${linked_command%/*}" || return 1
  if [ -z "$(find "$linked_command" -newer "$command_file" 2>/dev/null)" ]; then
    staged=$(mktemp "${linked_command%/*}/.ork-worker.XXXXXXXX") || return 1
    if ! cat "$command_file" >"$staged" || ! chmod 700 "$staged" || ! mv -f "$staged" "$linked_command"; then
      rm -f "$staged"
      return 1
    fi
  fi
  staged=$(mktemp "${command_file%/*}/.ork-worker.XXXXXXXX") || return 1
  if ln -sf "$linked_command" "$staged" && mv -f "$staged" "$command_file"; then return 0; fi
  rm -f "$staged"
  return 1
}

create_helper() {
  run_helper helper-serve "$digest" -d --name "$1" --restart unless-stopped >/dev/null 2>&1 || return 1
  inspect_named "$1"
  [ -n "$found_id" ] && [ "$found_state" = running ]
}

remove_helper() {
  for each in "$helper_next" "$helper"; do
    inspect_named "$each"
    if [ -n "$found_id" ]; then
      quiet rm -f "$found_id" || return 1
    elif [ "$found_state" != missing ]; then
      return 1
    fi
  done
}

# On the host, with the lock: one running helper of the worker's own release
# when it is on, none once it was turned off. Repairs whatever an interruption
# left. The worker does not depend on it, so a failure is only reported.
ensure_helper() {
  [ -f "$config/helper" ] || return 0
  if ! helper_on; then
    if [ "$helper_flag" = off ] && remove_helper; then rm -f "$config/helper"; fi
    return 0
  fi
  inspect_named "$helper_next"
  if [ -z "$found_id" ]; then
    inspect_named "$helper"
    if [ -n "$found_id" ] && [ "$found_state" = running ] && [ "$found_image" = "$repo@$digest" ]; then
      return 0
    fi
  fi
  if helper_works "$digest" && remove_helper && create_helper "$helper"; then
    say 'Started the update helper of this release.'
  else
    say 'The update helper could not be started. Run ork-worker helper on to retry.' >&2
  fi
}

configure_helper() {
  [ -n "$owner" ] || fail 'Run ork-worker to set up this host first.'
  if [ "$1" = off ]; then
    if helper_on || [ "$helper_flag" = off ]; then printf 'off\n' >"$config/helper" || fail 'Could not save the choice.'; fi
    remove_helper || fail 'Could not remove the update helper container. Run ork-worker helper off to retry.'
    if [ "$state" = running ]; then quiet exec "$id" worker-helper off || :; fi
    rm -f "$config/helper" "$config/helper-request" "$config/helper-runs"
    say 'The update helper is off. The worker was not changed.'
    return
  fi
  ensure_image
  quiet run --rm --pull=never --network none "$repo@$digest" test -x /usr/local/bin/worker-helper ||
    fail 'This worker image has no update helper. Run ork-worker update first, then turn it on.'
  for each in "$helper_next" "$helper"; do
    inspect_named "$each"
    if [ -z "$found_id" ] && [ "$found_state" != missing ]; then
      fail "Cannot verify ownership of $each. Check for an existing container with that name."
    fi
  done
  if ! find_socket; then fail "The update helper was not turned on. $refusal Nothing was changed."; fi
  if ! remove_helper ||
     ! printf 'on %s %s %s\n%s\n%s\n' "$helper_user" "$helper_group" "$helper_label" \
       "$socket_source" "$config_source" >"$work/helper" || ! mv -f "$work/helper" "$config/helper"; then
    fail 'Could not turn on the update helper.'
  fi
  if ! create_helper "$helper"; then
    if remove_helper; then rm -f "$config/helper"; fi
    fail 'Docker could not start the update helper.'
  fi
  if ! link_command; then
    if remove_helper; then rm -f "$config/helper"; fi
    fail 'Could not prepare the ork-worker command for updates by the helper. The helper was not turned on.'
  fi
  rm -f "$config/helper-runs"
  say 'The update helper is on. Updates from Settings now replace the container, the backend and'
  say 'the ork-worker command together, on the update channel chosen there.'
  say 'It holds the Docker socket of this host, which is effectively administrator access to it.'
  say 'The worker has no access to the socket. Turn the helper off with ork-worker helper off.'
}

no_request() {
  request_id=
  request_state=
  request_version=
  request_message=
  request_digest=
}

# The last request the helper worked on: "id state version digest note". The
# digest is the image that it prepared, which the worker is never told.
read_request() {
  no_request
  [ -f "$config/helper-request" ] || return 0
  read -r request_id request_state request_version request_digest request_message \
    <"$config/helper-request" || :
  case $request_id in *[!a-zA-Z0-9_-]*) no_request ;; esac
}

write_request() {
  if [ "$1" != "$request_id" ]; then request_digest=; fi
  request_id=$1
  request_state=$2
  request_version=${3:--}
  request_message=${4-}
  printf '%s %s %s %s %s\n' "$1" "$2" "$request_version" "${request_digest:--}" "$request_message" >"$config/.helper-request.$$" &&
    mv -f "$config/.helper-request.$$" "$config/helper-request"
}

# Everything after the update itself is a note, not a failed update.
helper_failed() {
  [ -n "$request_id" ] || return 0
  if [ "$helper_done" = yes ]; then
    write_request "$request_id" succeeded "$request_version" "$1"
  else
    write_request "$request_id" failed "$request_version" "$1"
  fi
}

# The new worker runs. Its command is part of the update, and is still owed for
# as long as the refresh note exists.
finish_request() {
  if [ -f "$config/refresh" ]; then
    write_request "$request_id" failed "$request_version" \
      'The new worker runs, but the ork-worker command could not be updated. Run ork-worker update on the Docker host.'
  else
    write_request "$request_id" succeeded "$request_version" "${1-}"
  fi
}

# A run on the host holds the lock, so no helper is at work on this any more.
settle_request() {
  read_request
  case $request_state:$recovered in
    preparing:*|updating:|updating:restored)
      write_request "$request_id" failed "$request_version" \
        'The update was interrupted, and an ork-worker run on the Docker host took over.' ;;
    updating:finished|finishing:*)
      retry_refresh
      refresh_tried=yes
      finish_request ;;
  esac
}

# One exchange with the worker: it learns that the helper is there and how its
# request goes, and answers with what it asks for. That answer comes from the
# worker and is untrusted. The only thing it can say is that it wants an
# update, under which ID, and whether it may be restarted for it yet.
# Anything else, also a longer answer with a valid part, asks for nothing.
exchange() {
  asked=
  inspect_worker
  if [ "$state" != running ] || [ -z "$id" ]; then return 1; fi
  timeout "$(($1 + 20))" docker exec "$id" worker-helper "$1" "${2:--}" "${request_id:--}" \
    "${request_state:--}" "${request_version:--}" "$request_message" 2>/dev/null |
    head -c 257 >"$scratch_dir/ork-worker-answer.$$" &
  wait "$!"
  asked=$(awk 'NR == 1 && length <= 128 && /^update=[A-Za-z0-9_-]+ restart=(no|yes)$/ { line = $0 }
    END { if (NR == 1) print line }' "$scratch_dir/ork-worker-answer.$$")
  asked_id=${asked#update=}
  asked_id=${asked_id%% *}
  [ -n "$asked" ]
}

pause() {
  sleep "$1" &
  wait "$!"
}

# Seconds until the worker may be restarted for an update again. Every such
# run in the last day doubles the wait, so no worker can restart itself in a
# loop by asking. A run on the host never waits.
restart_wait() {
  [ -f "$config/helper-runs" ] || { echo 0; return; }
  awk -v now="$(date +%s)" '/^[0-9]+$/ && $1 <= now && $1 > now - 86400 { n++; last = $1 }
    END {
      if (!n) { print 0; exit }
      wait = 300 * 2 ^ (n - 1)
      if (wait > 86400) wait = 86400
      left = last + wait - now
      print (left > 0 ? left : 0)
    }' "$config/helper-runs"
}

# Run one step in a process of its own and keep answering the worker, which
# can be replaced meanwhile. The step takes the lock itself. A preparation is
# only worth the lock while the worker still asks for it.
helper_step() {
  finished=$scratch_dir/ork-worker-done.$$
  unwanted=$scratch_dir/ork-worker-withdrawn.$$
  rm -f "$finished" "$unwanted"
  silent=0
  watched=
  if [ "$1" = helper-prepare ]; then watched=$unwanted; fi
  { ORK_WORKER_WITHDRAWN=$watched sh "$0" "$@"; : >"$finished"; } &
  step=$!
  while [ ! -e "$finished" ] && kill -0 "$step" 2>/dev/null; do
    if [ "$1" != helper-takeover ]; then
      read_request
      if [ "$#" -gt 1 ] && [ "$request_id" != "$2" ]; then
        no_request
        request_id=$2
        request_state=preparing
      fi
      if [ -n "$watched" ]; then watch_request "$2"; else exchange 2 "$served" || :; fi
    fi
    pause 2
  done
  wait "$step"
  rm -f "$finished" "$unwanted"
  release_leftover
  read_request
}

# Another request counts at once. No answer can also be a failed exchange, so
# only a second one in a row from a running worker counts as withdrawn.
watch_request() {
  exchange 0 || :
  if [ -n "$asked" ]; then
    silent=0
    [ "$asked_id" = "$1" ] || : >"$unwanted"
  elif [ "$state" = running ]; then
    silent=$((silent + 1))
    [ "$silent" -lt 2 ] || : >"$unwanted"
  fi
}

# The same, asked by the step itself before it calls its update ready.
still_asked() {
  for _ in 1 2; do
    if exchange 0; then
      [ "$asked_id" = "$1" ]
      return
    fi
    pause 1
  done
  return 1
}

# The host cannot tell a lock that a killed step left from one in use.
release_leftover() {
  seen=$(readlink "$lock" 2>/dev/null) || return 0
  case $seen in "helper.$self."*) me=helper.$self.serve$$; break_lock "$lock" "$seen" ;; esac
}

finish_interrupted() {
  case $request_state in updating|finishing) helper_step helper-resume "$request_id" ;; esac
  case $request_state in
    preparing|updating|finishing)
      write_request "$request_id" failed "$request_version" \
        'The update helper was interrupted. Run ork-worker on the Docker host if the worker does not come back.' ;;
  esac
}

# What to do about a request that this helper has not served yet.
serve_request() {
  serving=$asked_id
  case $asked in
    *'restart=no')
      if [ "$serving" != "$request_id" ]; then
        # Rapid requests wait their turn. Only the last one is served.
        now=$(date +%s)
        if [ $((now - prepared)) -lt 30 ] && [ "$now" -ge "$prepared" ]; then served=; return; fi
        prepared=$now
        left=$(restart_wait)
        if [ "$left" -gt 0 ]; then
          write_request "$serving" failed - \
            "The update helper waits after each update. Try again in $(((left + 59) / 60)) min, or run ork-worker update on the Docker host."
        else
          helper_step helper-prepare "$serving"
          if [ "$request_id" != "$serving" ]; then write_request "$serving" preparing; fi
          finish_interrupted
        fi
      fi ;;
    *)
      # Only what this helper has checked, and only once.
      if [ "$serving" != "$request_id" ]; then
        write_request "$serving" failed - 'The update helper has not checked this update. Start it again.'
      elif [ "$request_state" = ready ]; then
        helper_step helper-update "$serving"
        finish_interrupted
        if [ "$request_state" = ready ]; then
          write_request "$serving" failed - 'The update helper could not start the update.'
        fi
      fi ;;
  esac
}

# The helper container. It never starts a worker, except to finish an update
# that it was interrupted in, and does nothing until the worker asks.
helper_serve() {
  trap 'exit 0' HUP INT TERM
  served=
  prepared=0
  replaced=0
  release_leftover
  own_image=$(docker container inspect --format '{{.Config.Image}}' "$self" 2>/dev/null) || exit 1
  # Started by the helper of an earlier release: take its place first.
  until own_name=$(docker container inspect --format '{{.Name}}' "$self" 2>/dev/null) &&
        [ "$own_name" != "/$helper_next" ]; do
    helper_step helper-takeover
    pause 5
  done
  say 'The update helper is ready.'
  read_request
  finish_interrupted
  while :; do
    # Turned off or damaged: the next run on the host settles this container.
    if ! helper_on || ! load_settings; then pause 30; continue; fi
    now=$(date +%s)
    if [ "$own_image" != "$repo@$digest" ] && [ $((now - replaced)) -ge 3600 ]; then
      replaced=$now
      helper_step helper-replace
    fi
    read_request
    if exchange 20 "$served"; then
      if [ "$asked" != "$served" ]; then
        served=$asked
        serve_request
      fi
    elif [ "$state" != running ]; then
      pause 10
    fi
    pause 2
  done
}

# After an update this is the helper of the previous release. Try the new one
# with the same settings, then let it take over: a container cannot replace
# itself. Until it has, this one goes on.
replace_helper() {
  inspect_named "$helper"
  if ! helper_on || [ "$found_id" != "$self" ] || [ "$found_image" = "$repo@$digest" ]; then return; fi
  ensure_image
  helper_works "$digest" || fail 'The update helper of the new release does not work here. Keeping the current one.'
  inspect_named "$helper_next"
  if [ -n "$found_id" ]; then quiet rm -f "$found_id" || fail 'Could not remove an unfinished update helper.'; fi
  create_helper "$helper_next" || fail 'Docker could not start the update helper of the new release.'
  say 'Started the update helper of the new release.'
}

take_over() {
  inspect_named "$helper_next"
  if ! helper_on || [ "$found_id" != "$self" ]; then return; fi
  inspect_named "$helper"
  if [ -n "$found_id" ]; then
    quiet rm -f "$found_id" || fail 'Could not remove the previous update helper.'
  elif [ "$found_state" != missing ]; then
    fail 'Cannot verify ownership of the previous update helper.'
  fi
  quiet rename "$self" "$helper" || fail 'Could not take the place of the previous update helper.'
}

# Everything of an update that leaves the running worker alone.
prepare_update() {
  request_id=$1
  # Every container of this step is a short check that removes itself.
  bounded_run=yes
  inspect_worker
  if [ "$state" != running ] || [ -z "$id" ]; then fail 'The worker is not running.'; fi
  write_request "$1" preparing || fail 'Could not record the request.'
  choose_release
  [ "$full_updates" = yes ] || fail "$release_version cannot be installed by the update helper."
  if ! answer=$(docker exec "$id" worker-admin backend 2>/dev/null) || ! read_backend; then
    fail 'Could not read the release of the worker backend.'
  fi
  if [ "$resolved" != "$digest" ]; then
    current=$digest
    digest=$resolved
    if [ "$mode" = relaxed ] && ! extract_profile; then
      digest=$current
      fail 'Could not extract the new worker seccomp policy.'
    fi
    if ! probe; then
      digest=$current
      seccomp=$profile
      fail "The new worker failed the $mode sandbox check (${result#failed-}). Keeping your current worker."
    fi
    digest=$current
  elif [ ! -f "$config/refresh" ] &&
       ! { newer "$release_version" "$backend_version" && allowed "$release_version"; }; then
    write_request "$1" current "$release_version"
    return
  fi
  if withdrawn || ! still_asked "$1"; then fail 'The update was withdrawn while it was being prepared.'; fi
  request_digest=$resolved
  write_request "$1" ready "$release_version"
}

# With the lock, look again: the user can have stopped the worker, canceled
# the update or run this command on the host while this run waited.
begin_helper_update() {
  read_request
  if [ "$request_id" != "$1" ] || [ "$request_state" != ready ]; then request_id=; exit 1; fi
  if ! exchange 0 && [ "$state" != running ]; then fail 'The worker was stopped before the update began.'; fi
  [ "$asked" = "update=$1 restart=yes" ] || fail 'The update was withdrawn before it began.'
  if ! { if [ -f "$config/helper-runs" ]; then tail -n 20 "$config/helper-runs"; fi; date +%s; } >"$work/runs" ||
     ! mv -f "$work/runs" "$config/helper-runs" || ! write_request "$1" updating "$request_version"; then
    fail 'Could not record the update.'
  fi
}

end_helper_update() {
  if [ "$resuming" = no ]; then
    write_request "$request_id" succeeded "$release_version" "$incomplete"
  elif [ "$recovered" != finished ] && [ "$request_state" != finishing ]; then
    write_request "$request_id" failed "$request_version" \
      'The update was interrupted. The previous worker runs again.'
  else
    finish_request "$incomplete"
  fi
}

limits_help() {
  say 'Usage: ork-worker limits unlimited | default | CPUS MEMORY PIDS'
  say 'Example: ork-worker limits 8 24g 8192 (each value can be unlimited).'
  say 'Changing limits restarts the worker. Run it when idle.'
}

main() {
  accept=no
  action=${1:-start}
  reset_answer=ask
  if [ "$helping" = yes ]; then
    case $action in helper-*) ;; *) action=invalid ;; esac
  elif [ "$action" = reset ] && [ "$#" = 2 ] && [ "$2" = --yes ]; then
    reset_answer=--yes
  elif [ "$action" != limits ] && [ "$action" != ssh ] && [ "$action" != helper ] && [ "$#" -gt 1 ]; then
    action=invalid
  fi
  case $action in
    --accept-relaxed) action=start; accept=yes ;;
    ssh)
      case "$#:${2-}" in
        1:) ssh_request=status ;;
        2:on) ssh_request=true ;;
        2:off) ssh_request=false ;;
        *) ssh_help >&2; exit 2 ;;
      esac ;;
    helper)
      case "$#:${2-}" in
        1:)
          read_state || fail 'Saved worker settings are invalid.'
          helper_status
          helper_help
          return ;;
        2:on|2:off) ;;
        *) helper_help >&2; exit 2 ;;
      esac ;;
    helper-check|helper-serve|helper-takeover|helper-replace|helper-prepare|helper-update|helper-resume)
      [ "$helping" = yes ] || action=invalid ;;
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
    start|doctor|update|stop|pair|reset) ;;
    *) action=invalid ;;
  esac
  if [ "$action" = invalid ]; then
    say 'Usage: ork-worker [--accept-relaxed | doctor | update | pair | reset [--yes] | stop]' >&2
    helper_help >&2
    ssh_help >&2
    limits_help >&2
    exit 2
  fi
  if [ "$helping" = yes ]; then
    if [ "$action" = helper-check ]; then helper_check; return; fi
    # A container knows itself by its host name, the start of its ID.
    self=$(docker container inspect --format '{{.Id}}' "$(hostname)" 2>/dev/null) || self=
    case $self in ''|*[!a-f0-9]*) say 'The update helper could not identify its container.' >&2; exit 1 ;; esac
    if [ "$action" = helper-serve ]; then
      read_state || { say 'Saved worker settings are invalid.' >&2; exit 1; }
      helper_serve
    fi
    # Until a resumed run has the lock, a run on the host may settle this.
    if [ "$action" != helper-resume ]; then request_id=${2-}; fi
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
  # Its random name also makes this run's lock unique.
  work=$(mktemp -d "$config/run.XXXXXXXXXXXX") || fail 'Cannot stage worker settings.'
  take_lock
  read_state || fail 'Saved worker settings are invalid.'
  command -v docker >/dev/null 2>&1 || fail 'Docker is missing. Install Docker Desktop or Docker Engine.'
  quiet info --format '{{.ServerVersion}}' ||
    fail 'Cannot reach Docker. Start Docker and check your access.'
  case $action in
    helper-takeover) take_over; return ;;
    helper-replace) replace_helper; return ;;
    helper-prepare) prepare_update "$2"; return ;;
    helper-update) begin_helper_update "$2"; action=update ;;
    helper-resume)
      read_request
      case $request_id:$request_state in "$2:updating"|"$2:finishing") ;; *) request_id=; return ;; esac
      resuming=yes
      action=start ;;
  esac
  if [ -n "$owner" ] && [ "$action" != ssh ] && [ "$action" != helper ]; then
    recover
    if [ "$helping" = no ]; then
      settle_request
    elif [ "$resuming" = no ]; then
      # What that finished was an earlier update.
      write_request "$request_id" updating "$request_version"
    fi
    # An update refreshes the command itself, last.
    if [ "$action" != update ] && [ "$refresh_tried" = no ]; then retry_refresh; fi
  fi
  inspect_worker
  if [ "$state" != missing ] && [ -z "$id" ]; then
    fail 'Cannot verify ownership of ork-worker. Check for an existing container with that name.'
  fi
  if [ "$action" = ssh ]; then
    configure_ssh "$ssh_request"
    return
  fi
  if [ "$action" = helper ]; then
    configure_helper "$2"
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

  saved_limits=${cpu:-}:${memory:-}:${pids:-}
  if [ "$action" = limits ]; then
    cpu=$2 memory=$3 pids=$4
  elif [ "$action" = defaults ] || [ -z "$owner" ]; then
    cpu=unlimited memory=unlimited pids=unlimited
  fi
  if [ -z "$owner" ]; then
    case $action in update|pair|reset) fail 'Run ork-worker to set up this host first.' ;; esac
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
  if [ "$action" = reset ] || [ -f "$config/reset" ]; then
    if [ ! -f "$config/reset" ] && ! confirm_reset "$reset_answer"; then exit 1; fi
    reset_access
  fi
  if [ "$action" = update ]; then
    update
  elif [ "$saved_limits" != "$cpu:$memory:$pids" ]; then
    ensure_image
    resolved=$digest
    replace_worker no
  else
    launch
  fi
  if [ "$helping" = yes ]; then
    if [ "$resuming" = no ] || { [ "$recovered" = finished ] && [ ! -f "$config/refresh" ]; }; then
      helper_done=yes
    fi
    finish
    end_helper_update
    return
  fi
  if helper_on && ! link_command; then
    say 'The update helper cannot replace the ork-worker command. Run ork-worker helper on to retry.' >&2
  fi
  ensure_helper
  if [ "$action" = pair ]; then pair; else finish; fi
}

main "$@"
WORKER
  chmod 700 "$temp"
  mv -f "$temp" "$bin/ork-worker"
  # This download is newer than a refresh that an earlier update still owed.
  rm -f "$HOME/.config/ork-worker/refresh"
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
