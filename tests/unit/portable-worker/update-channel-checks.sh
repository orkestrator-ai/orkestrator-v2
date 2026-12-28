# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # bun, command and repo are its own.

# Which release each update channel installs, and where the channel is read.
# channel, current release, expected image and backend
while IFS=' ' read -r channel from number to <&3; do
  installed "$from"
  echo "$channel" >channel
  publish latest 2 '2.42.9 full'
  publish beta 3 '2.43.1-beta full'
  publish release 4 '2.44.0-alpha.1 full'
  "$command" update >output 2>&1 || abort "update on $channel from $from"
  on_release "$number" "$to"
  kept_access
  settled
done 3<<'CASES'
stable 2.42.0 2 2.42.9
stable 2.43.0-beta 1 2.43.0-beta
stable 2.43.0 1 2.43.0
beta 2.42.0 3 2.43.1-beta
beta 2.43.1 1 2.43.1
beta 2.43.10-beta 1 2.43.10-beta
beta 2.44.0-alpha 1 2.44.0-alpha
unstable 2.43.1-beta 4 2.44.0-alpha.1
unstable 2.44.0-alpha.1 4 2.44.0-alpha.1
unstable 2.44.0-beta 1 2.44.0-beta
CASES
# Beta takes a newer stable release.
installed 2.43.0-beta
echo beta >channel
publish beta 2 '2.43.1 full'
"$command" update >output 2>&1
on_release 2 2.43.1
# A beta tag that a failed promotion left behind does not hold Beta back, and
# neither does the order of the tags.
for newest in beta release latest; do
  installed 2.42.0-beta
  echo beta >channel
  publish beta 2 '2.43.0-beta full'
  publish release 3 '2.43.1-beta full'
  publish latest 4 '2.42.9 full'
  case $newest in
    beta) publish beta 5 '2.43.2-beta full' ;;
    release) publish release 5 '2.43.2-beta full' ;;
    latest) publish latest 5 '2.43.2 full' ;;
  esac
  "$command" update >output 2>&1
  on_release 5 "$(sed 's/ full//' "r.$(printf '%064d' 5)")"
  has output "Newest worker release for this channel: $(cat backend) "
  settled
done
# Without a beta tag, an alpha in the general tag is skipped.
installed 2.42.0-beta
echo beta >channel
touch none.beta
publish release 4 '2.44.0-alpha.1 full'
publish latest 2 '2.42.9 full'
"$command" update >output 2>&1
has output 'Skipping 2.44.0-alpha.1, which this update channel does not accept.'
on_release 2 2.42.9
echo 'ok - each channel installs only what it accepts and nothing is downgraded'

installed 2.42.0
touch nochannel
publish latest 2 '2.42.9 full'
publish beta 3 '2.43.1-beta full'
publish release 4 '2.44.0-alpha.1 full'
"$command" update >output 2>&1
has output "Could not read this machine's update channel. Checking Stable releases only."
lacks calls 'worker:beta'
lacks calls 'worker:release'
on_release 2 2.42.9
safe
rm nochannel
echo 'nightly secret-canary' >channel
"$command" update >output 2>&1
has output 'Checking Stable releases only.'
safe
echo 'ok - an unreadable channel falls back to Stable and says so'

# The launcher's real query against a real store. The installed release is an
# alpha, and must not stand in for a choice that was never saved.
query=$(sed -n "/^channel_query='/,/^'/p" "$command" | sed '1d;$d')
mkdir -p worker/backend/releases/2.44.0-alpha.1
ln -s releases/2.44.0-alpha.1 worker/backend/current
while IFS='|' read -r document answer <&3; do
  rm -f worker/orkestrator.sqlite
  # shellcheck disable=SC2016
  DOCUMENT=$document "$bun" --no-env-file -e '
    const { Database } = require("bun:sqlite");
    const db = new Database(process.env.HOME + "/worker/orkestrator.sqlite");
    db.run("CREATE TABLE stores (name TEXT PRIMARY KEY, document TEXT)");
    if (process.env.DOCUMENT) db.run("INSERT INTO stores VALUES (?, ?)", ["host-maintenance", process.env.DOCUMENT]);
  '
  value=$("$bun" --no-env-file -e "$query" 2>/dev/null) || value=unreadable
  [ "$value" = "$answer" ] || abort "channel $value, not $answer, from $document"
done 3<<'CASES'
{"updateChannel":"beta"}|beta
{"updateChannel":"stable"}|stable
{"updateChannel":"unstable"}|unstable
{"updateChannel":null}|unreadable
{"updateChannel":"nightly"}|unreadable
{}|unreadable
|unreadable
CASES
rm -r worker
echo 'ok - a channel that was never saved reads as unknown, not as the installed prerelease'
