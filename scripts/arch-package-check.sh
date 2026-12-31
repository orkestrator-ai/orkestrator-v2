#!/usr/bin/env bash
# Installs one built pacman package on the clean Arch system this runs in, then
# looks for anything the installed app would miss. `arch-package-check.ts` runs
# it as root in a throwaway container. Never run it on a real machine: it
# upgrades the system and installs packages.
#
#   arch-package-check.sh <package file>
#
# ARCH_CHECK_LIBRARIES and ARCH_CHECK_PROGRAMS name what `ldd` cannot show: the
# libraries the app opens while running and the programs it starts.
#
# Exit status: 0 the package is good, 10 the package is at fault, anything else
# means the check itself could not finish and says nothing about the package.
set -uo pipefail
export LC_ALL=C

readonly PACKAGE_AT_FAULT=10
readonly CHECK_UNFINISHED=20

package="$1"
log="$(mktemp)"
problems=0

say() { printf 'arch-package-check: %s\n' "$*"; }
problem() {
  say "FAILED: $*"
  problems=$((problems + 1))
}
unfinished() {
  tail -n 20 "$log"
  say "$*"
  exit "$CHECK_UNFINISHED"
}

# A system that is not current would test against yesterday's package names.
updated=0
for _ in 1 2 3; do
  if pacman -Syu --noconfirm >"$log" 2>&1; then
    updated=1
    break
  fi
  sleep 5
done
[ "$updated" = 1 ] || unfinished "could not update the Arch system from its package repositories"

info="$(bsdtar -xOf "$package" .PKGINFO 2>"$log")" || unfinished "cannot read $package"
name="$(sed -n 's/^pkgname = //p' <<<"$info")"
version="$(sed -n 's/^pkgver = //p' <<<"$info")"
say "checking $name $version"

# pacman -U stops at the first name it cannot find; list them all.
while IFS= read -r dependency; do
  [ -n "$dependency" ] || continue
  pacman -Sp --print-format '%n' "$dependency" >/dev/null 2>&1 ||
    problem "$name depends on \"$dependency\", which is not in the current Arch repositories"
done < <(sed -n 's/^depend = //p' <<<"$info")

installed=0
for _ in 1 2 3; do
  if pacman -U --noconfirm "$package" >"$log" 2>&1; then
    installed=1
    break
  fi
  # Anything but a failed download will fail the same way again.
  grep -qE 'failed retrieving file|failed to retrieve|download library error' "$log" || break
  sleep 5
done
if [ "$installed" = 0 ]; then
  [ "$problems" = 0 ] &&
    grep -qE 'failed retrieving file|failed to retrieve|download library error' "$log" &&
    unfinished "could not download the packages $name depends on"
  tail -n 20 "$log"
  problem "pacman -U cannot install $name $version"
  exit "$PACKAGE_AT_FAULT"
fi
if grep -q 'command failed to execute correctly' "$log"; then
  tail -n 20 "$log"
  problem "the install script of $name $version failed"
fi
say "installed $name $version with pacman -U"

# Bytes 19 and 20 of an ELF file name its machine; 3e00 is x86-64. A package
# may carry binaries for other machines, which are never loaded here.
checked=0
other=0
while IFS= read -r file; do
  [ -f "$file" ] && [ ! -L "$file" ] || continue
  header="$(head -c 20 "$file" | od -An -v -tx1 | tr -d ' \n')"
  [ "${header:0:8}" = 7f454c46 ] || continue
  if [ "${header:36:4}" != 3e00 ]; then
    other=$((other + 1))
    continue
  fi
  checked=$((checked + 1))
  while IFS= read -r line; do
    problem "$file: ${line#"${line%%[![:space:]]*}"}"
  done < <(ldd "$file" 2>&1 | grep 'not found')
done < <(pacman -Qlq "$name")
[ "$checked" -gt 0 ] || problem "$name installed no programs or libraries for this machine"
say "looked up the libraries of $checked files ($other for other machines skipped)"

libraries="$(ldconfig -p)"
for library in ${ARCH_CHECK_LIBRARIES:-}; do
  grep -qF "$library " <<<"$libraries" || problem "the library $library is not installed"
done
for program in ${ARCH_CHECK_PROGRAMS:-}; do
  command -v "$program" >/dev/null || problem "the program $program is not installed"
done

[ "$problems" = 0 ] || exit "$PACKAGE_AT_FAULT"
say "PASSED: $name $version installs and nothing it needs is missing"
