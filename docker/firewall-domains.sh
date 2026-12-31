#!/bin/bash
# Allowlist construction shared by init-firewall.sh and update-firewall.sh.
# Sourced, never executed; both callers run as root.
#
# Refresh contract (docker/image-manifest.ts):
# ORKESTRATOR_CAPABILITY network-refresh=1
#
# The allowed-domains set is always built beside the live one and swapped in,
# so a refresh or an edit never passes through an empty or allow-all set.
# Every resolved address carries a kernel timeout: it is trusted for
# ORK_ADDRESS_LIFETIME after its last successful resolution. A refresh that
# cannot resolve a domain keeps that domain's previous addresses only until
# their recorded expiry, and the kernel drops them then even when no refresh
# runs at all. An address that leaves the set is revoked: its tracked
# connections are deleted, so established flows are re-checked against the new
# set rather than continuing on an old conntrack entry. One the kernel expired
# between refreshes is revoked by the next refresh, which compares against the
# entries recorded when the set was last applied.
#
# Network policy 3 stores address, protocol and port tuples rather than
# addresses: an allowed domain is reachable on TCP 443, or on exactly the port
# its entry names (`host:port` over TCP, `host:port/udp` over UDP), and
# GitHub's ranges on TCP 443 and 22. Earlier policies store addresses, open on
# every port, and are unchanged.

ORK_SET=allowed-domains
ORK_NEXT_SET=allowed-domains-next
ORK_POLICY_DIR=/etc/orkestrator
ORK_DEFAULT_DOMAINS_FILE=/usr/local/lib/orkestrator/default-allowed-domains
# Root-only: /run/orkestrator belongs to node, which must not be able to plant
# a lock, a schedule or a status report here. node cannot create entries in
# /run, so this directory can only have been made by root.
ORK_STATUS_DIR=/run/orkestrator-firewall
ORK_STATUS_FILE="$ORK_STATUS_DIR/firewall.json"
ORK_LOCK_FILE="$ORK_STATUS_DIR/firewall.lock"
ORK_DELAY_FILE="$ORK_STATUS_DIR/refresh-delay"
ORK_FAILURES_FILE="$ORK_STATUS_DIR/refresh-failures"
ORK_STATE_DIR=/var/lib/orkestrator
ORK_ADDRESSES="$ORK_STATE_DIR/domain-addresses"
ORK_GITHUB_ACTIVE="$ORK_STATE_DIR/github-ranges-active"
ORK_GITHUB_SEED=/etc/orkestrator-seed/github-ranges
# Beside the seed: until when the backend asks boots not to fetch the ranges
# (init-firewall.sh). Only an isolated test profile's backend writes it.
ORK_GITHUB_HOLD=/etc/orkestrator-seed/github-ranges-hold
ORK_GITHUB_CACHE="$ORK_STATE_DIR/github-ranges"
# The live set's members when it was last applied. The kernel drops an
# expired address on its own, between refreshes, so the live set alone cannot
# say what left it; this record can.
ORK_ENTRIES="$ORK_STATE_DIR/allowed-entries"

# Gateway lookups must never consult Docker's workload-writable network files.
# Legacy in-container enforcement retains its resolver behavior. What dig said
# about a resolver that gave no answer goes to stderr.
ORK_RESOLV_CONF=/etc/resolv.conf
if [ -d "$ORK_POLICY_DIR/trusted-network" ]; then
    ORK_RESOLV_CONF="$ORK_POLICY_DIR/trusted-network/resolv.conf"
fi
ork_dig() {
    if [ "$ORK_RESOLV_CONF" = /etc/resolv.conf ]; then
        dig "$@"
        return
    fi
    local resolver answer
    while read -r resolver; do
        [ -n "$resolver" ] || continue
        if answer=$(dig -r @"$resolver" "$@"); then
            printf '%s\n' "$answer"
            return 0
        fi
        printf '%s\n' "$answer" >&2
    done < <(awk '$1 == "nameserver" { print $2 }' "$ORK_RESOLV_CONF")
    return 1
}
# Name checks (orkestrator-egress-filter): an egress gateway on network
# policy 3 also checks the name a connection asks for (TLS SNI, HTTP Host)
# and answers DNS only for allowlisted names. The gateway records whether
# they run once, at its first boot (`egress-filter`, `on` unless the backend
# created it with ORKESTRATOR_EGRESS_FILTER=off), so a restart keeps the shape
# the gateway was created with. The daemon's sockets carry ORK_FILTER_MARK,
# which the workload cannot set: only marked packets pass the marked ACCEPT
# rules and escape the redirects.
ORK_FILTER_BIN=/usr/local/bin/orkestrator-egress-filter
ORK_FILTER_RECORD="$ORK_POLICY_DIR/egress-filter"
ORK_FILTER_MARK=0x6f726b
# Ports the daemon listens on in the shared namespace; a workload cannot
# listen on them itself. Inbound connections from outside reach them only if
# the environment publishes them, and the daemon refuses any connection that
# was not redirected.
ORK_FILTER_PROXY_PORT=31443
ORK_FILTER_DNS_PORT=31453
# Addresses the daemon hands out for an allowed name, on that entry's TCP
# ports (orkestrator-egress-filter, "Answer addresses"). Only the daemon
# writes this set, and only while it enforces names: a connection to one of
# its tuples goes to the daemon's name-only port, and the connection that
# leaves carries its own mark. ORK_SET stays what the firewall's own lookups
# returned, and is matched first.
ORK_ANSWER_SET=allowed-answers
ORK_FILTER_NAMED_PORT=31444
ORK_FILTER_NAMED_MARK=0x6f726c
ORK_FILTER_NAMES="$ORK_STATUS_DIR/egress-names"
ORK_FILTER_READY="$ORK_STATUS_DIR/egress-filter.ready"
ORK_FILTER_PID="$ORK_STATUS_DIR/egress-filter.pid"
# Refused connections and queries since this boot (counts only, never a
# name), which the backend reads beside the firewall report; and the marker
# init-firewall.sh holds while its own checks ask for names off the list, so
# they are not counted.
ORK_FILTER_COUNTS="$ORK_STATUS_DIR/egress-refusals.json"
ORK_FILTER_QUIET="$ORK_STATUS_DIR/egress-filter.quiet"

# The name checks' state for this namespace: `enforced` when they run, `off`
# for a gateway created with them switched off, `unavailable` for anything
# else (an in-container firewall, or a policy before 3).
ork_filter_state() {
    local record=""
    if [ ! -d "$ORK_POLICY_DIR/trusted-network" ] || [ ! -f "$ORK_FILTER_RECORD" ] \
        || [ "$(ork_recorded_policy)" != 3 ]; then
        echo unavailable
        return
    fi
    IFS= read -r record < "$ORK_FILTER_RECORD" || true
    if [ "$record" = off ]; then echo off; else echo enforced; fi
}

# Writes the names the daemon allows, one `name protocol:port` per line, for
# a comma-separated policy 3 domain list; the daemon rereads it within a
# second. An optional second list stages DNS-only lookup names during an
# update, preserving the active connection permissions. Runs in a subshell.
ork_write_filter_names() {
    local csv="$1" staged_dns="${2:-}" tmp="$ORK_FILTER_NAMES.tmp.$$"
    mkdir -p "$ORK_STATUS_DIR" || return 1
    (
        ork_split_domains "$csv"
        ork_group_entries
        for domain in "${ORK_DOMAIN_LIST[@]}"; do
            [ "${#domain}" -le 253 ] && [[ "$domain" =~ $ORK_DOMAIN ]] || continue
            while IFS= read -r spec; do
                if [ -n "$spec" ]; then printf '%s %s\n' "$domain" "$spec"; fi
            done <<< "${ORK_DOMAIN_PORTS[$domain]}"
        done
        # During a rebuild, resolve proposed names without removing current
        # names or changing the TCP ports that authorize live connections.
        if [ -n "$staged_dns" ]; then
            ork_split_domains "$staged_dns"
            ork_group_entries
            for domain in "${ORK_DOMAIN_LIST[@]}"; do
                [ "${#domain}" -le 253 ] && [[ "$domain" =~ $ORK_DOMAIN ]] || continue
                printf 'dns %s\n' "$domain"
            done
        fi
        true
    ) > "$tmp" || { rm -f "$tmp"; return 1; }
    chmod 0644 "$tmp" && mv -f "$tmp" "$ORK_FILTER_NAMES"
}

# Whether the daemon's supervisor recorded at start is still that process.
ork_filter_running() {
    local pid=""
    IFS= read -r pid < "$ORK_FILTER_PID" 2>/dev/null || return 1
    [[ "$pid" =~ ^[0-9]+$ ]] || return 1
    tr '\0' ' ' 2>/dev/null < "/proc/$pid/cmdline" | grep -q -- "$ORK_FILTER_BIN"
}

# Readiness belongs to a live worker of the recorded supervisor, not a
# previous worker's stale readiness file.
ork_filter_ready() {
    local supervisor="" worker=""
    IFS= read -r supervisor < "$ORK_FILTER_PID" 2>/dev/null || return 1
    IFS= read -r worker < "$ORK_FILTER_READY" 2>/dev/null || return 1
    [[ "$supervisor" =~ ^[0-9]+$ && "$worker" =~ ^[0-9]+$ ]] || return 1
    awk -v parent="$supervisor" '$1 == "PPid:" { found = ($2 == parent) } END { exit !found }' \
        "/proc/$worker/status" 2>/dev/null
}

# Starts the daemon under its own supervisor, detached from the caller's
# locks, and waits until its worker listens. The redirects send traffic to
# it only once they are installed, so a daemon that never starts leaves the
# namespace closed rather than open.
ork_start_filter() {
    # Reinitialization holds the firewall lock. Reuse the existing supervisor
    # and wait for its worker instead of competing for its listening sockets.
    if ork_filter_running; then
        local retry
        for retry in $(seq 1 100); do
            ork_filter_ready && return 0
            sleep 0.1
        done
        return 1
    fi
    rm -f "$ORK_FILTER_READY"
    # Started from a subshell, so it is not a job of the caller: the caller's
    # `wait` (ork_resolve_all) must never wait for the daemon.
    (
        setsid env -i PATH="$PATH" /usr/bin/perl -- "$ORK_FILTER_BIN" --supervise \
            --names "$ORK_FILTER_NAMES" --resolv "$ORK_RESOLV_CONF" --mark "$ORK_FILTER_MARK" \
            --proxy-port "$ORK_FILTER_PROXY_PORT" --dns-port "$ORK_FILTER_DNS_PORT" \
            --ready "$ORK_FILTER_READY" --counts "$ORK_FILTER_COUNTS" --quiet "$ORK_FILTER_QUIET" \
            --answers "$ORK_ANSWER_SET" --named-port "$ORK_FILTER_NAMED_PORT" \
            --named-mark "$ORK_FILTER_NAMED_MARK" \
            </dev/null >/dev/null 2>&1 8>&- 9>&- &
        printf '%s\n' "$!" > "$ORK_FILTER_PID"
    )
    local attempt
    for attempt in $(seq 1 100); do
        [ -s "$ORK_FILTER_READY" ] && return 0
        sleep 0.1
    done
    return 1
}

ork_host_addresses() {
    if [ -d "$ORK_POLICY_DIR/trusted-network" ]; then
        cat "$ORK_POLICY_DIR/trusted-network/host-addresses"
    else
        getent ahostsv4 host.docker.internal 2>/dev/null | awk '{print $1}'
    fi
}

# Fixed bounds on one application.
ORK_MAX_DOMAINS=256
ORK_MAX_ADDRESSES_PER_DOMAIN=32
ORK_MAX_ENTRIES=32768
ORK_MAX_REVOCATIONS=4096
ORK_RESOLVE_PARALLEL=8
# Six hours: how long an address stays trusted without a successful
# re-resolution of its domain.
ORK_ADDRESS_LIFETIME=21600
# Refresh cadence follows the shortest record TTL, within these bounds; after a
# failure it retries sooner with doubling backoff.
ORK_REFRESH_MIN=300
ORK_REFRESH_MAX=1800
ORK_RETRY_FIRST=60

ORK_IPV4='^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$'
ORK_CIDR='^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}/[0-9]{1,2}$'
ORK_DOMAIN='^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$'
# Policy 3 entry: domain, then an optional port and protocol.
ORK_ENTRY='^([^:/]+)(:([1-9][0-9]{0,4})(/(tcp|udp))?)?$'
ORK_TUPLE='^([^,]+),(tcp|udp):([0-9]+)$'

# Set by ork_use_policy: 1 when the set holds policy 3 tuples.
ORK_TUPLES=0
ORK_DEFAULT_PORT=tcp:443
ORK_GITHUB_PORTS=(tcp:443 tcp:22)

ork_now() { date +%s; }

# The recorded network policy version; a container captured before policy 2
# has no file and runs policy 1.
ork_recorded_policy() {
    local version=""
    if [ -f "$ORK_POLICY_DIR/network-policy" ]; then
        IFS= read -r version < "$ORK_POLICY_DIR/network-policy" || true
    fi
    printf '%s' "${version:-1}"
}

# Selects the set layout for a network policy version.
ork_use_policy() {
    if [ "$1" = 3 ]; then ORK_TUPLES=1; else ORK_TUPLES=0; fi
}

ork_iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }

# The revision of a domain list: the same digest the backend computes over the
# comma-separated list it configured.
ork_domains_revision() {
    printf '%s' "$1" | sha256sum | cut -c1-16
}

# The list a stored value stands for when computing its revision: `none` is
# the empty list.
ork_revision_list() {
    if [ "$1" = "none" ]; then printf ''; else printf '%s' "$1"; fi
}

# The image defaults, comma-separated: the list generated from the backend's
# canonical defaults (scripts/generate-default-allowed-domains.ts). A missing
# file is an empty list, which allows nothing beyond GitHub.
ork_default_domains() {
    [ -r "$ORK_DEFAULT_DOMAINS_FILE" ] || return 0
    awk '{ gsub(/[ \t\r]/, "") } $0 != "" && $0 !~ /^#/' "$ORK_DEFAULT_DOMAINS_FILE" | paste -sd, -
}

# The domains a stored value applies: `none` is nothing beyond GitHub, empty
# is the image defaults.
ork_effective_domains() {
    case "$1" in
        none) printf '' ;;
        '') ork_default_domains ;;
        *) printf '%s' "$1" ;;
    esac
}

ork_create_set() {
    local type=hash:net
    if [ "$ORK_TUPLES" = 1 ]; then type=hash:net,port; fi
    ipset create "$1" "$type" timeout 0 maxelem "$ORK_MAX_ENTRIES"
}

# Members of a set, one per line, without their timeouts.
ork_members() {
    { ipset list "$1" 2>/dev/null || true; } \
        | awk '/^Members:/ { members = 1; next } members && NF { print $1 }' | LC_ALL=C sort -u
}

ork_ranges_fresh_within() {
    local file="$1" max_age="$2" header stamp fetched
    [ -f "$file" ] && [ ! -L "$file" ] || return 1
    IFS= read -r header < "$file" || return 1
    stamp="${header#\# github-ranges }"
    [ "$stamp" != "$header" ] || return 1
    fetched=$(date -d "$stamp" +%s 2>/dev/null) || return 1
    [ $(( $(ork_now) - fetched )) -le "$max_age" ]
}

# Entries are queued and loaded by one `ipset restore` rather than one
# `ipset add` process each (efficiency report D-6): GitHub's ranges alone are
# hundreds of entries, twice over under policy 3. Every queued value has been
# validated against ORK_CIDR, ORK_IPV4 or the entry grammar, so none can carry
# a space or newline into the restore stream. `-exist` keeps `ipset add
# -exist`'s meaning: an entry already present is updated, not an error.
ORK_IPSET_BATCH=""

# Queues one entry for the next ork_flush_entries.
ork_queue_entry() {
    ORK_IPSET_BATCH+="add $1 $2 timeout $3"$'\n'
}

# Loads every queued entry with one `ipset restore`; empty is a no-op.
ork_flush_entries() {
    local batch="$ORK_IPSET_BATCH"
    ORK_IPSET_BATCH=""
    [ -n "$batch" ] || return 0
    printf '%s' "$batch" | ipset -exist restore
}

# Adds a GitHub ranges file to a set (permanently, until the next build).
ork_load_github_ranges() {
    local set="$1" file="$2" cidr spec count=0
    ORK_IPSET_BATCH=""
    while IFS= read -r cidr; do
        case "$cidr" in '#'*|'') continue ;; esac
        if [[ ! "$cidr" =~ $ORK_CIDR ]]; then
            echo "ERROR: Invalid CIDR range in GitHub ranges: $cidr"
            ORK_IPSET_BATCH=""
            return 1
        fi
        # The bootstrap already added api.github.com's own /32, which the
        # published ranges usually repeat verbatim.
        if [ "$ORK_TUPLES" = 1 ]; then
            for spec in "${ORK_GITHUB_PORTS[@]}"; do
                ork_queue_entry "$set" "$cidr,$spec" 0
            done
        else
            ork_queue_entry "$set" "$cidr" 0
        fi
        count=$((count + 1))
    done < "$file"
    [ "$count" -gt 0 ] || { ORK_IPSET_BATCH=""; return 1; }
    ork_flush_entries
}

ork_remember_github_ranges() {
    local file="$1" tmp
    [ "$file" = "$ORK_GITHUB_ACTIVE" ] && return 0
    mkdir -p "$ORK_STATE_DIR"
    tmp="$ORK_GITHUB_ACTIVE.tmp.$$"
    cp "$file" "$tmp" && chmod 0644 "$tmp" && mv -f "$tmp" "$ORK_GITHUB_ACTIVE"
}

# Splits a comma-separated list into ORK_DOMAIN_LIST, dropping blanks.
ork_split_domains() {
    local csv="$1" entry
    local -a raw=()
    ORK_DOMAIN_LIST=()
    IFS=',' read -ra raw <<< "$csv"
    for entry in "${raw[@]}"; do
        entry="${entry//[[:space:]]/}"
        [ -n "$entry" ] && ORK_DOMAIN_LIST+=("$entry")
    done
}

# Policy 3: groups ORK_DOMAIN_LIST's entries by domain, leaving each domain
# once in ORK_DOMAIN_LIST and its protocol:port specs, one per line, in
# ORK_DOMAIN_PORTS. An entry without a port is TCP 443. An entry whose port
# or protocol is malformed is dropped and counted in ORK_INVALID_PORTS.
ork_group_entries() {
    local entry domain port
    local -a domains=()
    declare -gA ORK_DOMAIN_PORTS=()
    ORK_INVALID_PORTS=0
    for entry in "${ORK_DOMAIN_LIST[@]}"; do
        if [[ ! "$entry" =~ $ORK_ENTRY ]] || [ "${BASH_REMATCH[3]:-443}" -gt 65535 ]; then
            ORK_INVALID_PORTS=$((ORK_INVALID_PORTS + 1))
            continue
        fi
        domain="${BASH_REMATCH[1],,}"
        port="${BASH_REMATCH[5]:-tcp}:${BASH_REMATCH[3]:-443}"
        if [ -z "${ORK_DOMAIN_PORTS[$domain]+set}" ]; then
            domains+=("$domain")
            ORK_DOMAIN_PORTS[$domain]=""
        fi
        ORK_DOMAIN_PORTS[$domain]+="$port"$'\n'
    done
    ORK_DOMAIN_LIST=("${domains[@]}")
}

# Queues one address of a domain: the address itself, or under policy 3 one
# tuple per protocol and port the domain's entries name. ork_add_domains
# loads the queue once every domain has been read.
ork_add_address() {
    local set="$1" domain="$2" address="$3" timeout="$4" spec
    if [ "$ORK_TUPLES" != 1 ]; then
        ork_queue_entry "$set" "$address" "$timeout"
        return
    fi
    while IFS= read -r spec; do
        [ -n "$spec" ] || continue
        ork_queue_entry "$set" "$address,$spec" "$timeout"
    done <<< "${ORK_DOMAIN_PORTS[$domain]}"
}

# GitHub ranges cover the built-in TCP ports only. Explicit extra tuples
# must be resolved like any other domain so edits can add and revoke them.
ork_github_covers_entries() {
    local domain="$1" spec
    [[ "$domain" == github.com || "$domain" == *.github.com ]] || return 1
    [ "$ORK_TUPLES" = 1 ] || return 0
    while IFS= read -r spec; do
        case "$spec" in ''|tcp:443|tcp:22) ;; *) return 1 ;; esac
    done <<< "${ORK_DOMAIN_PORTS[$domain]}"
    return 0
}

# Resolves ORK_DOMAIN_LIST with bounded concurrency. Each domain's answer
# lands in "$1/<index>" as "address ttl" lines; an empty or missing file is a
# failure. Invalid names and entries covered by GitHub ranges are skipped.
ork_resolve_all() {
    local dir="$1" index=0 domain running=0
    ORK_INVALID_DOMAINS=0
    for domain in "${ORK_DOMAIN_LIST[@]}"; do
        if ork_github_covers_entries "$domain"; then
            : > "$dir/skip.$index"
        elif [ "${#domain}" -gt 253 ] || [[ ! "$domain" =~ $ORK_DOMAIN ]]; then
            ORK_INVALID_DOMAINS=$((ORK_INVALID_DOMAINS + 1))
            : > "$dir/skip.$index"
        else
            # A failed lookup leaves an empty file; it must not reach the
            # caller's ERR trap from this subshell.
            (
                { ork_dig +time=3 +tries=2 +noall +answer A "$domain" 2>/dev/null || true; } \
                    | awk -v max="$ORK_MAX_ADDRESSES_PER_DOMAIN" '$4 == "A" && n < max { print $5, $2; n++ }' \
                    > "$dir/$index" || true
            ) &
            running=$((running + 1))
            if [ "$running" -ge "$ORK_RESOLVE_PARALLEL" ]; then
                wait -n || true
                running=$((running - 1))
            fi
        fi
        index=$((index + 1))
    done
    wait || true
}

# Fills a set with the configured domains' addresses. A domain keeps the
# unexpired addresses an earlier resolution gave it, whether or not it
# resolves now: a CDN that rotates its answer must not have its open
# connections revoked, and an address stays trusted only until ORK_ADDRESS_LIFETIME
# after the last answer that contained it. Writes the next address record to
# "$ORK_ADDRESSES.next". Sets ORK_RESOLVED_DOMAINS, ORK_UNRESOLVED_DOMAINS,
# ORK_CARRIED_DOMAINS (unresolved domains still using earlier addresses),
# ORK_INVALID_DOMAINS, ORK_MIN_TTL and ORK_EARLIEST_EXPIRY (earliest expiry
# of a carried domain's addresses, 0 when none).
ork_add_domains() {
    local set="$1" csv="$2" now dir index domain address ttl expires remaining kept resolved
    now=$(ork_now)
    ork_split_domains "$csv"
    if [ "${#ORK_DOMAIN_LIST[@]}" -gt "$ORK_MAX_DOMAINS" ]; then
        echo "ERROR: ${#ORK_DOMAIN_LIST[@]} allowed domains exceed the limit of $ORK_MAX_DOMAINS"
        return 1
    fi
    ORK_INVALID_PORTS=0
    if [ "$ORK_TUPLES" = 1 ]; then ork_group_entries; fi
    dir=$(mktemp -d) || return 1
    ork_resolve_all "$dir"
    ORK_INVALID_DOMAINS=$((ORK_INVALID_DOMAINS + ORK_INVALID_PORTS))
    mkdir -p "$ORK_STATE_DIR" || return 1
    : > "$ORK_ADDRESSES.next" || return 1
    ORK_RESOLVED_DOMAINS=0
    ORK_UNRESOLVED_DOMAINS=0
    ORK_CARRIED_DOMAINS=0
    ORK_MIN_TTL=0
    ORK_EARLIEST_EXPIRY=0
    ORK_IPSET_BATCH=""
    index=0
    for domain in "${ORK_DOMAIN_LIST[@]}"; do
        if [ -e "$dir/skip.$index" ]; then
            index=$((index + 1))
            continue
        fi
        resolved=""
        if [ -s "$dir/$index" ]; then
            ORK_RESOLVED_DOMAINS=$((ORK_RESOLVED_DOMAINS + 1))
            expires=$((now + ORK_ADDRESS_LIFETIME))
            while IFS=' ' read -r address ttl; do
                [[ "$address" =~ $ORK_IPV4 ]] || continue
                ork_add_address "$set" "$domain" "$address" "$ORK_ADDRESS_LIFETIME" || return 1
                printf '%s %s %s\n' "$domain" "$address" "$expires" >> "$ORK_ADDRESSES.next"
                resolved="$resolved $address "
                if [[ "$ttl" =~ ^[0-9]+$ ]] && { [ "$ORK_MIN_TTL" -eq 0 ] || [ "$ttl" -lt "$ORK_MIN_TTL" ]; }; then
                    ORK_MIN_TTL="$ttl"
                fi
            done < "$dir/$index"
        else
            echo "WARNING: Failed to resolve $domain"
            ORK_UNRESOLVED_DOMAINS=$((ORK_UNRESOLVED_DOMAINS + 1))
        fi
        # Earlier addresses of this domain, most recently confirmed first,
        # bounded per domain.
        kept=0
        if [ -f "$ORK_ADDRESSES" ]; then
            while IFS=' ' read -r address expires; do
                [ "$kept" -lt "$ORK_MAX_ADDRESSES_PER_DOMAIN" ] || break
                [[ "$address" =~ $ORK_IPV4 && "$expires" =~ ^[0-9]+$ ]] || continue
                case "$resolved" in *" $address "*) continue ;; esac
                remaining=$((expires - now))
                [ "$remaining" -gt 0 ] || continue
                ork_add_address "$set" "$domain" "$address" "$remaining" || return 1
                printf '%s %s %s\n' "$domain" "$address" "$expires" >> "$ORK_ADDRESSES.next"
                kept=$((kept + 1))
                if [ -z "$resolved" ] && { [ "$ORK_EARLIEST_EXPIRY" -eq 0 ] || [ "$expires" -lt "$ORK_EARLIEST_EXPIRY" ]; }; then
                    ORK_EARLIEST_EXPIRY="$expires"
                fi
            done < <(awk -v d="$domain" '$1 == d { print $2, $3 }' "$ORK_ADDRESSES" | sort -k2,2nr)
        fi
        if [ -z "$resolved" ] && [ "$kept" -gt 0 ]; then
            ORK_CARRIED_DOMAINS=$((ORK_CARRIED_DOMAINS + 1))
        fi
        index=$((index + 1))
    done
    rm -rf "$dir"
    ork_flush_entries
}

ork_commit_addresses() {
    # Refresh must persist the exact snapshot used for revocation. An entry
    # that expires afterward still needs to be revoked by the next refresh.
    local entries="$1"
    chmod 0644 "$ORK_ADDRESSES.next"
    mv -f "$ORK_ADDRESSES.next" "$ORK_ADDRESSES"
    printf '%s\n' "$entries" > "$ORK_ENTRIES.next" || return 1
    chmod 0644 "$ORK_ENTRIES.next"
    mv -f "$ORK_ENTRIES.next" "$ORK_ENTRIES"
}

# Entries the live set held when it was last applied, sorted like ork_members.
ork_recorded_entries() {
    [ -f "$ORK_ENTRIES" ] && [ ! -L "$ORK_ENTRIES" ] || return 0
    LC_ALL=C sort -u "$ORK_ENTRIES"
}

# Next refresh delay in seconds.
ork_next_delay() {
    local failures="$1" delay
    if [ "$failures" -gt 0 ]; then
        delay=$((ORK_RETRY_FIRST << (failures - 1 < 5 ? failures - 1 : 5)))
        [ "$delay" -gt "$ORK_REFRESH_MIN" ] && delay="$ORK_REFRESH_MIN"
    else
        delay="$ORK_MIN_TTL"
        [ "$delay" -lt "$ORK_REFRESH_MIN" ] && delay="$ORK_REFRESH_MIN"
        [ "$delay" -gt "$ORK_REFRESH_MAX" ] && delay="$ORK_REFRESH_MAX"
    fi
    echo "$delay"
}

ork_prefix_mask() {
    local bits="$1" mask=$(( (0xffffffff << (32 - $1)) & 0xffffffff ))
    [ "$bits" -eq 0 ] && mask=0
    printf '%d.%d.%d.%d' $((mask >> 24 & 255)) $((mask >> 16 & 255)) $((mask >> 8 & 255)) $((mask & 255))
}

# Deletes tracked connections to entries that left the set; a policy 3 tuple
# revokes only its own protocol and port. Sets ORK_REVOKED_ENTRIES and
# ORK_REVOCATION ("conntrack" or "unavailable").
#
# With name checks an address can also be open because a DNS answer gave it
# (ORK_ANSWER_SET). A connection made that way does not depend on this set, so
# only those redirected to the daemon's port for this set are cut: the reply
# port tells the two apart. The daemon ends a connection whose name left.
ork_revoke() {
    local old="$1" new="$2" entry address count=0
    local -a port=() path=()
    if [ "$(ork_filter_state)" = enforced ]; then path=(--reply-port-src "$ORK_FILTER_PROXY_PORT"); fi
    ORK_REVOKED_ENTRIES=0
    if ! command -v conntrack >/dev/null 2>&1; then
        ORK_REVOCATION=unavailable
        ORK_REVOKED_ENTRIES=$(LC_ALL=C comm -23 <(printf '%s\n' "$old") <(printf '%s\n' "$new") | awk 'NF { n++ } END { print n + 0 }')
        return 0
    fi
    ORK_REVOCATION=conntrack
    while IFS= read -r entry; do
        [ -n "$entry" ] || continue
        [ "$count" -lt "$ORK_MAX_REVOCATIONS" ] || break
        address="$entry"
        port=()
        if [[ "$entry" =~ $ORK_TUPLE ]]; then
            address="${BASH_REMATCH[1]}"
            port=(-p "${BASH_REMATCH[2]}" --dport "${BASH_REMATCH[3]}")
            # UDP is not redirected.
            if [ "${BASH_REMATCH[2]}" = tcp ]; then port+=("${path[@]}"); fi
        fi
        if [[ "$address" =~ $ORK_CIDR ]]; then
            conntrack -D "${port[@]}" -d "${address%/*}" --mask-dst "$(ork_prefix_mask "${address#*/}")" >/dev/null 2>&1 || true
        elif [[ "$address" =~ $ORK_IPV4 ]]; then
            conntrack -D "${port[@]}" -d "$address" >/dev/null 2>&1 || true
        else
            continue
        fi
        count=$((count + 1))
    done < <(LC_ALL=C comm -23 <(printf '%s\n' "$old") <(printf '%s\n' "$new"))
    ORK_REVOKED_ENTRIES="$count"
}

# Merges fields into the status report (a JSON object literal body), keeping
# what the initial application recorded.
ork_merge_status() {
    local patch="$1" tmp="$ORK_STATUS_FILE.tmp.$$"
    mkdir -p "$ORK_STATUS_DIR"
    if [ -f "$ORK_STATUS_FILE" ] && jq -c --argjson patch "{$patch}" '. + $patch' "$ORK_STATUS_FILE" > "$tmp" 2>/dev/null; then
        :
    else
        printf '{%s}\n' "$patch" > "$tmp"
    fi
    chmod 0644 "$tmp"
    mv -f "$tmp" "$ORK_STATUS_FILE"
}

# Rebuilds the allowlist for a domain list and activates it atomically:
# GitHub's ranges and api.github.com, then the domains. On success the old set
# is gone, removed entries are revoked, and the address record is committed.
ork_rebuild_allowlist() {
    local csv="$1" old new
    if ork_ranges_fresh_within "$ORK_GITHUB_SEED" 86400 && [ "$ORK_GITHUB_SEED" -nt "$ORK_GITHUB_ACTIVE" ]; then
        ork_remember_github_ranges "$ORK_GITHUB_SEED"
    fi
    [ -f "$ORK_GITHUB_ACTIVE" ] || { echo "ERROR: no GitHub ranges recorded"; return 1; }
    ipset destroy "$ORK_NEXT_SET" 2>/dev/null || true
    ork_create_set "$ORK_NEXT_SET" || return 1
    # Callers test this function, which suspends errexit inside it, so every
    # step that matters checks its own status.
    if ! ork_load_github_ranges "$ORK_NEXT_SET" "$ORK_GITHUB_ACTIVE" \
        || ! ork_add_domains "$ORK_NEXT_SET" "$csv"; then
        ipset destroy "$ORK_NEXT_SET" 2>/dev/null || true
        return 1
    fi
    # What was allowed: the live set, plus what the kernel has expired from it
    # since it was applied. Those expired entries' connections are still
    # tracked, so they are revoked like any other entry that left.
    old=$( { ork_members "$ORK_SET"; ork_recorded_entries; } | LC_ALL=C sort -u)
    if ! ipset swap "$ORK_NEXT_SET" "$ORK_SET"; then
        ipset destroy "$ORK_NEXT_SET" 2>/dev/null || true
        return 1
    fi
    ipset destroy "$ORK_NEXT_SET" 2>/dev/null || true
    new=$(ork_members "$ORK_SET")
    ork_revoke "$old" "$new"
    ork_commit_addresses "$new" || return 1
}
