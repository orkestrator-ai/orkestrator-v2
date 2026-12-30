/**
 * The addresses the egress gateway's name-check daemon opens from its own DNS
 * answers (docker/orkestrator-egress-filter.pl, "Answer addresses"): which
 * records count, which addresses never do, the ports and lifetime they get, the
 * bounds on the set, and what a connection to one of them must prove. The
 * daemon is loaded as a library and `ipset` is a script that records its input;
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
  writeFileSync(join(dir, "ipset"), `#!/bin/sh\ncat >> "$0.log"\n[ ! -e "$0.fail" ]\n`);
  chmodSync(join(dir, "ipset"), 0o755);
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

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
 * what `ipset` was given, and `$clock` is the time in seconds.
 */
function daemon(code: string): string {
  rmSync(join(dir, "ipset.log"), { force: true });
  rmSync(join(dir, "ipset.fail"), { force: true });
  writeFileSync(join(dir, "names"), NAMES);
  const source = read("docker/orkestrator-egress-filter.pl").replace("main() unless caller;", "");
  const harness = `
    our $clock = 1000;
    { no warnings 'redefine'; *main::monotonic = sub { return $clock; }; }
    $opt{names} = '${join(dir, "names")}'; $opt{answers} = 'allowed-answers';
    $opt{ipset} = '${join(dir, "ipset")}';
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
  `;
  const file = join(dir, "daemon.pl");
  writeFileSync(file, `${source}\n${harness}\n${code}`);
  const result = Bun.spawnSync({ cmd: ["perl", file], stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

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
        "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT",
        "eth0\t00000000\t0100000B\t0003\t0\t0\t0\t00000000\t0\t0\t0",
        "eth0\t0000000B\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
        "eth0\t08080808\t0100000B\t0003\t0\t0\t0\tFFFFFFFF\t0\t0\t0",
      ].join("\n"),
    );
    expect(
      daemon(`
      load_local_networks('${join(dir, "route")}');
      print join(' ', grep { public_address(inet_aton($_)) } qw(11.0.0.1 11.0.255.1 11.1.0.1 8.8.8.8));`),
    ).toBe("11.1.0.1 8.8.8.8");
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
      $clock += 3300; admit('other.test', [$both[0]]); applied();
      print join(' ', sort keys %answers);`),
    ).toBe("early: later:add allowed-answers 8.8.8.8,tcp:443 timeout 3600\n8.8.8.8,tcp:443");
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

  test("a failed or hung ipset opens nothing, pauses, then starts again from an empty set", () => {
    expect(
      daemon(`
      my @one = (['other.test', 1, '8.8.8.8']);
      admit('other.test', [@one]); applied();
      open(my $fail, '>', "$opt{ipset}.fail"); close $fail;
      admit('other.test', [['other.test', 1, '8.8.4.4']]);
      print scalar(keys %answers); applied(); unlink "$opt{ipset}.fail";
      $clock += 9; admit('other.test', [@one]); print ' ', applied() || 'paused';
      $clock += 2; admit('other.test', [@one]); print "\\n", applied();
      $opt{ipset} = '/nonexistent/ipset';
      admit('other.test', [['other.test', 1, '8.8.4.4']]); print scalar(keys %answers);`),
    ).toBe("0 paused\nflush allowed-answers\nadd allowed-answers 8.8.8.8,tcp:443 timeout 3600\n0");
  });

  test("the address is open before the client can read the answer", () => {
    expect(
      daemon(`
      my ($reply, $end) = answer('other.test', [['other.test', 1, '8.8.8.8']]);
      my $asked = pack('n6', 1, 0x0100, 1, 0, 0, 0) . substr($reply, 12, $end - 12);
      socketpair(my $client, my $reader, PF_UNIX, SOCK_STREAM, 0) or die $!;
      socketpair(my $upstream, my $resolver, PF_UNIX, SOCK_STREAM, 0) or die $!;
      my $c = { kind => 'dns', client => $client, upstream => $upstream, inbound => '', to_client => '',
        to_upstream => '', connecting => 0, answer => '', attempt => 1, resolvers => ['127.0.0.1'],
        deadline => time + 10,
        query => { name => 'other.test', message => $asked, flags => 0x0100, question_end => $end } };
      syswrite($resolver, pack('n', length $reply) . $reply);
      my $at_reply;
      { no warnings 'redefine'; my $real = \\&main::admit_answer;
        *main::admit_answer = sub { $at_reply = length $c->{to_client}; $real->(@_); }; }
      dns_tcp_event($c, $upstream, POLLIN);
      die 'answer lost' unless substr($c->{to_client}, 2) eq $reply;
      print "$at_reply ", applied() =~ /add allowed-answers 8[.]8[.]8[.]8,tcp:443 / ? 'open' : 'closed';`),
    ).toBe("0 open");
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

  test("an address the firewall's own lookups returned keeps its behaviour", () => {
    const line = '"EHLO mail.test\\r\\n"';
    const silence = "''";
    expect(outcome(8443, line, 0)).toBe("banner relayed, relayed, reads the server");
    expect(outcome(8443, silence, 0)).toBe("banner relayed, waiting, reads the server");
  });
});

test("the daemon refuses to start without its set, or with a name ipset could misread", () => {
  const base = `--names n --resolv r --mark 1 --proxy-port 1 --dns-port 2 --ready f --named-port 3 --named-mark 0x2`;
  const parse = (args: string) =>
    daemon(
      `eval { parse_options(split ' ', '${args}'); print "$opt{answers} $opt{named_mark}"; 1 } or print $@;`,
    );
  expect(parse(`${base} --answers allowed-answers`)).toBe("allowed-answers 2");
  expect(parse(`${base} --answers a;b`)).toBe("invalid answers\n");
  expect(readFileSync(join(dir, "names"), "utf8")).toBe(NAMES);
});
