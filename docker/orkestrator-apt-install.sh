#!/bin/bash
# ORKESTRATOR_CAPABILITY apt-packages=1
#
# Installs the Debian packages a project declares in orkestrator-ai.json's
# "aptPackages" field, as root, without running any of the project's own
# commands as root (#2220). node reaches it only through its sudoers
# grant; workspace-setup.sh passes each declared name as one argument.
#
#   sudo /usr/local/bin/orkestrator-apt-install <package>...
#
# Root, not the caller, enforces every rule:
# - each argument is a Debian package name (^[a-z0-9][a-z0-9+.-]+$, at most
#   APT_NAME_MAX characters), at most APT_PACKAGES_MAX of them, and names a
#   real package in the image's configured archive exactly. apt-get would
#   otherwise read a name as a regular expression (`sud.`), strip a `+` or `-`
#   modifier (`sudo+`, `hello-` removes hello) or pick a provider of a virtual
#   package;
# - no requested package, and nothing the install would bring in, is on
#   APT_PACKAGE_DENYLIST, and the install removes nothing. One install runs
#   at a time (an exclusive lock in root's home, held from apt-get update to
#   the end), so the plan checked is the plan installed, and the real install
#   also runs with --no-remove;
# - a restricted container installs only when its firewall is held by an
#   egress gateway (recorded egress `gateway`, verified at boot), so a
#   maintainer script running as root cannot change the rules.
#
# The archive is Debian's own, signed by the keyring the image ships; the
# sources are HTTPS (docker/Dockerfile). Maintainer scripts still run as root:
# they are Debian's code, not the project's.
#
# Exit status, which workspace-setup.sh turns into a setup failure reason:
#   0 installed (or already installed)   2 usage
#   3 refused (name, count, denylist, dependency or removal)
#   4 this runtime may not install under Restricted
#   5 the archive could not be reached   6 apt-get failed (or another
#     install held the lock too long)
set -euo pipefail
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 022

APT_PACKAGES_MAX=32
# Root-only: node cannot create, replace or hold it.
LOCK_FILE=/root/.orkestrator-apt-install.lock
LOCK_WAIT_SECONDS=900
APT_NAME_MAX=100
# Seconds before each further archive attempt behind a gateway.
APT_ARCHIVE_RETRY_DELAYS=(5 15 30)
# Packages that change the container boundary: privilege grants, the
# firewall, and remote login. Keep in step with APT_PACKAGE_DENYLIST in
# packages/protocol/src/apt-packages.ts (tests/unit/apt-packages-installer.test.ts).
APT_PACKAGE_DENYLIST="sudo sudo-ldap sudo-rs doas opendoas pkexec polkitd policykit-1 iptables iptables-persistent netfilter-persistent nftables ufw firewalld arptables ebtables ipset conntrack openssh-server dropbear dropbear-bin tinysshd telnetd inetutils-telnetd openbsd-inetd xinetd"

refuse() {
    echo "orkestrator-apt-install: $*" >&2
    exit 3
}

denied() {
    case " $APT_PACKAGE_DENYLIST " in
        *" $1 "*) return 0 ;;
    esac
    return 1
}

if [ "$#" -eq 0 ]; then
    echo "usage: orkestrator-apt-install <package>..." >&2
    exit 2
fi
if [ "$#" -gt "$APT_PACKAGES_MAX" ]; then
    refuse "$# packages requested; at most $APT_PACKAGES_MAX are allowed"
fi

declare -a packages=()
for name in "$@"; do
    if [ "${#name}" -gt "$APT_NAME_MAX" ] || ! [[ "$name" =~ ^[a-z0-9][a-z0-9+.-]+$ ]]; then
        refuse "\"${name:0:$APT_NAME_MAX}\" is not a Debian package name"
    fi
    if denied "$name"; then
        refuse "$name is not allowed: it could change the container's protections"
    fi
    seen=0
    # The `+` form expands an empty array to nothing under `set -u` in every
    # bash; bash before 4.4 (macOS /bin/bash 3.2) calls the plain form unbound.
    for existing in ${packages[@]+"${packages[@]}"}; do
        [ "$existing" = "$name" ] && seen=1
    done
    [ "$seen" = 1 ] || packages+=("$name")
done

# Nothing to do when every package is already installed: no network, no
# maintainer script, and no runtime check, so a list naming tools the image
# already has (git, curl) works everywhere.
missing=0
for name in "${packages[@]}"; do
    status=$(dpkg-query -W -f='${db:Status-Abbrev}' -- "$name" 2>/dev/null || true)
    case "$status" in
        ii*) ;;
        *) missing=1 ;;
    esac
done
if [ "$missing" = 0 ]; then
    echo "Already installed: ${packages[*]}"
    exit 0
fi

# Only root-owned records decide the runtime (network-policy-entrypoint.sh
# writes them before privileges drop).
network_mode=""
IFS= read -r network_mode 2>/dev/null < /etc/orkestrator/network-mode || true
case "$network_mode" in
    full) ;;
    restricted)
        egress=container
        firewall_boot=""
        if [ -f /etc/orkestrator/egress ]; then IFS= read -r egress < /etc/orkestrator/egress || true; fi
        IFS= read -r firewall_boot 2>/dev/null < /run/orkestrator-network/firewall-boot || true
        if [ "$egress" != gateway ] || [ "$firewall_boot" != gateway ]; then
            echo "orkestrator-apt-install: this container's firewall runs inside it, so a package's install scripts could change it; packages install only in containers with an egress gateway or full network access" >&2
            exit 4
        fi
        ;;
    *)
        echo "orkestrator-apt-install: this container has no recorded network policy" >&2
        exit 4
        ;;
esac

# One install at a time, from apt-get update to the end. Without it two calls
# could both pass the checks below against the same state, and the second
# real install could then remove what the first installed. (The already-
# installed check above needs no lock: no install removes anything.)
if ! exec 9>>"$LOCK_FILE"; then
    echo "orkestrator-apt-install: cannot open its lock file" >&2
    exit 6
fi
if ! flock -w "$LOCK_WAIT_SECONDS" 9; then
    echo "orkestrator-apt-install: another package install is still running" >&2
    exit 6
fi

# A private temporary directory for apt and the maintainer scripts, and an
# environment with nothing from the caller. Nothing apt starts inherits the
# lock, so it is released when this script ends.
work=$(mktemp -d /root/.orkestrator-apt.XXXXXX)
trap 'rm -rf "$work"' EXIT
run_apt() {
    env -i PATH="$PATH" HOME=/root TMPDIR="$work" LANG=C.UTF-8 DEBIAN_FRONTEND=noninteractive \
        "$@" 9>&-
}
APT_OPTIONS=(-o Acquire::Retries=2 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o DPkg::Lock::Timeout=120)

# deb.debian.org is on a CDN whose addresses rotate. A gateway with name checks
# opens the ones its DNS answers hand out. One without them (switched off)
# holds only those it resolved itself: another is rejected at once, and apt's
# own retries reuse it. A later run looks the name up again, so wait past the
# record's short TTL.
retry_archive() {
    local delay
    if run_apt apt-get "${APT_OPTIONS[@]}" "$@"; then return 0; fi
    if [ "$network_mode" = restricted ]; then
        for delay in "${APT_ARCHIVE_RETRY_DELAYS[@]}"; do
            echo "Debian's archive could not be reached; trying again in ${delay}s"
            sleep "$delay"
            if run_apt apt-get "${APT_OPTIONS[@]}" "$@"; then return 0; fi
        done
    fi
    return 1
}

echo "Updating the package lists from Debian's archive"
if ! retry_archive -q --error-on=any update; then
    echo "orkestrator-apt-install: Debian's archive could not be reached (deb.debian.org)" >&2
    exit 5
fi

# Exact real package names only (virtual names and patterns are refused).
for name in "${packages[@]}"; do
    known=$(run_apt apt-cache pkgnames -- "$name" 2>/dev/null || true)
    if ! grep -qxF -- "$name" <<< "$known"; then
        refuse "$name is not a package in Debian's archive"
    fi
done

# Everything the install would do, before it does anything.
if ! plan=$(run_apt apt-get "${APT_OPTIONS[@]}" install -s -y --no-install-recommends -- "${packages[@]}" 2>&1); then
    printf '%s\n' "$plan" >&2
    echo "orkestrator-apt-install: apt-get could not plan the install" >&2
    exit 6
fi
while read -r action name _; do
    case "$action" in
        Inst)
            if denied "$name"; then
                refuse "the install would bring in $name, which is not allowed: it could change the container's protections"
            fi
            ;;
        Remv)
            refuse "the install would remove $name; installs never remove packages"
            ;;
    esac
done <<< "$plan"

echo "Installing: ${packages[*]}"
# --no-remove: the plan above removes nothing, and the lock keeps it the plan,
# but the install itself refuses a removal too.
install_options=(install -y -q --no-install-recommends --no-remove)
if [ "$network_mode" = restricted ]; then
    # Repeat only the archive access. Once dpkg starts, a retry could run
    # maintainer scripts again after a partial installation.
    if ! retry_archive "${install_options[@]}" --download-only -- "${packages[@]}"; then
        echo "orkestrator-apt-install: apt-get could not download the packages" >&2
        exit 6
    fi
    install_options+=(--no-download)
fi
if ! run_apt apt-get "${APT_OPTIONS[@]}" "${install_options[@]}" \
    -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -- "${packages[@]}"; then
    echo "orkestrator-apt-install: apt-get install failed" >&2
    exit 6
fi
run_apt apt-get clean || true
echo "Installed: ${packages[*]}"
