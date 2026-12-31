/**
 * The addresses the egress gateway's name-check daemon opens from its own DNS
 * answers (docker/orkestrator-egress-filter.pl, "Answer addresses"): which
 * records count, which addresses never do, the ports and lifetime they get, the
 * bounds on the set, and what a connection to one of them must prove. The
 * daemon is loaded as a library and `ipset` is a script that records its input
 * and keeps the set's members, as the kernel would;
 * apps/backend/tests/container-live-egress-filter.test.ts runs the real thing.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { read } from "./firewall-test-support";

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ork-egress-answers-"));
  writeFileSync(join(dir, "ipset"), IPSET);
  chmodSync(join(dir, "ipset"), 0o755);
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/**
 * `<ipset>.set` holds the members between calls. With `<ipset>.fail` a call
 * applies that many of its lines and then fails; with `<ipset>.hang` it never
 * reads its input.
 */
const IPSET = `#!/usr/bin/env perl
use strict;
if (-e "$0.hang") { sleep 60; exit 1; }
my @lines = <STDIN>;
open(my $log, '>>', "$0.log") or die; print {$log} @lines; close $log;
my $limit = @lines;
if (open(my $fail, '<', "$0.fail")) { $limit = <$fail> // 0; close $fail; }
my %set;
if (open(my $old, '<', "$0.set")) { chomp(my @members = <$old>); @set{@members} = (); close $old; }
for my $line (@lines) {
  last if $limit-- <= 0;
  my ($command, undef, $tuple) = split ' ', $line;
  if ($command eq 'flush') { %set = (); } elsif ($command eq 'del') { delete $set{$tuple}; } else { $set{$tuple} = 1; }
}
open(my $new, '>', "$0.set") or die; print {$new} map { "$_\\n" } keys %set; close $new;
exit(-e "$0.fail" ? 1 : 0);
`;

const NAMES = [
  "cdn.test tcp:443",
  "cdn.test tcp:8443",
  "cdn.test udp:443",
  "cdn.test tcp:53",
  "other.test tcp:443",
  "quic.test udp:443",
  "dns staged.test",
  "",
].join("\n");

/**
 * Runs `code` in the daemon's own scope. `answer(name, [[owner, type, data]...])`
 * builds a reply, `admit(...)` passes one on, `applied()` returns and clears
 * what `ipset` was given, `kernel()` the set's members, `fail(n)` makes it apply
 * `n` lines and fail until `works()`, and `$clock` is the time in seconds.
 * `prelude` runs before the daemon is compiled, to replace a built-in.
 */
function daemon(code: string, prelude = ""): string {
  for (const file of ["log", "fail", "hang", "set"]) {
    rmSync(join(dir, `ipset.${file}`), { force: true });
  }
  writeFileSync(join(dir, "names"), NAMES);
  const source = read("docker/orkestrator-egress-filter.pl").replace("main() unless caller;", "");
  const harness = `
    our $clock = 1000;
    { no warnings 'redefine'; *main::monotonic = sub { return $clock; }; }
    $opt{names} = '${join(dir, "names")}'; $opt{answers} = 'allowed-answers';
    $opt{ipset} = '${join(dir, "ipset")}';
    $SIG{PIPE} = 'IGNORE';
    $networks_known = 1;
    load_names();
    sub wire { return join('', map { pack('C/a', $_) } split(/[.]/, $_[0])) . "\\0"; }
    sub answer {
      my ($name, $records, %with) = @_;
      my $message = pack('n6', 1, $with{flags} // 0x8180, 1, $with{count} // scalar(@$records), 0, 0)
        . wire($name) . pack('n n', $with{type} // 1, 1);
      my $end = length $message;
      for my $record (@$records) {
        my ($owner, $type, $data, $ttl) = @$record;
        $data = $type == 1 ? inet_aton($data) : $type == 5 ? wire($data) : $data;
        $message .= (ref $owner ? $$owner : wire($owner)) . pack('n n N n', $type, 1, $ttl // 60, length $data) . $data;
      }
      return ($message, $end);
    }
    sub admit { my ($name, @rest) = @_; admit_answer($name, answer($name, @rest)); }
    sub found { return join(' ', map { inet_ntoa($_->[0]) } answer_addresses(answer(@_))); }
    sub applied {
      open(my $log, '<', "$opt{ipset}.log") or return '';
      local $/; my $text = <$log>; close $log; unlink "$opt{ipset}.log"; return $text;
    }
    sub names { open(my $f, '>', "$opt{names}.new"); print {$f} @_; close $f; rename "$opt{names}.new", $opt{names}; }
    sub kernel {
      open(my $set, '<', "$opt{ipset}.set") or return '';
      chomp(my @members = <$set>); return join(' ', sort @members);
    }
    sub fail { open(my $f, '>', "$opt{ipset}.fail"); print {$f} $_[0]; close $f; }
    sub works { unlink "$opt{ipset}.fail"; }
    # A redirected connection: the daemon's record of it, the client's end and
    # the server's.
    sub connection {
      my ($port, $named_only, $tuple) = @_;
      socketpair(my $client, my $peer, PF_UNIX, SOCK_STREAM, 0) or die $!;
      socketpair(my $upstream, my $origin, PF_UNIX, SOCK_STREAM, 0) or die $!;
      nonblocking($_) for $client, $upstream, $peer, $origin;
      my $c = { kind => 'proxy', client => $client, upstream => $upstream, port => $port,
        tuple => $tuple, named_only => $named_only, connecting => 0, classified => 0, peek => '',
        to_upstream => '', to_client => '', created => time, first_byte => 0 };
      $connections{fileno($client)} = $connections{fileno($upstream)} = $c; $connection_count++;
      update_masks($c);
      return ($c, $peer, $origin);
    }
  `;
  const file = join(dir, "daemon.pl");
  writeFileSync(file, `${prelude}\n${source}\n${harness}\n${code}`);
  // The limit ends a daemon that waits for something forever.
  const result = Bun.spawnSync({
    cmd: ["perl", file],
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(`perl ended with ${result.exitCode}: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
}

const ROUTE_HEADER =
  "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT";
const ON_LINK = "eth0\t0000000B\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0";

/** `$c`, a DNS-over-TCP client whose `$reply` for other.test has just arrived. */
const TCP_ANSWER = `
  my ($reply, $end) = answer('other.test', [['other.test', 1, '8.8.8.8']]);
  my $asked = pack('n6', 1, 0x0100, 1, 0, 0, 0) . substr($reply, 12, $end - 12);
  socketpair(my $client, my $reader, PF_UNIX, SOCK_STREAM, 0) or die $!;
  socketpair(my $upstream, my $resolver, PF_UNIX, SOCK_STREAM, 0) or die $!;
  my $c = { kind => 'dns', client => $client, upstream => $upstream, inbound => '', to_client => '',
    to_upstream => '', connecting => 0, answer => '', attempt => 1, resolvers => ['127.0.0.1'],
    deadline => time + 10,
    query => { name => 'other.test', message => $asked, flags => 0x0100, question_end => $end } };
  syswrite($resolver, pack('n', length $reply) . $reply);
`;

describe("the addresses an answer gives a name", () => {
  test("its own records and those behind its aliases, in any order, and no other owner's", () => {
    expect(
      daemon(`
      print found('cdn.test', [['CDN.test', 1, '8.8.8.8'], ['cdn.test', 1, '8.8.4.4']]), "\\n";
      print found('cdn.test', [['edge.test', 1, '8.8.8.8'], ['b.test', 5, 'edge.test'], ['cdn.test', 5, 'b.test']]), "\\n";
      print found('cdn.test', [[\\"\\xc0\\x0c", 1, '8.8.8.8']]), "\\n";
      print found('cdn.test', [['cdn.test', 1, '8.8.8.8'], ['evil.test', 1, '9.9.9.9'], ['cdn.test', 16, 'x']]), "\\n";
      print found('cdn.test', [['cdn.test', 5, 'b.test'], ['b.test', 5, 'cdn.test']]), "|\\n";`),
    ).toBe("8.8.8.8 8.8.4.4\n8.8.8.8\n8.8.8.8\n8.8.8.8\n|\n");
  });

  test("nothing from an error, another question type or a malformed message", () => {
    expect(
      daemon(`
      my $good = [['cdn.test', 1, '8.8.8.8']];
      print join('|',
        found('cdn.test', $good, flags => 0x8183),
        found('cdn.test', $good, type => 28),
        found('cdn.test', $good, count => 2),
        found('cdn.test', $good, count => 60000),
        # Two pointers to themselves, one past the end, a bad label type.
        found('cdn.test', [@$good, [\\"\\xc0\\x32", 1, '8.8.4.4']]),
        found('cdn.test', [[\\"\\xc0\\x1a", 1, '8.8.4.4']]),
        found('cdn.test', [[\\"\\xff\\xff", 1, '8.8.4.4']]),
        found('cdn.test', [[\\"\\x80", 1, '8.8.4.4']]),
      ), '.';
      my ($message, $end) = answer('cdn.test', $good);
      for my $length ($end .. length($message) - 1) {
        die "truncated at $length" if answer_addresses(substr($message, 0, $length), $end);
      }`),
    ).toBe("|||||||.");
  });

  test("private, loopback, link-local, metadata and other special addresses are never opened", () => {
    const closed = [
      "0.0.0.0 10.1.2.3 100.64.0.1 100.100.100.200 127.0.0.1 127.255.255.255 169.254.169.254",
      "172.16.0.1 172.31.255.255 192.168.1.1 192.0.0.192 192.0.2.7 198.18.0.1 198.51.100.7",
      "203.0.113.7 224.0.0.1 255.255.255.255 168.63.129.16",
    ].join(" ");
    const open =
      "8.8.8.8 11.0.0.1 100.63.255.255 172.32.0.1 172.15.255.255 192.169.0.1 168.63.129.17";
    expect(
      daemon(`
      print join(' ', grep { public_address(inet_aton($_)) } qw(${closed} ${open}));
      admit('cdn.test', [map { ['cdn.test', 1, $_] } qw(${closed})]);
      die 'opened' if applied() || %answers;`),
    ).toBe(open);
  });

  test("the namespace's own networks are closed too, whatever range they use", () => {
    writeFileSync(
      join(dir, "route"),
      [
        ROUTE_HEADER,
        "eth0\t00000000\t0100000B\t0003\t0\t0\t0\t00000000\t0\t0\t0",
        ON_LINK,
        "eth0\t08080808\t0100000B\t0003\t0\t0\t0\tFFFFFFFF\t0\t0\t0",
      ].join("\n"),
    );
    expect(
      daemon(`
      load_local_networks('${join(dir, "route")}');
      print join(' ', grep { public_address(inet_aton($_)) } qw(11.0.0.1 11.0.255.1 11.1.0.1 8.8.8.8));`),
    ).toBe("11.1.0.1 8.8.8.8");
  });

  test("nothing is opened until those networks have been read", () => {
    const routes = join(dir, "late-route");
    rmSync(routes, { force: true });
    const table = join(dir, "good-route");
    writeFileSync(table, `${ROUTE_HEADER}\n${ON_LINK}\n`);
    writeFileSync(join(dir, "empty-route"), `${ROUTE_HEADER}\n`);
    expect(
      daemon(`
      $opt{routes} = '${routes}';
      my @answer = (['other.test', 1, '11.0.0.9'], ['other.test', 1, '8.8.8.8']);
      for my $unread ($opt{routes}, '${join(dir, "empty-route")}') {
        load_local_networks($unread) and die 'accepted';
        admit('other.test', [@answer]); maintain_answers();
        print kernel(), '|';
      }
      rename '${table}', '${routes}';
      maintain_answers(); admit('other.test', [@answer]); print kernel();`),
    ).toBe("||8.8.8.8,tcp:443");
  });
});

describe("opening them", () => {
  test("on the entry's own TCP ports, for the record's TTL within one to six hours", () => {
    expect(
      daemon(`
      admit('cdn.test', [['cdn.test', 1, '8.8.8.8', 5]]);
      admit('other.test', [['other.test', 1, '8.8.4.4', 7200], ['other.test', 1, '9.9.9.9', 999999]]);
      print applied();`),
    ).toBe(
      [
        "flush allowed-answers",
        "add allowed-answers 8.8.8.8,tcp:443 timeout 3600",
        "add allowed-answers 8.8.8.8,tcp:8443 timeout 3600",
        "add allowed-answers 8.8.4.4,tcp:443 timeout 7200",
        "add allowed-answers 9.9.9.9,tcp:443 timeout 21600",
        "",
      ].join("\n"),
    );
  });

  test("not for a UDP-only entry, a name staged for lookups or GitHub's built-in names", () => {
    expect(
      daemon(`
      for my $name (qw(quic.test staged.test api.github.com blocked.test)) {
        admit($name, [[$name, 1, '8.8.8.8']]);
      }
      admit(undef, [['cdn.test', 1, '8.8.8.8']]);
      print applied(), scalar(keys %answers);`),
    ).toBe("0");
  });

  test("an address still handed out is renewed at most every five minutes, one that is not expires", () => {
    expect(
      daemon(`
      my @both = (['other.test', 1, '8.8.8.8'], ['other.test', 1, '8.8.4.4']);
      admit('other.test', [@both]); applied();
      $clock += 299; admit('other.test', [@both]); print 'early:', applied();
      $clock += 2; admit('other.test', [$both[0]]); print ' later:', applied();
      $clock += 3599; admit('other.test', [$both[0]]); applied();
      print join(' ', sort keys %answers);`),
    ).toBe("early: later:add allowed-answers 8.8.8.8,tcp:443 timeout 3600\n8.8.8.8,tcp:443");
  });

  test("an answer that was not written at once still keeps its address for its whole lifetime", () => {
    expect(
      daemon(`
      my @one = (['other.test', 1, '8.8.8.8', 3600]);
      my $tuple = '8.8.8.8,tcp:443';
      admit('other.test', [@one]); applied();
      $clock = 1299; admit('other.test', [@one]); print 'repeat:', applied();
      $clock = 4200; maintain_answers(); print ' early:', applied();
      $clock = 4305; maintain_answers(); print ' due:', applied();
      $clock = 4700; maintain_answers(); print 'past the first: ', answer_open($tuple);
      $clock = 4898; print answer_open($tuple); $clock = 4899; print answer_open($tuple);
      print applied();`),
    ).toBe(
      "repeat: early: due:add allowed-answers 8.8.8.8,tcp:443 timeout 594\npast the first: 110",
    );
  });

  test("the set stays bounded per name and in all, closing what would expire first", () => {
    expect(
      daemon(`
      my $address = unpack('N', inet_aton('20.0.0.0'));
      my $fill = sub {
        my ($name, $rounds) = @_;
        for (1 .. $rounds) {
          $clock += 1;
          admit($name, [map { [$name, 1, inet_ntoa(pack('N', $address++))] } 1 .. 32]);
        }
      };
      admit('cdn.test', [['cdn.test', 1, '8.8.8.8']]);
      $fill->('other.test', 20);
      my $held = grep { $answers{$_}{names}{'other.test'} } keys %answers;
      print "$held ", exists $answers{'20.0.0.0,tcp:443'} ? 'kept' : 'closed', ' ',
        exists $answers{'8.8.8.8,tcp:443'} ? 'kept' : 'closed', "\\n";
      die 'not closed in the kernel' unless applied() =~ /^del allowed-answers 20[.]0[.]0[.]0,tcp:443$/m;
      names(map { "n$_.test tcp:443\\n" } 1 .. 10); refresh_names();
      $fill->("n$_.test", 16) for 1 .. 10;
      my $newest = inet_ntoa(pack('N', $address - 1));
      print scalar(keys %answers), ' ', exists $answers{"$newest,tcp:443"} ? 'kept' : 'closed';`),
    ).toBe("512 closed kept\n4096 kept");
  });

  test("a name at its bound gives up its own hold on a shared address, not another name's", () => {
    expect(
      daemon(`
      my $shared = '8.8.8.8,tcp:443';
      admit($_, [[$_, 1, '8.8.8.8']]) for qw(cdn.test other.test);
      my $address = unpack('N', inet_aton('20.0.0.0'));
      for (1 .. 16) {
        $clock += 1;
        admit('other.test', [map { ['other.test', 1, inet_ntoa(pack('N', $address++))] } 1 .. 32]);
      }
      my $held = sub { scalar grep { $answers{$_}{names}{'other.test'} } keys %answers };
      print $held->(), ' ', join(',', keys %{$answers{$shared}{names}}), ' ', answer_open($shared), ' ',
        (grep { $_ eq $shared } split / /, kernel()) ? 'kept' : 'closed', "\\n";
      # Taking a confirmed tuple of another name counts too, with nothing to add.
      applied(); admit('other.test', [['other.test', 1, '8.8.8.8']]);
      print $held->(), ' ', join(',', sort keys %{$answers{$shared}{names}}), ' ', applied();`),
    ).toBe("512 cdn.test 1 kept\n512 cdn.test,other.test del allowed-answers 20.0.0.0,tcp:443\n");
  });

  test("a name keeps a shared address only as long as its own last answer said", () => {
    expect(
      daemon(`
      my $shared = '8.8.8.8,tcp:443';
      my ($one, $both) = ("a.test tcp:443\\n", "a.test tcp:443\\nb.test tcp:443\\n");
      names($both); refresh_names();
      admit($_, [[$_, 1, '8.8.8.8']]) for qw(a.test b.test);
      $clock = 4000; admit('b.test', [['b.test', 1, '8.8.8.8']]);
      # a.test last returned it more than its hour ago, so it leaves with b.test.
      $clock = 5000; applied(); names($one); refresh_names();
      print applied(), answer_open($shared), " [", kernel(), "]\\n";
      # A name that still has it takes it back to its own, shorter, lifetime.
      names($both); refresh_names();
      admit('a.test', [['a.test', 1, '8.8.8.8']]);
      admit('b.test', [['b.test', 1, '8.8.8.8', 20000]]); applied();
      $clock = 6000; names($one); refresh_names(); print applied();`),
    ).toBe(
      "del allowed-answers 8.8.8.8,tcp:443\n0 []\nadd allowed-answers 8.8.8.8,tcp:443 timeout 2600\n",
    );
  });

  test("an answer past its own limits opens a bounded part of itself", () => {
    expect(
      daemon(`
      admit('other.test', [map { ['other.test', 1, "20.0.0.$_"] } 1 .. 100]);
      print scalar(keys %answers);`),
    ).toBe("32");
  });

  test("an edit closes what no remaining entry asks for, and has the rest written again", () => {
    expect(
      daemon(`
      admit('cdn.test', [['cdn.test', 1, '8.8.8.8'], ['cdn.test', 1, '8.8.4.4']]);
      admit('other.test', [['other.test', 1, '8.8.8.8']]); applied();
      names("other.test tcp:443\\n"); refresh_names();
      print join('', sort split(/^/, applied()));
      admit('other.test', [['other.test', 1, '8.8.8.8']]);
      print applied(), join(' ', keys %answers);`),
    ).toBe(
      [
        "del allowed-answers 8.8.4.4,tcp:443",
        "del allowed-answers 8.8.4.4,tcp:8443",
        "del allowed-answers 8.8.8.8,tcp:8443",
        "add allowed-answers 8.8.8.8,tcp:443 timeout 3600",
        "8.8.8.8,tcp:443",
      ].join("\n"),
    );
  });

  test("a failed ipset opens nothing, pauses, then starts again from an empty set", () => {
    expect(
      daemon(`
      my @one = (['other.test', 1, '8.8.8.8']);
      admit('other.test', [@one]); applied();
      fail(0);
      admit('other.test', [['other.test', 1, '8.8.4.4']]);
      print scalar(keys %answers); applied(); works();
      $clock += 9; admit('other.test', [@one]); print ' ', applied() || 'paused';
      $clock += 2; admit('other.test', [@one]); print "\\n", applied();
      $opt{ipset} = '/nonexistent/ipset';
      admit('other.test', [['other.test', 1, '8.8.4.4']]); print scalar(keys %answers);`),
    ).toBe("0 paused\nflush allowed-answers\nadd allowed-answers 8.8.8.8,tcp:443 timeout 3600\n0");
  });

  test("tuples a failed call left in the kernel are not usable, and are emptied without a lookup", () => {
    expect(
      daemon(`
      my $usable = sub { scalar grep { answer_open($_) } split / /, kernel() };
      my $report = sub { print shift, ': ', kernel() || 'empty', ', usable ', $usable->(), "\\n"; };
      admit('other.test', [['other.test', 1, '8.8.8.8']]);
      $report->('opened');
      # The first of two lines is applied, then the call fails.
      fail(1); admit('cdn.test', [['cdn.test', 1, '8.8.4.4']]);
      $report->('partial');
      # An edit empties the set although nothing is on record to close.
      works(); names("other.test tcp:443\\n"); refresh_names();
      $report->('edited');
      # A deletion fails: the site is gone from the list, its tuple is not.
      admit('other.test', [['other.test', 1, '8.8.8.8']]);
      fail(0); names("quic.test tcp:443\\n"); refresh_names();
      $report->('not deleted');
      works(); $clock += 9; maintain_answers(); $report->('paused');
      $clock += 1; maintain_answers(); $report->('retried');`),
    ).toBe(
      [
        "opened: 8.8.8.8,tcp:443, usable 1",
        "partial: 8.8.4.4,tcp:443 8.8.8.8,tcp:443, usable 0",
        "edited: empty, usable 0",
        "not deleted: 8.8.8.8,tcp:443, usable 0",
        "paused: 8.8.8.8,tcp:443, usable 0",
        "retried: empty, usable 0",
        "",
      ].join("\n"),
    );
  });

  test("a restarted worker relays to nothing an earlier one opened, even when its first flush fails", () => {
    expect(
      daemon(`
      open(my $set, '>', "$opt{ipset}.set"); print {$set} "8.8.8.8,tcp:443\\n"; close $set;
      fail(0); change_answers();
      print kernel(), ' ', answer_open('8.8.8.8,tcp:443');
      works(); $clock += 10; maintain_answers(); print ' [', kernel(), ']';`),
    ).toBe("8.8.8.8,tcp:443 0 []");
  });

  test("a hung ipset is killed at its deadline, also while it is written to, and the answer still goes out", () => {
    // Every look at the clock moves it, so the deadline comes without a wait;
    // a call that ignored it would run into the limit in daemon().
    expect(
      daemon(`
      { no warnings 'redefine'; *main::monotonic = sub { return $clock += 0.05; }; }
      open(my $hang, '>', "$opt{ipset}.hang"); close $hang;
      ${TCP_ANSWER}
      dns_tcp_event($c, $upstream, POLLIN);
      print substr($c->{to_client}, 2) eq $reply ? 'answered' : 'lost', ' ', scalar(keys %answers);
      # More than any pipe holds, to a process that never reads it.
      print ' ', ipset_restore("add allowed-answers 8.8.8.8,tcp:443\\n" x 100_000);
      for (1 .. 1000) { reap_ipsets(); last unless @killed_ipsets; select undef, undef, undef, 0.01; }
      print ' ', scalar(@killed_ipsets), ' ', waitpid(-1, WNOHANG);`),
    ).toBe("answered 0 0 0 -1");
  });

  test("the address is open before the client can read the answer, over TCP", () => {
    expect(
      daemon(`
      ${TCP_ANSWER}
      my $at_reply;
      { no warnings 'redefine'; my $real = \\&main::admit_answer;
        *main::admit_answer = sub { $at_reply = length $c->{to_client}; $real->(@_); }; }
      dns_tcp_event($c, $upstream, POLLIN);
      die 'answer lost' unless substr($c->{to_client}, 2) eq $reply;
      print "$at_reply ", applied() =~ /add allowed-answers 8[.]8[.]8[.]8,tcp:443 / ? 'open' : 'closed';`),
    ).toBe("0 open");
  });

  test("and over UDP, as most lookups go", () => {
    // Stands in for the resolver's datagram, whose port 53 a test cannot use,
    // and notes what the set held when the reply left.
    const prelude = `our (@datagrams, @sent);
      BEGIN {
        *CORE::GLOBAL::recv = sub (*\\$$$) {
          return undef unless @main::datagrams;
          \${$_[1]} = shift @main::datagrams;
          return main::pack_sockaddr_in(53, main::inet_aton('127.0.0.1'));
        };
        *CORE::GLOBAL::send = sub (*$$;$) { push @main::sent, [$_[1], main::kernel()]; return length $_[1]; };
      }`;
    expect(
      daemon(
        `
      my ($reply, $end) = answer('other.test', [['other.test', 1, '8.8.8.8']]);
      my $asked = pack('n6', 9, 0x0100, 1, 0, 0, 0) . substr($reply, 12, $end - 12);
      socket(my $fh, PF_INET, SOCK_DGRAM, 0) or die $!;
      $udp_sockets{fileno($fh)} = 1;
      $pending{1} = { client => 'client', id => 9, name => 'other.test', message => $asked, flags => 0x0100,
        question_end => $end, resolvers => ['127.0.0.1'], attempt => 0, socket => $fh };
      push @main::datagrams, $reply;
      dns_udp_answer($fh);
      die 'not one reply' unless @main::sent == 1;
      my ($message, $open) = @{$main::sent[0]};
      print substr($message, 0, 2) eq pack('n', 9) && substr($message, 2) eq substr($reply, 2) ? 'relayed' : 'changed',
        " with $open open";`,
        prelude,
      ),
    ).toBe("relayed with 8.8.8.8,tcp:443 open");
  });
});

describe("a connection to an address only an answer opened", () => {
  const tls = (name: string) =>
    `do { my $n = '${name}';
      my $list = pack('n C n/a', length($n) + 3, 0, $n);
      my $ext = pack('n n/a', 0, $list);
      my $body = pack('n', 0x0303) . ('r' x 32) . pack('C/a n/a C/a n/a', '', "\\x13\\x01", "\\0", $ext);
      my $hello = pack('C C n', 1, 0, length $body) . $body;
      pack('C n n/a', 22, 0x0301, $hello); }`;

  /** The outcome of a client's first bytes on `port`, after the server spoke first. */
  const outcome = (port: number, bytes: string, namedOnly: 0 | 1) =>
    daemon(`
    socketpair(my $client, my $peer, PF_UNIX, SOCK_STREAM, 0) or die $!;
    socketpair(my $upstream, my $origin, PF_UNIX, SOCK_STREAM, 0) or die $!;
    nonblocking($_) for $client, $upstream, $peer, $origin;
    my $c = { kind => 'proxy', client => $client, upstream => $upstream, port => ${port},
      named_only => ${namedOnly}, connecting => 0, classified => 0, peek => '', to_upstream => '',
      to_client => '', created => time, first_byte => 0 };
    $connections{fileno($client)} = $connections{fileno($upstream)} = $c; $connection_count++;
    update_masks($c);
    print $poll->mask($upstream) & POLLIN ? 'banner relayed' : 'banner held';
    my $bytes = ${bytes};
    if (length $bytes) { syswrite($peer, $bytes); proxy_event($c, $client, POLLIN); }
    else { $c->{created} = time - 61; expire_connections(); }
    print $c->{closed} ? ', refused' : $c->{classified} ? ', relayed' : ', waiting';
    print ', reads the server' if !$c->{closed} && $poll->mask($upstream) & POLLIN;`);

  test("must ask for an allowed name on any port; no other protocol and no banner passes", () => {
    const line = '"EHLO mail.test\\r\\n"';
    const silence = "''";
    expect(outcome(8443, tls("cdn.test"), 1)).toBe("banner held, relayed, reads the server");
    expect(outcome(8443, tls("tenant.test"), 1)).toBe("banner held, refused");
    // Allowed for another port only.
    expect(outcome(8443, tls("other.test"), 1)).toBe("banner held, refused");
    expect(outcome(8443, '"GET / HTTP/1.1\\r\\nHost: tenant.test\\r\\n\\r\\n"', 1)).toBe(
      "banner held, refused",
    );
    expect(outcome(8443, line, 1)).toBe("banner held, refused");
    expect(outcome(8443, silence, 1)).toBe("banner held, refused");
  });

  test("a server that hangs up before the name is read has nothing passed on", () => {
    expect(
      daemon(`
      socketpair(my $client, my $peer, PF_UNIX, SOCK_STREAM, 0) or die $!;
      socketpair(my $upstream, my $origin, PF_UNIX, SOCK_STREAM, 0) or die $!;
      nonblocking($_) for $client, $upstream, $peer;
      my $c = { kind => 'proxy', client => $client, upstream => $upstream, port => 8443,
        named_only => 1, connecting => 0, classified => 0, peek => '', to_upstream => '', to_client => '' };
      $connections{fileno($client)} = $connections{fileno($upstream)} = $c; $connection_count++;
      syswrite($origin, 'banner'); close $origin;
      proxy_event($c, $upstream, POLLHUP);
      print $c->{closed} ? 'ended' : 'open', ' ', sysread($peer, my $data, 64) // 0;`),
    ).toBe("ended 0");
  });

  test("a client whose protocol names no site closes that port to answers, so the next is rejected at once", () => {
    const scenario = (client: string) => `
      my @answer = (['cdn.test', 1, '8.8.8.8'], ['cdn.test', 1, '8.8.4.4']);
      admit('cdn.test', [@answer]);
      my $visit = sub {
        my ($bytes, $tuple) = @_;
        my ($c, $peer) = connection(8443, 1, $tuple);
        if (length $bytes) { syswrite($peer, $bytes); proxy_event($c, $c->{client}, POLLIN); }
        else { $c->{created} = time - 6; expire_connections(); }
        die 'still open' if $bytes !~ /HTTP/ && !$c->{closed};
      };
      ${client}
      print kernel(), "\\n";
      admit('cdn.test', [@answer, ['cdn.test', 1, '9.9.9.9']]); print kernel(), "\\n";`;
    const open = (addresses: string[], ports: number[]) =>
      `${addresses.flatMap((address) => ports.map((port) => `${address},tcp:${port}`)).join(" ")}\n`;
    const [before, after] = [
      ["8.8.4.4", "8.8.8.8"],
      ["8.8.4.4", "8.8.8.8", "9.9.9.9"],
    ];
    // It speaks first, or waits for a banner that is not passed on.
    for (const bytes of ["SSH-2.0-client\\r\\n", ""]) {
      expect(daemon(scenario(`$visit->("${bytes}", '8.8.8.8,tcp:8443');`))).toBe(
        open(before, [443]) + open(after, [443]),
      );
    }
    // Not for good: the port may have changed hands.
    expect(
      daemon(
        scenario(`$visit->("PING\\r\\n", '8.8.8.8,tcp:8443'); $clock += 21600;
          admit('cdn.test', [@answer]);`),
      ).split("\n")[0],
    ).toBe(open(before, [443, 8443]).trimEnd());
    // A stray client changes nothing where the site is known to answer by name.
    expect(
      daemon(
        scenario(`$visit->("GET / HTTP/1.1\\r\\nHost: cdn.test\\r\\n\\r\\n", '8.8.8.8,tcp:8443');
          $visit->("PING\\r\\n", '8.8.8.8,tcp:8443');`),
      ),
    ).toBe(open(before, [443, 8443]) + open(after, [443, 8443]));
  });

  test("an address the firewall's own lookups returned keeps its behaviour", () => {
    const line = '"EHLO mail.test\\r\\n"';
    const silence = "''";
    expect(outcome(8443, line, 0)).toBe("banner relayed, relayed, reads the server");
    expect(outcome(8443, silence, 0)).toBe("banner relayed, waiting, reads the server");
  });
});

describe("HTTP requests on such a connection", () => {
  const get = (host: string) => `GET / HTTP/1.1\r\nHost: ${host}:8443\r\n\r\n`;
  const ALLOWED = get("cdn.test");
  const TENANT = get("tenant.test");
  const post = (fields: string, body: string) =>
    `POST /x HTTP/1.1\r\nHost: cdn.test\r\n${fields}\r\n\r\n${body}`;

  /**
   * Sends each write on one connection. What the server received, and whether
   * the connection was refused with nothing relayed, ended after what was
   * relayed, or is still open.
   */
  function exchange(writes: string[], namedOnly: 0 | 1 = 1): { state: string; served: string } {
    const [state = "", served = ""] = daemon(`
      my ($c, $peer, $origin) = connection(8443, ${namedOnly}, '8.8.8.8,tcp:8443');
      my $served = '';
      for my $write (map { pack('H*', $_) } qw(${writes.map((write) => Buffer.from(write, "latin1").toString("hex")).join(" ")})) {
        last if $c->{closed} || $c->{client_eof};
        syswrite($peer, $write) == length $write or die 'short write';
        proxy_event($c, $c->{client}, POLLIN);
        while (!$c->{closed} && length $c->{to_upstream}) {
          proxy_event($c, $c->{upstream}, POLLOUT);
          while (sysread($origin, my $data, 65536)) { $served .= $data; }
        }
      }
      print $c->{closed} ? 'refused' : $c->{client_eof} ? 'ended' : 'open', ' ', unpack('H*', $served);`).split(
      " ",
    );
    return { state, served: Buffer.from(served, "hex").toString("latin1") };
  }

  test("a later one for another site never reaches the server, pipelined or after a response", () => {
    const relayed = { state: "ended", served: ALLOWED };
    expect(exchange([ALLOWED + TENANT])).toEqual(relayed);
    expect(exchange([ALLOWED, TENANT])).toEqual(relayed);
    expect(exchange([ALLOWED, ...TENANT.split("")])).toEqual(relayed);
    // Allowed itself, but not what this connection was opened for.
    expect(exchange([ALLOWED, get("other.test")])).toEqual(relayed);
    expect(
      exchange([ALLOWED, "GET http://tenant.test/ HTTP/1.1\r\nHost: cdn.test\r\n\r\n"]),
    ).toEqual(relayed);
    expect(exchange([TENANT + ALLOWED])).toEqual({ state: "refused", served: "" });
  });

  test("requests for the site pass unchanged, whatever their bodies hold and however they are split", () => {
    const requests = [
      ALLOWED,
      `\r\n${ALLOWED}`,
      post(`Content-Length: ${TENANT.length}`, TENANT),
      post(
        "Transfer-Encoding: chunked",
        `${TENANT.length.toString(16)}\r\n${TENANT}\r\n3\r\nabc\r\n0\r\n\r\n`,
      ),
      "HEAD http://cdn.test/a HTTP/1.1\r\nHost: cdn.test\r\nContent-Length:0\r\n\r\n",
      ALLOWED,
    ].join("");
    expect(exchange([requests])).toEqual({ state: "open", served: requests });
    expect(exchange(requests.split(""))).toEqual({ state: "open", served: requests });
  });

  test("a request whose end another server could see elsewhere is refused", () => {
    const smuggled = TENANT;
    for (const request of [
      post(`Content-Length: ${smuggled.length}\r\nTransfer-Encoding: chunked`, `0\r\n\r\n`),
      post("Content-Length: 0\r\nContent-Length: 5", "hello"),
      post("Content-Length: +5", "hello"),
      post("Content-Length: 5, 5", "hello"),
      post("Content-Length : 5", "hello"),
      post("Transfer-Encoding: gzip, chunked", "0\r\n\r\n"),
      post("Transfer-Encoding: identity", ""),
      post("Transfer-Encoding: chunked", "0\r\n\r\n").replace("HTTP/1.1", "HTTP/1.0"),
      post("X-Folded: a\r\n Content-Length: 5", "hello"),
      post("X-Line: a\nContent-Length: 5", "hello"),
      post("X-Return: a\rContent-Length: 5", "hello"),
      post("X-Null: a\0b", ""),
      ALLOWED.replaceAll("\r\n", "\n"),
      ALLOWED.replace("\r\n\r\n", "\n\n"),
    ]) {
      expect({ request, ...exchange([request + smuggled]) }).toEqual({
        request,
        state: "refused",
        served: "",
      });
    }
  });

  test("so is a chunk that is not plainly framed, with nothing after it relayed", () => {
    const head = post("Transfer-Encoding: chunked", "");
    for (const [passed, refused] of [
      ["", `5;x=1\r\nhello\r\n0\r\n\r\n`],
      ["", `0x5\r\nhello\r\n0\r\n\r\n`],
      ["", `5\nhello\r\n0\r\n\r\n`],
      ["", `123456789\r\n`],
      ["5\r\nhello", `XX0\r\n\r\n`],
      ["0\r\n", `X-Trailer: 1\r\n\r\n`],
    ] as const) {
      expect({ refused, ...exchange([head + passed + refused + TENANT]) }).toEqual({
        refused,
        state: "ended",
        served: head + passed,
      });
    }
  });

  test("a connection that switches protocols, or never ends a head, stops there", () => {
    const upgrade =
      "GET / HTTP/1.1\r\nHost: cdn.test\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n";
    expect(exchange([upgrade, "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"])).toEqual({
      state: "ended",
      served: upgrade,
    });
    const flood = Array.from({ length: 9 }, () => "\r\n".repeat(2_048));
    expect(exchange([ALLOWED, ...flood])).toEqual({ state: "ended", served: ALLOWED });
  });

  test("the answer still due reaches the client, then the connection ends and counts once", () => {
    expect(
      daemon(`
      my ($c, $peer, $origin) = connection(8443, 1, '8.8.8.8,tcp:8443');
      syswrite($peer, pack('H*', '${Buffer.from(ALLOWED + TENANT).toString("hex")}'));
      proxy_event($c, $c->{client}, POLLIN); proxy_event($c, $c->{upstream}, POLLOUT);
      sysread($origin, my $request, 65536);
      my $end = sysread($origin, my $more, 1);
      print defined $end && $end == 0 ? 'server told, ' : 'server waits, ';
      # More from the client is read by nobody.
      syswrite($peer, 'GET / HTTP/1.1'); proxy_event($c, $c->{client}, POLLIN);
      syswrite($origin, 'answer'); close $origin;
      proxy_event($c, $c->{upstream}, POLLIN); proxy_event($c, $c->{client}, POLLOUT);
      proxy_event($c, $c->{upstream}, POLLIN);
      sysread($peer, my $reply, 64);
      print "$reply, ", $c->{closed} ? 'closed' : 'open', ", $refused{connections}";`),
    ).toBe("server told, answer, closed, 1");
  });

  test("at an address the firewall looked up itself only the first is checked, as before", () => {
    expect(exchange([ALLOWED + TENANT, TENANT], 0)).toEqual({
      state: "open",
      served: ALLOWED + TENANT + TENANT,
    });
  });
});

test("a remote service on one of the daemon's port numbers is relayed; its own ports and unknown tuples are not", () => {
  expect(
    daemon(`
    @opt{qw(proxy_port dns_port named_port)} = (31443, 31453, 31444);
    { no warnings 'redefine';
      *main::original_destination = sub { return @{$_[0]}; };
      *main::arrival_address = sub { return inet_aton('172.20.0.2'); }; }
    my $to = sub {
      my ($address, $port, $named_only) = @_;
      my ($found) = relay_destination([$port, inet_aton($address)], $named_only);
      return $found ? 'relayed' : 'closed';
    };
    names("cdn.test tcp:31444\\n"); refresh_names();
    admit('cdn.test', [['cdn.test', 1, '8.8.8.8']]);
    print join(' ', map { $to->('8.8.8.8', $_, 0) } 31443, 31453, 31444), ' ', $to->('8.8.8.8', 31444, 1), "\\n";
    for my $named_only (0, 1) {
      print join(' ', map { $to->('172.20.0.2', $_, $named_only) } 31443, 31453, 31444), ' ';
    }
    print "\\n", $to->('8.8.4.4', 31444, 1), ' ', $to->('127.0.0.1', 8080, 0);`),
  ).toBe(
    "relayed relayed relayed relayed\nclosed closed closed closed closed closed \nclosed closed",
  );
});

test("the daemon refuses to start without its set, or with a name ipset could misread", () => {
  const base = `--names n --resolv r --mark 1 --proxy-port 1 --dns-port 2 --ready f --named-port 3 --named-mark 0x2`;
  const parse = (args: string) =>
    daemon(
      `delete $opt{answers}; eval { parse_options(split ' ', '${args}'); print "$opt{answers} $opt{named_mark}"; 1 } or print $@;`,
    );
  expect(parse(`${base} --answers allowed-answers`)).toBe("allowed-answers 2");
  expect(parse(`${base} --answers a;b`)).toBe("invalid answers\n");
  expect(parse(base)).toBe("usage: --answers is required\n");
  expect(readFileSync(join(dir, "names"), "utf8")).toBe(NAMES);
});
