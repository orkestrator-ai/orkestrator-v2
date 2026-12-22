import {
  CONTAINER_ROOT_PATH,
  CONTAINER_TERMINAL_PID_RECORD_COMMAND,
  CONTAINER_TERMINAL_SESSION_ENV,
} from "./scripts.js";

/** Root-only, so nothing the shell runs can add, change or remove a record. */
export const CONTAINER_REMOTE_SHELL_DIR = "/run/orkestrator-remote-shells";

/**
 * What the dropped child runs: the terminal PID record, so the next terminal a
 * new backend starts in the container still ends a shell a crashed one left,
 * then the shell itself.
 */
const SHELL_COMMAND = [
  CONTAINER_TERMINAL_PID_RECORD_COMMAND,
  "exec /bin/bash --noprofile --norc -i",
].join("\n");

/**
 * `perl -e` program that runs (`run`) and ends (`stop`) one remote shell.
 * Arguments: mode, token, uid and, for `run`, the shell command.
 *
 * Finding a shell's processes by their environment misses one that dropped or
 * changed it, and one whose environment cannot be read. So the shell gets a
 * parent that cannot lose them: a root process that is the "child subreaper"
 * of everything below it. A process that detaches, starts a session or drops
 * its environment is re-parented to it, never to PID 1. When it has no child
 * left, nothing the shell started is left, whoever it runs as. The shell drops
 * to its uid first, so it cannot signal its supervisor.
 *
 * `<token>.run` names the supervisor (boot, PID, start time) and is removed
 * only once nothing is left. `<token>.closed` is the stop's fence: the launch
 * writes its record before it looks for the fence and the stop writes the
 * fence before it looks for the record, so in either order no shell runs
 * unseen. The stop therefore succeeds exactly when there is no record of this
 * container boot. If the supervisor was lost (the kernel killed it), the stop
 * ends what still carries the token and reports that it cannot be sure.
 *
 * Perl because the base system always has it (`perl-base`) and it can call
 * `prctl`. It must work in images older than this backend, so it is not baked
 * into the image. As root it runs no other program and reads nothing the
 * shell's user can write, except process status in `/proc`.
 */
export const CONTAINER_REMOTE_SHELL_PROGRAM = String.raw`
use strict; use warnings; use POSIX ();
my ($mode, $token, $uid, $command) = @ARGV;
exit 2 unless defined $token && $token =~ /\A[0-9a-f-]{8,128}\z/ && $uid =~ /\A[1-9][0-9]*\z/;
my $dir = "${CONTAINER_REMOTE_SHELL_DIR}";
my ($record, $fence) = ("$dir/$token.run", "$dir/$token.closed");

sub slurp { open(my $in, "<", $_[0]) or return; local $/; my $text = <$in>; close $in; return $text }
sub put {
  open(my $out, ">", "$_[0].tmp") or return 0;
  return 0 unless (print {$out} $_[1]) && close($out);
  return rename("$_[0].tmp", $_[0]);
}
# State, parent and so on: everything after the parenthesised program name.
sub status { my $text = slurp("/proc/$_[0]/stat") // return; $text =~ s/\A.*\)\s+//s; return split " ", $text }
sub started_at { return (status($_[0]))[19] // "" }
sub boot { my $id = slurp("/proc/sys/kernel/random/boot_id") // ""; $id =~ s/\s+//g; return "$id/" . started_at(1) }
sub pids { opendir(my $proc, "/proc") or return; return grep { /\A[0-9]+\z/ } readdir $proc }
sub pause { select(undef, undef, undef, $_[0]) }

sub become_user {
  my ($name, $gid, $home) = (getpwuid($uid))[0, 2, 7];
  return unless defined $name && $gid;
  my @groups = ($gid);
  while (my @entry = getgrent) { push @groups, $entry[2] if grep { $_ eq $name } split " ", $entry[3] }
  $) = "$gid @groups";
  POSIX::setgid($gid);
  POSIX::setuid($uid);
  return if POSIX::setuid(0) || $< != $uid || $> != $uid || $( !~ /\A$gid\b/ || $) !~ /\A$gid\b/;
  return $home;
}

mkdir $dir, 0700;
my @dir = lstat $dir;
exit 1 unless @dir && -d _ && !-l _ && $dir[4] == 0 && !($dir[2] & 077);

if ($mode eq "stop") {
  put($fence, "") or exit 1;
  for my $old (glob "$dir/*.closed") { unlink $old if $old ne $fence && -M $old > 1 / 24 }
  my $boot = boot();
  for (1 .. 100) {
    my $text = slurp($record);
    exit 0 unless defined $text;
    my ($of, $pid, $at) = split " ", $text;
    if ($of ne $boot) { unlink $record; exit 0 }
    if (started_at($pid) ne $at) {
      # It removes its record as its last act; look once more before giving up.
      exit 0 unless -e $record;
      last;
    }
    kill "TERM", $pid;
    pause(0.1);
  }
  my ($of, $pid, $at) = split " ", slurp($record) // exit 0;
  exit 1 if started_at($pid) eq $at;
  my $child = fork // exit 1;
  if (!$child) {
    # Reading another user's environment needs a capability root lacks here.
    defined become_user() or exit 1;
    for my $round (1 .. 20) {
      for my $other (grep { $_ != $$ } pids()) {
        my $environment = slurp("/proc/$other/environ") // next;
        kill($round > 5 ? "KILL" : "HUP", $other)
          if grep { $_ eq "${CONTAINER_TERMINAL_SESSION_ENV}=$token" } split /\0/, $environment;
      }
      pause(0.1);
    }
    exit 0;
  }
  waitpid($child, 0);
  exit 4;
}

my %prctl = (x86_64 => 157, aarch64 => 167);
my $prctl = $prctl{(POSIX::uname())[4]} // exit 1;
exit 1 unless syscall($prctl, 36, 1, 0, 0, 0) == 0; # PR_SET_CHILD_SUBREAPER
my $stop = 0;
$SIG{$_} = "IGNORE" for qw(INT QUIT TSTP TTIN TTOU PIPE);
$SIG{$_} = sub { $stop = 1 } for qw(TERM HUP);
$SIG{CHLD} = sub { }; # Only to interrupt the pause below.
put($record, boot() . " $$ " . started_at($$)) or exit 1;
if (-e $fence) { unlink $record; exit 1 }
chown $uid, -1, \*STDIN if -t STDIN;
$| = 1;
print "orkestrator-remote-shell-ready $token\n";
my $shell = fork;
if (!defined $shell) { unlink $record; exit 1 }
if (!$shell) {
  $SIG{$_} = "DEFAULT" for qw(INT QUIT TSTP TTIN TTOU PIPE TERM HUP CHLD);
  my $home = become_user() // exit 1;
  # The image's own PATH: this process was started with root's.
  my ($path) = grep { s/\APATH=// } split /\0/, slurp("/proc/1/environ") // "";
  $ENV{PATH} = $path || "/usr/local/bin:${CONTAINER_ROOT_PATH}";
  $ENV{HOME} = $home;
  $ENV{${CONTAINER_TERMINAL_SESSION_ENV}} = $token;
  chdir "/workspace" or chdir $home or exit 1;
  exec { "/bin/bash" } "bash", "--noprofile", "--norc", "-c", $command;
  exit 127;
}
my ($code, $ended, $rounds) = (1, 0, 0);
while (1) {
  my $gone;
  while (($gone = waitpid(-1, POSIX::WNOHANG())) > 0) {
    next if $gone != $shell;
    $code = $? & 127 ? 128 + ($? & 127) : $? >> 8;
    $ended = 1;
  }
  last if $gone < 0 && $!{ECHILD};
  if (!$ended && !$stop) { pause(0.25); next }
  # Only its own children: until it reaps one, that PID cannot be reused.
  # Each one that ends hands its children up, so this reaches all of them.
  my $signal = ++$rounds > 10 ? "KILL" : "HUP";
  for my $child (pids()) {
    my ($state, $parent) = status($child);
    kill($signal, $child), kill("CONT", $child) if defined $parent && $parent == $$ && $state ne "Z";
  }
  pause($rounds > 10 ? 0.02 : 0.1);
}
unlink $record;
exit $code;
`;

/** The command of the `docker exec` that runs one shell under its supervisor. */
export function containerRemoteShellRunArgs(token: string, uid: string): string[] {
  return ["/usr/bin/perl", "-e", CONTAINER_REMOTE_SHELL_PROGRAM, "run", token, uid, SHELL_COMMAND];
}

/** The command of the `docker exec` that ends one shell and reports the proof. */
export function containerRemoteShellStopArgs(token: string, uid: string): string[] {
  return ["/usr/bin/perl", "-e", CONTAINER_REMOTE_SHELL_PROGRAM, "stop", token, uid];
}
