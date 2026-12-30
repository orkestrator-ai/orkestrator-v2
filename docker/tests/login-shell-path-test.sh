#!/bin/bash
# Login shells and the image's PATH. Runs inside a container of the image;
# final-image-smoke.sh pipes it in once as each user, and root-boundary-smoke.sh
# again as root after node planted its own shells.
#
#   login-shell-path-test.sh node   every login shell has each folder of PATH,
#                                   which must be the image's own
#   login-shell-path-test.sh root   every login shell has the PATH it had without
#                                   the image's /etc/profile.d file, so none of
#                                   the folders node can write
#
# Start it for root by absolute path (/bin/bash) and with the backend's fixed root
# PATH. This script finds the shells, `sed` and `env` through the PATH it is given,
# and node can write the first folders of the image's.
#
# A failure names the shell and the folder.
set -euo pipefail

user="${1:?usage: login-shell-path-test.sh <node|root>}"
given_path="$PATH"
# What Debian's /etc/profile gives uid 0.
debian_root_path=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

fail() {
    echo "login shell PATH: $*" >&2
    exit 1
}

# The PATH the given login shell ends up with. The marker skips whatever an
# interactive shell prints first.
login_path() {
    "$@" 'printf "\nlogin-path:%s\n" "$PATH"' 2>/dev/null </dev/null | sed -n 's/^login-path://p'
}

check_node() {
    local label="$1" found folder folders
    shift
    found="$(login_path "$@")" || fail "$label did not start"
    IFS=: read -r -a folders <<<"$given_path"
    for folder in "${folders[@]}"; do
        case ":$found:" in
            *":$folder:"*) ;;
            *) fail "$label lost $folder" ;;
        esac
    done
}

check_root() {
    local label="$1" expected="$2" found
    shift 2
    found="$(login_path "$@")" || fail "$label did not start"
    [ "$found" = "$expected" ] || fail "root's $label has PATH $found, not $expected"
}

# The shells by absolute path: some cases below start one with another PATH.
bash_path="$(command -v bash)" sh_path="$(command -v sh)" zsh_path="$(command -v zsh)"
# Sets `shell` to the command for a login such as "bash -lc".
resolve() {
    local name="${1%% *}"
    local path="${name}_path"
    shell=("${!path}" "${1#* }")
}

logins=('bash -lc' 'sh -lc' 'zsh -lc' 'bash -ilc' 'sh -ilc' 'zsh -ilc')
case "$user" in
    node)
        for login in "${logins[@]}"; do
            resolve "$login"
            check_node "$login" "${shell[@]}"
        done
        # A login that starts without the image's environment, as `su -` does.
        for login in "${logins[@]}"; do
            resolve "$login"
            check_node "$login without the image environment" \
                env -i HOME="$HOME" PATH=/usr/bin:/bin "${shell[@]}"
        done
        ;;
    root)
        # With the PATH the backend gives root, and with another one of root-owned
        # folders, which shows that zsh keeps what it inherits.
        for inherited in "$given_path" /usr/local/bin:/usr/bin:/bin; do
            for login in "${logins[@]}"; do
                resolve "$login"
                # zsh does not read /etc/profile: it keeps what it inherits.
                expected="$debian_root_path"
                [ "${login%% *}" = zsh ] && expected="$inherited"
                check_root "$login" "$expected" env PATH="$inherited" "${shell[@]}"
            done
        done
        # Without the image environment, zsh gets none of its folders either.
        check_root 'zsh -lc without the image environment' /usr/bin:/bin \
            env -i HOME=/root PATH=/usr/bin:/bin "$zsh_path" -lc
        ;;
    *) fail "unknown user $user" ;;
esac

echo "ok   login shell PATH ($user)"
