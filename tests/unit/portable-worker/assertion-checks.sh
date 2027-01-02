# shellcheck shell=sh
# Sourced by check.sh, which owns the fixture, after update-helpers.sh.
# shellcheck disable=SC2154 # fixture is its own.

# The interruption checks pass when these find nothing wrong, so show what they find.
# refuses WHY COMMAND...: it must fail and say why.
refuses() {
  why=$1
  shift
  if said=$("$@"); then give_up "accepted although: $why"; fi
  # That failure was wanted, so it does not explain a later one.
  rm -f "$fixture/named"
  case $said in *"FAILED: $why"*) ;; *) give_up "expected '$why', got: $said" ;; esac
}
: >calls

for ids in 'env-a\nenv-b' 'env-b\nenv-a'; do
  printf '%b\n' "$ids" >inner
  environments_run
done
for ids in 'env-a \nenv-b' 'env-a\nenv-b ' ' env-a\nenv-b' 'env-b\t\nenv-a' 'env-b\n\tenv-a' \
  'env-a' 'env-a\nenv-a' 'env-a env-b' 'env-a\nenv-b\n' 'env-a\nenv-b\nenv-c'; do
  printf '%b\n' "$ids" >inner
  refuses 'environments not running' environments_run
done
echo 'ok - only the exact IDs of both environments count as running'

# recorded ROUND...: the record of these rounds, such as 1:back.
recorded() {
  for each in "$@"; do echo "${each%:*} ${each#*:}"; done >"$fixture/record"
}
# Six runs write in any order, and most of them find no call left.
recorded 2:back 1:back 3:back 5:forward 4:forward 6:forward 8:none 7:none 12:none 9:none
every_call record 3
recorded 1:back 2:forward 3:none
every_call record 1
# Three runs that each take every fourth call.
recorded 1:back 2:back 3:back 5:forward 6:forward 7:forward 9:none 10:none 11:none
refuses 'record: call 4 was killed 0 times' every_call record 1
# The first run is missing.
recorded 2:back 3:back 5:forward 6:forward 8:none 9:none
refuses 'record: call 1 was killed 0 times' every_call record 1
recorded 1:back 2:back 2:back 3:forward 4:none
refuses 'record: call 2 was killed 2 times' every_call record 1
# The third run is missing, and is the one that would have found call 3.
recorded 1:back 2:forward 4:none 5:none
refuses 'record: no round tried call 3' every_call record 1
# Calls 1 and 4 only roll back, while the others do both.
recorded 1:back 2:back 3:back 4:back 5:forward 6:forward 7:none
refuses 'record: group 1 of 3 never both finished and rolled back' every_call record 3
recorded 1:back 2:back 3:forward 4:forward 5:forward 6:back 7:forward 8:none
every_call record 3
recorded 1:forward 2:forward 3:none
refuses 'record: group 1 of 1 never both finished and rolled back' every_call record 1
recorded 1:none
refuses 'record: group 1 of 1 never both finished and rolled back' every_call record 1
rm "$fixture/record"
refuses 'record: no record of the rounds' every_call record 1
echo 'ok - every call must be killed once, and each group must finish and roll back'
