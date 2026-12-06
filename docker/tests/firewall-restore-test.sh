#!/bin/bash
# The firewall loads its allowlist with one `ipset restore` per pass
# (efficiency report D-6). This proves the batched loaders build exactly the
# set the earlier per-entry `ipset add -exist` loops built, under policy 2
# (addresses) and policy 3 (address, protocol and port tuples), by comparing
# `ipset save` output. It also prints how long each way took for GitHub-sized
# range lists.
#
# Runs inside the image as root with NET_ADMIN, in a container that has its
# own network namespace (final-image-smoke.sh starts it with --network none),
# so the sets it creates exist only there:
#
#   docker run --rm -i --network none --cap-add NET_ADMIN --user root \
#       --entrypoint bash <image> -s < docker/tests/firewall-restore-test.sh
set -euo pipefail
# shellcheck source=../firewall-domains.sh
source /usr/local/lib/orkestrator/firewall-domains.sh

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

ranges=$(mktemp)
trap 'rm -f "$ranges"' EXIT
{
    echo "# github-ranges $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    for index in $(seq 0 299); do
        echo "10.$((index / 200)).$((index % 200)).0/24"
    done
    # A repeat, as the published ranges repeat api.github.com's own /32.
    echo "203.0.113.7/32"
    echo "203.0.113.7/32"
} >"$ranges"

# The set with its name and the ticking timeouts removed, sorted.
normalized() {
    # `initval` is the kernel's random hash seed, different for every set.
    ipset save "$1" \
        | sed -E "s/^(create|add) $1 /\\1 SET /; s/ timeout [0-9]+//g; s/ initval 0x[0-9a-f]+//" \
        | LC_ALL=C sort
}

millis() { date +%s%3N; }

for policy in 2 3; do
    ork_use_policy "$policy"
    declare -gA ORK_DOMAIN_PORTS=([a.example]=$'tcp:443\ntcp:8080\nudp:3478\n')
    ipset destroy ork-ref 2>/dev/null || true
    ipset destroy ork-new 2>/dev/null || true
    ork_create_set ork-ref
    ork_create_set ork-new

    # The earlier loaders: one `ipset add` process per entry.
    started=$(millis)
    while IFS= read -r cidr; do
        case "$cidr" in '#'* | '') continue ;; esac
        if [ "$ORK_TUPLES" = 1 ]; then
            for spec in "${ORK_GITHUB_PORTS[@]}"; do
                ipset add -exist ork-ref "$cidr,$spec" timeout 0
            done
        else
            ipset add -exist ork-ref "$cidr" timeout 0
        fi
    done <"$ranges"
    per_entry=$(($(millis) - started))
    for address in 192.0.2.10 192.0.2.11; do
        if [ "$ORK_TUPLES" = 1 ]; then
            while IFS= read -r spec; do
                [ -n "$spec" ] || continue
                ipset add -exist ork-ref "$address,$spec" timeout 3600
            done <<<"${ORK_DOMAIN_PORTS[a.example]}"
        else
            ipset add -exist ork-ref "$address" timeout 3600
        fi
    done

    # The batched loaders.
    started=$(millis)
    ork_load_github_ranges ork-new "$ranges" || fail "policy $policy: batched ranges load failed"
    batched=$(($(millis) - started))
    ORK_IPSET_BATCH=""
    for address in 192.0.2.10 192.0.2.11; do
        ork_add_address ork-new a.example "$address" 3600
    done
    ork_flush_entries || fail "policy $policy: batched address load failed"

    if ! diff <(normalized ork-ref) <(normalized ork-new) >/dev/null; then
        diff <(normalized ork-ref) <(normalized ork-new) | head -20 >&2 || true
        fail "policy $policy: ipset restore built a different set than per-entry adds"
    fi
    entries=$(normalized ork-new | grep -c '^add ' || true)
    echo "ok   policy $policy: same $entries-entry set; ranges load per-entry ${per_entry} ms, restore ${batched} ms"
    ipset destroy ork-ref
    ipset destroy ork-new
done

# An invalid range still refuses the whole file and leaves nothing queued.
ork_use_policy 3
ork_create_set ork-bad
printf '# github-ranges x\n10.0.0.0/24\nnot-a-range\n' >"$ranges"
if ork_load_github_ranges ork-bad "$ranges" >/dev/null; then
    fail "an invalid range was accepted"
fi
[ -z "$ORK_IPSET_BATCH" ] || fail "an invalid range left entries queued"
[ "$(normalized ork-bad | grep -c '^add ' || true)" = 0 ] || fail "an invalid range loaded entries"
ipset destroy ork-bad
echo "ok   an invalid range refuses the file"
