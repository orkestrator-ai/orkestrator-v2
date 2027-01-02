#!/usr/bin/env bash
# Installs one built pacman package on the clean Arch system this runs in, then
# looks for anything the installed app would miss, its package-type file
# included. `arch-package-check.ts` runs it as root in a throwaway container.
# Never run it on a real machine: it upgrades the system and installs packages.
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
# The first thing the check could not look at. A check with a gap never passes.
gap=""

say() { printf 'arch-package-check: %s\n' "$*"; }
problem() {
  say "FAILED: $*"
  problems=$((problems + 1))
}
incomplete() {
  say "INCOMPLETE: $*"
  gap="${gap:-$*}"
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
static=0
files="$(pacman -Qlq "$name" 2>&1)" || incomplete "could not list the files of $name"
while IFS= read -r file; do
  [ -f "$file" ] && [ ! -L "$file" ] || continue
  if ! header="$(head -c 20 "$file" 2>/dev/null | od -An -v -tx1 | tr -d ' \n')"; then
    incomplete "could not read $file"
    continue
  fi
  [ "${header:0:8}" = 7f454c46 ] || continue
  if [ "${header:36:4}" != 3e00 ]; then
    other=$((other + 1))
    continue
  fi
  linked="$(ldd "$file" 2>&1)"
  status=$?
  if grep -q 'not found' <<<"$linked"; then
    while IFS= read -r line; do
      problem "$file: ${line#"${line%%[![:space:]]*}"}"
    done < <(grep 'not found' <<<"$linked")
  elif [ "$status" != 0 ]; then
    # ldd fails on a static program too, and says so; it has no libraries.
    if grep -q 'not a dynamic executable' <<<"$linked"; then
      static=$((static + 1))
    else
      incomplete "could not look up the libraries of $file: $(tail -n 1 <<<"$linked")"
    fi
    continue
  fi
  checked=$((checked + 1))
done <<<"$files"
[ "$checked" -gt 0 ] || [ -n "$gap" ] ||
  problem "$name installed no programs or libraries for this machine"
say "looked up the libraries of $checked files (skipped: $other for other machines, $static static)"

# The app knows from this file that it may restart itself when asked
# (apps/desktop/electron/pacman-install.ts).
marker="$(grep -m 1 '/resources/package-type$' <<<"$files")"
if [ -n "$marker" ]; then
  [ "$(cat "$marker" 2>&1)" = pacman ] || problem "$marker does not say \"pacman\""
elif [ -z "$gap" ]; then
  problem "$name has no resources/package-type file, so the app cannot restart itself when asked"
fi

if libraries="$(ldconfig -p)"; then
  for library in ${ARCH_CHECK_LIBRARIES:-}; do
    grep -qF "$library " <<<"$libraries" || problem "the library $library is not installed"
  done
else
  incomplete "could not list the libraries of the system"
fi
for program in ${ARCH_CHECK_PROGRAMS:-}; do
  command -v "$program" >/dev/null || problem "the program $program is not installed"
done

[ "$problems" = 0 ] || exit "$PACKAGE_AT_FAULT"
if [ -n "$gap" ]; then
  say "$gap"
  exit "$CHECK_UNFINISHED"
fi
say "PASSED: $name $version installs and nothing it needs is missing"
