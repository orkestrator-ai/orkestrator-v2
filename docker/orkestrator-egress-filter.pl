#!/usr/bin/perl
# Name checks for a restricted runtime's egress gateway.
#
# Egress filter contract (docker/image-manifest.ts):
# ORKESTRATOR_CAPABILITY egress-filter=1
#
# The firewall allows addresses, and an address on a shared edge serves many
# names. This daemon runs in the egress gateway (root, NET_ADMIN, its own PID
# and mount namespaces) and checks the name a connection asks for:
#
# - TCP to an allowed address: init-firewall.sh redirects every new
#   connection the workload opens to an allowed address and port to
#   the daemon's port on the namespace's own address. The daemon reads the original destination
#   (SO_ORIGINAL_DST), opens its own connection there and, before relaying a
#   byte the client sent, classifies the client's first bytes:
#     TLS ClientHello  the server_name must be allowed for that port;
#     HTTP/1.x request the Host header (and an absolute-form target) must be;
#     anything else    refused on TCP 443, relayed on any other allowed port
#                      (SSH to GitHub on 22, a database on its named port).
#   A first write of printable text with no newline yet is held, because a
#   request line sent a byte at a time (`G`, `GE`, `GET` ...) must not reach
#   the server before its Host is checked. A client-first text protocol on a
#   named port must therefore end its first command with a newline: a bare
#   word (`probe`, `{"op":1}`) is never relayed, and the connection is
#   refused with no reply after CLASSIFY_TIMEOUT. Binary first bytes,
#   server-first protocols and newline-terminated commands are not held.
#   Nothing is decrypted, and no certificate is involved. A refused TLS
#   client gets an access_denied alert, a refused HTTP client a 403.
# - DNS: every query the workload sends to any port 53 off loopback, and to
#   Docker's resolver, is redirected to the daemon's DNS port. Only allowlisted names (exact), GitHub's own names
#   and Docker's `*.docker.internal` names are forwarded; anything else is
#   answered REFUSED, with an Extended DNS Error (18, Prohibited) when the
#   query carried EDNS.
# - Addresses in those answers: a site behind a delivery network answers with
#   addresses the firewall's own lookups never returned. Before an A answer
#   for an allowlisted entry is relayed, its public addresses are added to
#   the --answers set, on the TCP ports the entry names, for a limited time
#   ("Answer addresses" below). The firewall redirects a connection to one of
#   them, unless its own set holds the tuple too, to the --named-port
#   listener. There the name is the whole permission: only TLS or HTTP asking
#   for an allowed name is relayed, on any port, and nothing the server sends
#   reaches the client before that. Every plain HTTP request on such a
#   connection is checked, not only the first ("Requests on a named-only
#   connection" below). An address opened by an answer therefore never carries
#   a protocol whose name cannot be checked.
#
# The daemon's own sockets carry SO_MARK, which needs CAP_NET_ADMIN or
# CAP_NET_RAW. The gateway has the first and the workload neither (it drops
# NET_RAW), so only these sockets match the firewall's marked ACCEPT rules
# and escape the redirects. Connections from the --named-port listener carry
# --named-mark instead, the only mark accepted for the --answers set. Failure
# is closed: with the daemon gone a redirected connection is refused and a
# query gets no answer.
#
# What a name check cannot see: an encrypted ClientHello (ECH) hides the
# inner name behind an outer one; domain fronting sends an allowed SNI and a
# different Host inside TLS; an HTTP/2 connection reused for another name is
# checked once, and so is a kept-alive HTTP connection to an address of the
# firewall's own lookups; UDP entries (QUIC)
# and non-TLS, non-HTTP protocols on a named port are checked by address
# only; and an allowed service still accepts whatever data or credential it
# is sent.
#
# It counts the connections and queries it refuses since the gateway booted
# (--counts, shown in the firewall report), and never records a refused
# name: one can carry the data an agent tried to send.
#
# Usage (init-firewall.sh starts it):
#   orkestrator-egress-filter --names FILE --resolv FILE --mark N
#       --proxy-port N --dns-port N --ready FILE
#       --answers SET --named-port N --named-mark N
#       [--counts FILE] [--quiet FILE] [--supervise]
use strict;
use warnings;
use Socket qw(:DEFAULT inet_aton inet_ntoa pack_sockaddr_in unpack_sockaddr_in
    IPPROTO_IP IPPROTO_TCP SOL_SOCKET SO_ERROR SO_LINGER SO_REUSEADDR SO_KEEPALIVE
    SOMAXCONN INADDR_LOOPBACK);
use IO::Poll qw(POLLIN POLLOUT POLLERR POLLHUP POLLNVAL);
use POSIX qw(EAGAIN EWOULDBLOCK EINPROGRESS EINTR WNOHANG);
use Fcntl qw(F_GETFL F_SETFL O_NONBLOCK);
use Time::HiRes qw(time clock_gettime CLOCK_MONOTONIC);

use constant SO_MARK         => 36;
use constant SO_ORIGINAL_DST => 80;

# Fixed bounds.
use constant MAX_CONNECTIONS   => 256;    # proxied TCP connections
use constant MAX_DNS_TCP       => 32;     # concurrent DNS-over-TCP clients
use constant MAX_PENDING_DNS   => 1024;   # forwarded UDP queries in flight
use constant QUERY_PORT_FLOOR  => 10240;  # lowest source port of a forwarded UDP query
use constant QUERY_PORTS_MIN   => 1024;   # fewer than this and the kernel picks the port
use constant QUERY_PORT_TRIES  => 8;      # ports tried before the kernel picks one
use constant BUFFER_LIMIT      => 65536;  # bytes queued per direction
use constant READ_CHUNK        => 65536;  # worst case 256 x 2 x 128 KiB
use constant PEEK_LIMIT        => 32768;  # bytes read to classify a connection
use constant CLASSIFY_TIMEOUT  => 30;     # seconds to finish a ClientHello or header
use constant FIRST_BYTE_TIMEOUT => 60;    # seconds of silence on TCP 443
use constant NAMED_FIRST_BYTE_TIMEOUT => 5;    # and on another port of an answer's address
use constant DNS_TIMEOUT       => 2.5;    # per upstream attempt
use constant DNS_TCP_TIMEOUT   => 10;
use constant MAX_NAMES         => 4096;
use constant RELOAD_INTERVAL   => 1;
use constant MAX_COUNT         => 999_999_999_999_999;    # 15 digits, below 2**53
use constant QUIET_LIMIT       => 120;    # seconds a --quiet marker mutes counting
use constant ANSWER_ADDRESSES  => 32;     # opened per answer, as firewall-domains.sh takes per lookup
use constant ANSWER_RECORDS    => 256;    # records read per answer
use constant ANSWERS_PER_NAME  => 512;    # open tuples one name may hold
use constant MAX_ANSWERS       => 4096;   # open tuples in all
use constant ANSWER_MIN_LIFE   => 3600;   # seconds a tuple stays open after its last answer:
use constant ANSWER_MAX_LIFE   => 21600;  # the record's TTL within these bounds
use constant ANSWER_RENEW      => 300;    # seconds a tuple may lag its last answer's lifetime
use constant ANSWER_SWEEP      => 10;     # seconds between checks for tuples due a renewal
use constant NAMELESS_LIFE     => 21600;  # seconds a port stays closed to answers (learn_nameless)
use constant IPSET_TIMEOUT     => 1;      # seconds one ipset call may take, writing to it included
use constant IPSET_LINES       => 500;    # lines per ipset call
use constant IPSET_PAUSE       => 10;     # seconds without new tuples after a failed call

# Package variable, so a test that loads this file can point it at fixtures.
our %opt = (supervise => 0, ipset => 'ipset', routes => '/proc/net/route',
    client_ports => '/proc/sys/net/ipv4/ip_local_port_range');

# ---------------------------------------------------------------------------
# Allowlist
# ---------------------------------------------------------------------------

my %allowed_ports;    # "name\ttcp:port" => 1
my %allowed_names;    # name => 1 (DNS: any port or protocol)
my %tcp_ports;        # name => [TCP ports its entries name], for its answers
my $names_stamp = '';

sub load_names {
    my @stat = stat($opt{names});
    my $stamp = @stat ? join(':', @stat[0, 1, 7, 9]) : 'missing';
    return 0 if $stamp eq $names_stamp;
    my (%ports, %names, %tcp);
    if (open(my $fh, '<', $opt{names})) {
        my $count = 0;
        while (my $line = <$fh>) {
            chomp $line;
            if ($line =~ /^dns ([a-z0-9][a-z0-9.-]{0,252})$/) {
                last if ++$count > MAX_NAMES;
                $names{$1} = 1;
                next;
            }
            next unless $line =~ /^([a-z0-9][a-z0-9.-]{0,252}) (tcp|udp):(\d{1,5})$/;
            last if ++$count > MAX_NAMES;
            $names{$1} = 1;
            # Port 53 goes to the DNS checks, never to an address.
            push @{$tcp{$1}}, $3 if $2 eq 'tcp' && $3 != 53 && !$ports{"$1\t$2:$3"};
            $ports{"$1\t$2:$3"} = 1;
        }
        close $fh;
    }
    %allowed_ports = %ports;
    %allowed_names = %names;
    %tcp_ports = %tcp;
    $names_stamp = $stamp;
    return 1;
}

# Checked before every decision, so an edit applies to the next query or
# connection; a name that left also loses its open connections and the
# addresses its answers opened.
sub refresh_names {
    return unless load_names();
    revoke_connections();
    prune_answers();
}

# GitHub's ranges are allowed by address on TCP 443 and 22 without a domain
# entry, so its own names are allowed there too. github.io (Pages) is not:
# it serves any account's site from the same addresses.
sub github_name {
    my ($name) = @_;
    return $name eq 'github.com'
        || $name =~ /\.(?:github\.com|githubusercontent\.com|githubassets\.com)$/;
}

sub docker_name {
    my ($name) = @_;
    return $name eq 'docker.internal' || $name =~ /\.docker\.internal$/;
}

sub normal_name {
    my ($name) = @_;
    return undef unless defined $name;
    $name = lc $name;
    $name =~ s/\.$//;
    return undef unless length($name) <= 253 && $name =~ /^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/;
    return $name;
}

sub name_allowed_on_port {
    my ($name, $port) = @_;
    return 1 if $allowed_ports{"$name\ttcp:$port"};
    return 1 if ($port == 443 || $port == 22) && github_name($name);
    return 0;
}

# ---------------------------------------------------------------------------
# Refusal counts
# ---------------------------------------------------------------------------

# Connections and DNS queries refused since the gateway booted, for the
# firewall report. Counts only: a refused name can carry the data an agent
# tried to send (`<secret>.attacker.tld`), so no name, part of one or digest
# of one is kept, logged or written. The --counts file is on the gateway's
# /run tmpfs: it starts empty on every boot and carries the counts across a
# worker restart within one (losing at most the last second's).
my %refused = (connections => 0, queries => 0);
my $refused_written;

# The firewall's own boot checks ask for names off the list on purpose and
# hold the --quiet marker while they run, so they are not counted. A marker
# left by a script that died stops muting after QUIET_LIMIT seconds.
sub counting {
    return 1 unless defined $opt{quiet};
    my @stat = stat($opt{quiet});
    return !@stat || time - $stat[9] > QUIET_LIMIT;
}

sub count_refusal {
    my ($kind) = @_;
    $refused{$kind}++ if $refused{$kind} < MAX_COUNT && counting();
}

sub refusals_text {
    return sprintf(qq({"refusedConnections":%d,"refusedQueries":%d}\n),
        $refused{connections}, $refused{queries});
}

sub load_refusals {
    return unless defined $opt{counts};
    open(my $fh, '<', $opt{counts}) or return;
    my $line = <$fh> // '';
    close $fh;
    if ($line =~ /^\{"refusedConnections":(\d{1,15}),"refusedQueries":(\d{1,15})\}\n?$/) {
        @refused{qw(connections queries)} = ($1 + 0, $2 + 0);
        $refused_written = refusals_text();
    }
}

# Rewritten at most once a RELOAD_INTERVAL, and only when a count moved. A
# failed write is retried on the next one; it never stops the worker.
sub write_refusals {
    return unless defined $opt{counts};
    my $text = refusals_text();
    return if defined $refused_written && $text eq $refused_written;
    my $tmp = "$opt{counts}.tmp.$$";
    my $fh;
    if (open($fh, '>', $tmp) && print({$fh} $text) && close($fh)
        && chmod(0644, $tmp) && rename($tmp, $opt{counts})) {
        $refused_written = $text;
    } else {
        unlink $tmp;
    }
}

# ---------------------------------------------------------------------------
# Resolvers
# ---------------------------------------------------------------------------

# Docker's embedded resolver (the `nameserver` lines of the gateway's
# protected copy of resolv.conf), and the upstreams it uses. When Docker
# names its upstreams by address it contacts them from inside this namespace,
# and the daemon asks them directly for a query that was sent off-host. When
# they are contacted from the host (`host(...)`), the embedded resolver is the
# only path and is used for everything.
my (@docker_resolvers, @external_resolvers);

sub load_resolvers {
    my (@nameservers, @ext);
    if (open(my $fh, '<', $opt{resolv})) {
        while (my $line = <$fh>) {
            if ($line =~ /^nameserver\s+(\d{1,3}(?:\.\d{1,3}){3})\s*$/) {
                push @nameservers, $1;
            } elsif ($line =~ /^# ExtServers: \[(.*)\]\s*$/) {
                for my $entry (split ' ', $1) {
                    push @ext, $entry if $entry =~ /^\d{1,3}(?:\.\d{1,3}){3}$/;
                }
            }
        }
        close $fh;
    }
    die "no resolver in $opt{resolv}\n" unless @nameservers;
    @docker_resolvers = @nameservers;
    @external_resolvers = @ext ? @ext : @nameservers;
}

# ---------------------------------------------------------------------------
# Sockets
# ---------------------------------------------------------------------------

my $poll = IO::Poll->new;

sub nonblocking {
    my ($fh) = @_;
    my $flags = fcntl($fh, F_GETFL, 0) or die "fcntl: $!\n";
    fcntl($fh, F_SETFL, $flags | O_NONBLOCK) or die "fcntl: $!\n";
}

sub marked_socket {
    my ($type, $mark) = @_;
    socket(my $fh, PF_INET, $type, 0) or return undef;
    # A socket that cannot carry the mark would be rejected by the firewall;
    # refuse it here instead of trying.
    unless (setsockopt($fh, SOL_SOCKET, SO_MARK, pack('L', $mark // $opt{mark}))) {
        close $fh;
        return undef;
    }
    nonblocking($fh);
    return $fh;
}

sub listener {
    my ($type, $port) = @_;
    socket(my $fh, PF_INET, $type, 0) or die "socket: $!\n";
    setsockopt($fh, SOL_SOCKET, SO_REUSEADDR, 1) or die "setsockopt: $!\n" if $type == SOCK_STREAM;
    # Every address in this namespace: loopback for queries to Docker's
    # resolver, the namespace's own address for everything init-firewall.sh
    # redirects there. The firewall admits nothing else from outside unless a
    # published port names this one, and then accept_connections refuses it.
    bind($fh, pack_sockaddr_in($port, INADDR_ANY)) or die "bind port $port: $!\n";
    listen($fh, SOMAXCONN) or die "listen: $!\n" if $type == SOCK_STREAM;
    nonblocking($fh);
    return $fh;
}

sub hard_close {
    my ($fh) = @_;
    return unless $fh;
    setsockopt($fh, SOL_SOCKET, SO_LINGER, pack('ii', 1, 0));
    $poll->remove($fh);
    close $fh;
}

sub soft_close {
    my ($fh) = @_;
    return unless $fh;
    $poll->remove($fh);
    close $fh;
}

# ---------------------------------------------------------------------------
# Classification
# ---------------------------------------------------------------------------

# ('need') until the ClientHello is complete, then ('ok', name) or ('bad').
sub tls_server_name {
    my ($buffer) = @_;
    my ($handshake, $offset) = ('', 0);
    while (1) {
        return ('need') if length($buffer) < $offset + 5;
        my ($type, undef, $length) = unpack('C n n', substr($buffer, $offset, 5));
        return ('bad') if $type != 22 || $length == 0;
        return ('need') if length($buffer) < $offset + 5 + $length;
        $handshake .= substr($buffer, $offset + 5, $length);
        $offset += 5 + $length;
        next if length($handshake) < 4;
        my ($message, $high, $low) = unpack('C C n', $handshake);
        my $size = ($high << 16) | $low;
        return ('bad') if $message != 1 || $size > PEEK_LIMIT;
        last if length($handshake) >= 4 + $size;
    }
    my ($high, $low) = unpack('x C n', $handshake);
    my $body = substr($handshake, 4, ($high << 16) | $low);
    my $at = 34;    # legacy_version, random
    my $skip = sub {
        my ($width) = @_;
        return 0 if length($body) < $at + $width;
        my $n = $width == 1 ? unpack('C', substr($body, $at, 1)) : unpack('n', substr($body, $at, 2));
        $at += $width + $n;
        return length($body) >= $at;
    };
    $skip->(1) && $skip->(2) && $skip->(1) or return ('bad');    # session id, suites, compression
    return ('bad') if length($body) < $at + 2;
    my $end = $at + 2 + unpack('n', substr($body, $at, 2));
    return ('bad') if $end > length($body);
    $at += 2;
    while ($at + 4 <= $end) {
        my ($type, $length) = unpack('n n', substr($body, $at, 4));
        $at += 4;
        return ('bad') if $at + $length > $end;
        if ($type == 0) {
            my $list = substr($body, $at, $length);
            return ('bad') if length($list) < 2;
            my $pos = 2;
            my $list_end = 2 + unpack('n', $list);
            return ('bad') if $list_end > length($list);
            while ($pos + 3 <= $list_end) {
                my ($kind, $size) = unpack('C n', substr($list, $pos, 3));
                $pos += 3;
                return ('bad') if $pos + $size > $list_end;
                if ($kind == 0) {
                    my $name = normal_name(substr($list, $pos, $size));
                    return $name ? ('ok', $name) : ('bad');
                }
                $pos += $size;
            }
            return ('bad');
        }
        $at += $length;
    }
    return ('bad');    # no server_name: nothing to check against
}

sub authority_host {
    my ($authority) = @_;
    return undef if $authority =~ /[@\s]/ || $authority =~ /^\[/;
    $authority =~ s/:\d{1,5}$//;
    return normal_name($authority);
}

# ('need') until the request head is complete, then ('ok', host) or ('bad').
sub http_host {
    my ($buffer) = @_;
    $buffer =~ s/^(?:\r?\n)+//;
    my $end = $buffer =~ /\r?\n\r?\n/ ? $-[0] : -1;
    return length($buffer) >= PEEK_LIMIT ? ('bad') : ('need') if $end < 0;
    my ($line, @headers) = split /\r?\n/, substr($buffer, 0, $end);
    return ('bad') unless defined $line;
    my ($method, $target) = $line =~ m{^([!#\$%&'*+.^_`|~0-9A-Za-z-]+)[ \t\x0b\x0c\r]+(\S+)[ \t\x0b\x0c\r]+HTTP/1\.[01]$} or return ('bad');
    return ('bad') if uc($method) eq 'CONNECT';
    my @hosts = map { /^host:[ \t]*(.*?)[ \t]*$/i ? ($1) : () } @headers;
    return ('bad') unless @hosts == 1;
    my $host = authority_host($hosts[0]) // return ('bad');
    if ($target =~ m{^[A-Za-z][A-Za-z0-9+.-]*://([^/?#]*)}) {
        my $target_host = authority_host($1) // return ('bad');
        return ('bad') unless $target_host eq $host;
    }
    return ('ok', $host);
}

# ('tls'|'http'|'other'|'need', ...) for a connection's first client bytes.
sub classify {
    my ($buffer) = @_;
    my $first = ord(substr($buffer, 0, 1));
    return ('tls', tls_server_name($buffer)) if $first == 22;
    # Wait through fragmented blank preambles and request lines. A complete
    # non-HTTP command line (EHLO, USER, AUTH, etc.) can pass by address.
    my $head = $buffer;
    $head =~ s/^(?:\r?\n)+//;
    return ('need') if $head eq '' || $head eq "\r";
    if ($head =~ /^([^\n]*)\n/) {
        my $line = $1;
        return ('http', http_host($buffer)) if $line =~ /HTTP\//i
            || $line =~ /^(?:GET|HEAD|POST|PUT|DELETE|CONNECT|OPTIONS|TRACE|PATCH)[ \t\x0b\x0c\r]/i;
        return ('other');
    }
    # A textual method followed by whitespace can still be an HTTP request
    # with raw UTF-8 target bytes. Never downgrade that partial line to raw.
    return ('need') if $head =~ /^[!#\$%&'*+.^_`|~0-9A-Za-z-]+[ \t\x0b\x0c\r]/
        || $head =~ /^[\x09\x0b\x0c\x0d\x20-\x7e]+$/;
    return ('other');
}

# ---------------------------------------------------------------------------
# Proxy
# ---------------------------------------------------------------------------

my %connections;    # fileno of either side => connection
my $connection_count = 0;

# TLS alert, fatal access_denied.
my $TLS_DENIED = pack('C n n C C', 21, 0x0303, 2, 2, 49);

sub http_denied {
    my ($host) = @_;
    my $body = "Orkestrator's egress gateway refused this request: the host is not on this environment's network allowlist.\n";
    return "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\n"
        . "Content-Length: " . length($body) . "\r\nConnection: close\r\n\r\n$body";
}

sub drop_connection {
    my ($c, $hard) = @_;
    return if $c->{closed};
    $c->{closed} = 1;
    for my $side (qw(client upstream)) {
        my $fh = $c->{$side} or next;
        delete $connections{fileno($fh)};
        $hard ? hard_close($fh) : soft_close($fh);
    }
    $connection_count--;
}

# Sends a refusal the client can read, then closes.
sub refuse_connection {
    my ($c, $kind) = @_;
    count_refusal('connections');
    if ($c->{upstream}) {
        delete $connections{fileno($c->{upstream})};
        hard_close($c->{upstream});
        $c->{upstream} = undef;
    }
    my $message = $kind eq 'tls' ? $TLS_DENIED : $kind eq 'http' ? http_denied() : '';
    if (length $message) {
        # Best effort: a refusal is one small write on a fresh socket.
        syswrite($c->{client}, $message);
        shutdown($c->{client}, 1);
        drop_connection($c, 0);
    } else {
        drop_connection($c, 1);
    }
}

# (port, packed address) a redirected client asked for, or ().
sub original_destination {
    my ($client) = @_;
    my $original = getsockopt($client, IPPROTO_IP, SO_ORIGINAL_DST);
    return () unless $original && length($original) >= 16;
    # Perl returns its whole option buffer; the first 16 bytes are the
    # sockaddr_in. A plain copy, because unpack_sockaddr_in does not read
    # substr's lvalue.
    my $sockaddr = substr($original, 0, 16);
    my ($port, $ip) = eval { unpack_sockaddr_in($sockaddr) };
    return $ip ? ($port, $ip) : ();
}

# The packed address the client's connection arrived at, or undef.
sub arrival_address {
    my ($client) = @_;
    my $sockaddr = getsockname($client) or return undef;
    return (eval { unpack_sockaddr_in($sockaddr) })[1];
}

# The destination to relay an accepted connection to, or () to refuse it.
# `$named_only`: only an answer opened the destination.
sub relay_destination {
    my ($client, $named_only) = @_;
    my ($port, $ip) = original_destination($client) or return ();
    return () if inet_ntoa($ip) =~ /^127\./;
    # Only redirected connections proceed. One made straight to a listener
    # (or relayed back to it) names the listener itself; a remote service on
    # the same port number is at another address.
    my $here = arrival_address($client) // return ();
    return () if $ip eq $here && grep { $port == $opt{$_} } qw(proxy_port dns_port named_port);
    # The kernel's set can outlive what is known here, after an ipset failure:
    # an address no current answer accounts for is closed.
    return () if $named_only && !answer_open(inet_ntoa($ip) . ",tcp:$port");
    return ($port, $ip);
}

# `$named_only`: the destination is open only because an answer held it, so
# the connection must prove an allowed name before anything is relayed.
sub accept_connections {
    my ($listener, $named_only) = @_;
    while (1) {
        my $address = accept(my $client, $listener);
        last unless $address;
        my ($port, $ip) = $connection_count < MAX_CONNECTIONS ? relay_destination($client, $named_only) : ();
        if (!$ip) {
            hard_close($client);
            next;
        }
        nonblocking($client);
        setsockopt($client, SOL_SOCKET, SO_KEEPALIVE, 1);
        my $upstream = marked_socket(SOCK_STREAM, $named_only ? $opt{named_mark} : $opt{mark});
        if (!$upstream) {
            hard_close($client);
            next;
        }
        setsockopt($upstream, SOL_SOCKET, SO_KEEPALIVE, 1);
        my $connected = connect($upstream, pack_sockaddr_in($port, $ip));
        if (!$connected && $! != EINPROGRESS) {
            hard_close($upstream);
            hard_close($client);
            next;
        }
        my $c = {
            kind       => 'proxy',
            client     => $client,
            upstream   => $upstream,
            port       => $port,
            tuple      => inet_ntoa($ip) . ",tcp:$port",
            named_only => $named_only ? 1 : 0,
            connecting => $connected ? 0 : 1,
            classified => 0,
            peek       => '',
            to_upstream => '',
            to_client  => '',
            created    => time,
            first_byte => 0,
        };
        $connections{fileno($client)} = $c;
        $connections{fileno($upstream)} = $c;
        $connection_count++;
        update_masks($c);
    }
}

sub update_masks {
    my ($c) = @_;
    return if $c->{closed};
    my $client_mask = 0;
    $client_mask |= POLLIN if !$c->{client_eof}
        && (!$c->{classified} ? length($c->{peek}) < PEEK_LIMIT : length($c->{to_upstream}) < BUFFER_LIMIT);
    $client_mask |= POLLOUT if length $c->{to_client};
    $poll->mask($c->{client} => $client_mask);
    return unless $c->{upstream};
    my $upstream_mask = 0;
    if ($c->{connecting}) {
        $upstream_mask = POLLOUT;
    } else {
        $upstream_mask |= POLLIN if !$c->{upstream_eof} && length($c->{to_client}) < BUFFER_LIMIT
            && ($c->{classified} || !$c->{named_only});
        $upstream_mask |= POLLOUT if length $c->{to_upstream};
    }
    $poll->mask($c->{upstream} => $upstream_mask);
}

sub decide {
    my ($c, $final) = @_;
    my ($kind, $result, $name) = classify($c->{peek});
    refresh_names();
    $result //= '';
    if ($kind eq 'need' || $result eq 'need') {
        refuse_connection($c, $kind eq 'need' ? 'other' : $kind) if $final;
        return;
    }
    if ($kind eq 'other') {
        # Not TLS and not HTTP: only an explicitly named port carries it, and
        # only to an address the firewall's own lookups returned.
        if ($c->{port} == 443 || $c->{named_only}) {
            refuse_connection($c, 'other');
            learn_nameless($c);
            return;
        }
    } elsif ($result ne 'ok' || !name_allowed_on_port($name, $c->{port})) {
        return refuse_connection($c, $kind);
    } else {
        $c->{name} = $name;
        learn_named($name, $c->{port});
    }
    $c->{classified} = 1;
    if ($c->{named_only} && $kind eq 'http') {
        $c->{http} = { held => $c->{peek}, left => 0, next => 'head' };
        $c->{peek} = '';
        return relay_requests($c);
    }
    $c->{to_upstream} .= $c->{peek};
    $c->{peek} = '';
}

# ---------------------------------------------------------------------------
# Requests on a named-only connection
# ---------------------------------------------------------------------------

# A server behind a shared address picks the site from each request's Host, so
# on a named-only connection every plain HTTP request must ask for the name
# the connection was allowed for. That takes finding where each request ends
# exactly as the server will, so the framing is read strictly: a request a
# server could end elsewhere (a bare CR or LF, a folded or malformed field,
# two lengths, a length beside a chunked body, chunk extensions or trailers)
# is refused, and so is whatever follows a switch to another protocol.

# (bytes in the request's head, its body's length or 'chunked') for a buffer
# that holds a whole head, or () when its framing is not beyond doubt.
sub request_frame {
    my ($buffer) = @_;
    my ($blank) = $buffer =~ /^((?:\r\n)*)/;
    my $end = index($buffer, "\r\n\r\n", length $blank);
    return () if $end < 0;
    my ($line, @fields) = split /\r\n/, substr($buffer, length $blank, $end - length $blank);
    return () unless defined $line
        && $line =~ m{^[!#\$%&'*+.^_`|~0-9A-Za-z-]+ [^\x00-\x20\x7f]+ HTTP/1\.([01])\z};
    my $minor = $1;
    my (@lengths, @encodings);
    for my $field (@fields) {
        my ($name, $value) = $field =~ /^([!#\$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([^\x00-\x08\x0a-\x1f\x7f]*)\z/
            or return ();
        $value =~ s/[ \t]+\z//;
        push @lengths, $value if lc $name eq 'content-length';
        push @encodings, lc $value if lc $name eq 'transfer-encoding';
    }
    return () if @lengths + @encodings > 1;
    return () if @encodings && ($encodings[0] ne 'chunked' || !$minor);
    return () if @lengths && $lengths[0] !~ /^[0-9]{1,15}\z/;
    return ($end + 4, @encodings ? 'chunked' : @lengths ? $lengths[0] + 0 : 0);
}

# Queues what the client sent, as far as it belongs to requests that were
# checked. A head, a chunk's size line and the line end after a chunk's data
# are held until they are whole.
sub relay_requests {
    my ($c) = @_;
    my $http = $c->{http};
    while (length $http->{held}) {
        my $size;
        if ($http->{left}) {
            $size = $http->{left} < length $http->{held} ? $http->{left} : length $http->{held};
            $http->{left} -= $size;
        } elsif ($http->{next} eq 'head') {
            my ($result, $name) = http_host($http->{held});
            return if $result eq 'need' && length($http->{held}) < PEEK_LIMIT;
            my $body;
            ($size, $body) = request_frame($http->{held}) if $result eq 'ok' && $name eq $c->{name};
            return refuse_request($c) unless defined $size;
            if ($body eq 'chunked') { $http->{next} = 'size'; } else { $http->{left} = $body; }
        } elsif ($http->{next} eq 'size') {
            return if $http->{held} =~ /^[0-9A-Fa-f]{1,8}\r?\z/;
            return refuse_request($c) unless $http->{held} =~ /^([0-9A-Fa-f]{1,8})\r\n/;
            $size = length($1) + 2;
            $http->{left} = hex $1;
            $http->{next} = $http->{left} ? 'data end' : 'body end';
            # The size line goes out first; what it announces follows.
            $c->{to_upstream} .= substr($http->{held}, 0, $size, '');
            next;
        } else {
            return if $http->{held} eq "\r";
            return refuse_request($c) unless substr($http->{held}, 0, 2) eq "\r\n";
            $size = 2;
            $http->{next} = $http->{next} eq 'data end' ? 'size' : 'head';
        }
        $c->{to_upstream} .= substr($http->{held}, 0, $size, '');
        $http->{relayed} = 1;
    }
}

# The first request gets a refusal the client can read. After one was relayed
# a reply here could be taken for the server's answer to it, so the connection
# instead ends as if the client had finished sending: the server gets what was
# already checked, and the client its answers and then the end.
sub refuse_request {
    my ($c) = @_;
    my $http = $c->{http};
    return refuse_connection($c, 'http') unless $http->{relayed};
    count_refusal('connections');
    $http->{held} = '';
    $http->{refused} = 1;
    $c->{client_eof} = 1;
}

sub finish_half_close {
    my ($c) = @_;
    return if $c->{closed};
    if ($c->{client_eof} && $c->{classified} && !length($c->{to_upstream}) && !$c->{upstream_shut}
        && $c->{upstream} && !$c->{connecting}) {
        shutdown($c->{upstream}, 1);
        $c->{upstream_shut} = 1;
    }
    if ($c->{upstream_eof} && !length($c->{to_client}) && !$c->{client_shut}) {
        shutdown($c->{client}, 1);
        $c->{client_shut} = 1;
    }
    drop_connection($c, 0) if $c->{client_shut} && ($c->{upstream_shut} || !$c->{classified});
}

sub proxy_event {
    my ($c, $fh, $events) = @_;
    my $is_client = fileno($fh) == fileno($c->{client});
    if ($events & (POLLERR | POLLNVAL)) {
        return drop_connection($c, 1);
    }
    if (!$is_client && $c->{connecting}) {
        return unless $events & (POLLOUT | POLLHUP);
        my $error = unpack('i', getsockopt($fh, SOL_SOCKET, SO_ERROR) // pack('i', 1));
        return drop_connection($c, 1) if $error;
        $c->{connecting} = 0;
    }
    if ($events & POLLOUT) {
        my $buffer = $is_client ? \$c->{to_client} : \$c->{to_upstream};
        if (length $$buffer) {
            my $written = syswrite($fh, $$buffer);
            if (!defined $written) {
                return drop_connection($c, 1) unless transient();
            } else {
                substr($$buffer, 0, $written, '');
            }
        }
    }
    if ($events & (POLLIN | POLLHUP)) {
        # A hangup is reported unasked. Nothing may be read from this server
        # before the client's name is checked, so the connection just ends.
        return drop_connection($c, 1) if !$is_client && $c->{named_only} && !$c->{classified};
        my $read = sysread($fh, my $data, READ_CHUNK);
        if (!defined $read) {
            return drop_connection($c, 1) unless transient();
        } elsif ($read == 0) {
            if ($is_client) {
                $c->{client_eof} = 1;
                decide($c, 1) unless $c->{classified};
            } else {
                $c->{upstream_eof} = 1;
            }
        } elsif ($is_client) {
            if ($c->{http}) {
                unless ($c->{http}{refused}) {
                    $c->{http}{held} .= $data;
                    relay_requests($c);
                }
            } elsif ($c->{classified}) {
                $c->{to_upstream} .= $data;
            } else {
                $c->{first_byte} ||= time;
                $c->{peek} .= $data;
                decide($c, length($c->{peek}) >= PEEK_LIMIT);
            }
        } else {
            # Server-first protocols (a database banner) reach the client
            # while its first bytes are still awaited and checked.
            $c->{to_client} .= $data;
        }
    }
    return if $c->{closed};
    finish_half_close($c);
    update_masks($c);
}

# Snapshot and deduplicate before a callback removes either side of a pair.
# A maintenance failure closes that connection, never the whole worker.
sub maintain_connections {
    my ($kind, $action) = @_;
    my %seen;
    my @snapshot = values %connections;
    for my $c (@snapshot) {
        next if !defined $c || $seen{$c}++ || $c->{closed} || $c->{kind} ne $kind;
        eval { $action->($c); 1 } or do {
            $kind eq 'proxy' ? drop_connection($c, 1) : dns_tcp_drop($c);
        };
    }
}

sub expire_connections {
    my $now = time;
    maintain_connections('proxy', sub {
        my ($c) = @_;
        return if $c->{classified};
        if ($c->{first_byte}) {
            decide($c, 1) if $now - $c->{first_byte} > CLASSIFY_TIMEOUT;
        } elsif ($c->{port} == 443) {
            refuse_connection($c, 'other') if $now - $c->{created} > FIRST_BYTE_TIMEOUT;
        } elsif ($c->{named_only} && $now - $c->{created} > NAMED_FIRST_BYTE_TIMEOUT) {
            # A client that waits for the server to speak first.
            refuse_connection($c, 'other');
            learn_nameless($c);
        }
    });
}

# A name that left loses its open connections, as an address leaving the set.
sub revoke_connections {
    maintain_connections('proxy', sub {
        my ($c) = @_;
        drop_connection($c, 1) if defined $c->{name} && !name_allowed_on_port($c->{name}, $c->{port});
    });
}

# ---------------------------------------------------------------------------
# Answer addresses
# ---------------------------------------------------------------------------

# The tuples (`address,tcp:port`) that answers opened, as the kernel's
# --answers set holds them. Each entry has a kernel timeout, so an address no
# longer handed out leaves on its own even if this worker dies; an open
# connection is unaffected, because the firewall accepts tracked connections
# before it looks at the set. The set is this daemon's alone: a refresh
# rebuilds and swaps the firewall's own set beside it.
#
# Several names can share a tuple. Each keeps its own deadline, the end of the
# lifetime its last answer gave, and the tuple is open while one is left.
# `until` is the timeout the kernel was last given.
my %answers;              # tuple => { until, confirmed, names => { name => deadline } }
my $answers_reset = 1;    # the kernel's set may hold tuples %answers does not
my $answers_paused = 0;   # no new tuples before this time
my $answers_swept = 0;    # when tuples due a renewal were last looked for

# An allowed name's ports by what clients speak there ("name\ttcp:port").
my %nameless_ports;       # => until when answers do not open it (learn_nameless)
my %named_ports;          # => 1 once a connection there asked for the name

sub monotonic { return clock_gettime(CLOCK_MONOTONIC); }

# Never opened by an answer: addresses that are not a public host. That is
# this host and its networks, and the cloud metadata services, which all
# answer on link-local, shared or special-purpose addresses except Azure's.
my @CLOSED_RANGES = map {
    my ($base, $bits) = split m{/};
    my $mask = (0xffffffff << (32 - $bits)) & 0xffffffff;
    [unpack('N', inet_aton($base)) & $mask, $mask];
} qw(
    0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12
    192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15
    198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4 168.63.129.16/32
);

# The namespace's own networks, which a Docker host may take from any range.
# /proc/net/route prints each address as a host-order word. Until they have
# been read no address can be called public, and answers open nothing.
my @local_networks;
my $networks_known = 0;

sub load_local_networks {
    my ($file) = @_;
    $networks_known = 0;
    @local_networks = ();
    open(my $fh, '<', $file) or return 0;
    while (my $line = <$fh>) {
        my @field = split ' ', $line;
        next unless @field >= 8 && $field[1] =~ /^[0-9A-F]{8}$/ && $field[7] =~ /^[0-9A-F]{8}$/;
        my ($network, $mask) = map { unpack('N', pack('L', hex $_)) } @field[1, 7];
        # On-link only: the default route and a route through a gateway (0x2)
        # lead to other hosts.
        push @local_networks, [$network, $mask] if $mask && !(hex($field[3]) & 0x2);
    }
    close $fh;
    # The gateway is always on a network, so a table without one was not read.
    $networks_known = @local_networks ? 1 : 0;
    return $networks_known;
}

sub public_address {
    my ($packed) = @_;
    my $address = unpack('N', $packed);
    return !grep { ($address & $_->[1]) == $_->[0] } @CLOSED_RANGES, @local_networks;
}

# (name in lower-case wire form, offset after it), or () when it is malformed.
sub wire_name {
    my ($message, $at) = @_;
    my ($name, $after, $limit) = ('', undef, $at);
    while (1) {
        return () if $at >= length($message);
        my $size = ord(substr($message, $at, 1));
        if ($size >= 0xc0) {
            return () if $at + 2 > length($message);
            my $target = unpack('n', substr($message, $at, 2)) & 0x3fff;
            $after //= $at + 2;
            # Each pointer goes further back, so a loop is impossible.
            return () if $target >= $limit;
            $at = $limit = $target;
            next;
        }
        return () if $size > 63 || $at + 1 + $size > length($message);
        $name .= lc substr($message, $at, 1 + $size);
        return () if length($name) > 255;
        $at += 1 + $size;
        return ($name, $after // $at) if $size == 0;
    }
}

# [packed address, TTL] for every address an answer gives the name its
# question asks for, directly or through CNAMEs in the same answer. Nothing
# from an answer that is an error, malformed or not about an address.
sub answer_addresses {
    my ($message, $question_end) = @_;
    my (undef, $flags, undef, $count) = unpack('n4', $message);
    return () if $flags & 0x780f;
    my ($type, $class) = unpack('n n', substr($message, $question_end - 4, 4));
    return () unless $type == 1 && $class == 1;
    return () if $count > ANSWER_RECORDS;
    my ($name) = wire_name($message, 12) or return ();
    my ($at, %alias, @records) = ($question_end);
    for (1 .. $count) {
        my ($owner, $after) = wire_name($message, $at) or return ();
        return () if $after + 10 > length($message);
        my ($record_type, $record_class, $ttl, $size) = unpack('n n N n', substr($message, $after, 10));
        $at = $after + 10 + $size;
        return () if $at > length($message);
        next unless $record_class == 1;
        if ($record_type == 1) {
            return () unless $size == 4;
            push @records, [$owner, substr($message, $after + 10, 4), $ttl & 0x80000000 ? 0 : $ttl];
        } elsif ($record_type == 5) {
            my ($target, $end) = wire_name($message, $after + 10) or return ();
            return () unless $end == $at;
            $alias{$owner} = $target;
        }
    }
    my %asked;
    while (defined $name && !$asked{$name}) {
        $asked{$name} = 1;
        $name = $alias{$name};
    }
    return map { [@$_[1, 2]] } grep { $asked{$_->[0]} } @records;
}

my @killed_ipsets;    # pids of ipset calls that were killed and not yet reaped

sub reap_ipsets {
    @killed_ipsets = grep { waitpid($_, WNOHANG) == 0 } @killed_ipsets;
}

# Runs one `ipset restore`. Writing to it and waiting for it share one short
# deadline, because nothing is relayed meanwhile. True when every line was
# applied.
sub ipset_restore {
    my ($text) = @_;
    my $deadline = monotonic() + IPSET_TIMEOUT;
    reap_ipsets();
    pipe(my $reader, my $writer) or return 0;
    nonblocking($writer);
    my $pid = fork();
    return 0 unless defined $pid;
    if ($pid == 0) {
        open(STDIN, '<&', $reader) or POSIX::_exit(127);
        close $writer;
        no warnings 'exec';
        exec { $opt{ipset} } 'ipset', '-exist', 'restore';
        POSIX::_exit(127);
    }
    close $reader;
    my $sent = 0;
    while ($sent < length $text && monotonic() <= $deadline) {
        my $written = syswrite($writer, $text, length($text) - $sent, $sent);
        if (defined $written) { $sent += $written; next; }
        last unless transient();
        # The pipe is full: wait until the child reads, or look again shortly.
        my $writable = '';
        vec($writable, fileno($writer), 1) = 1;
        select undef, $writable, undef, 0.01;
    }
    if ($sent == length $text) {
        close $writer;
        while (1) {
            my $done = waitpid($pid, WNOHANG);
            return $? == 0 if $done == $pid;
            return 0 if $done < 0;
            last if monotonic() > $deadline;
            select undef, undef, undef, 0.001;
        }
    }
    # Killed before the pipe closes, so a cut-off line is not run. A process
    # inside a system call ends later, so it is not waited for here.
    kill 'KILL', $pid;
    push @killed_ipsets, $pid;
    return 0;
}

# Applies lines to the --answers set. After a failure what the set holds is
# unknown, so it is forgotten here, which closes every tuple to new
# connections (answer_open), and emptied by the next call that works.
sub change_answers {
    my (@lines) = @_;
    unshift @lines, "flush $opt{answers}\n" if $answers_reset;
    while (my @batch = splice(@lines, 0, IPSET_LINES)) {
        next if ipset_restore(join('', @batch));
        %answers = ();
        $answers_reset = 1;
        $answers_paused = monotonic() + IPSET_PAUSE;
        return 0;
    }
    $answers_reset = 0;
    return 1;
}

# Whether a new connection to a tuple of the kernel's set may be relayed.
sub answer_open {
    my ($tuple) = @_;
    my $held = $answers{$tuple} or return 0;
    return $held->{until} > monotonic() ? 1 : 0;
}

# When the last of a tuple's names lets go of it; 0 when none is left.
sub answer_deadline {
    my ($held) = @_;
    my $last = 0;
    for my $deadline (values %{$held->{names}}) { $last = $deadline if $deadline > $last; }
    return $last;
}

# Forgets names past their deadline, and tuples left without one: the kernel's
# timeout is never later than the last deadline, so it has closed them.
sub drop_expired_answers {
    my ($now) = @_;
    for my $tuple (keys %answers) {
        my $names = $answers{$tuple}{names};
        delete @$names{grep { $names->{$_} <= $now } keys %$names};
        delete $answers{$tuple} unless %$names;
    }
}

# Takes names off a tuple. True when the kernel must be told (settle_answers):
# no name is left, or the ones left let go of it sooner.
sub disown_answer {
    my ($tuple, @names) = @_;
    my $held = $answers{$tuple};
    delete @{$held->{names}}{@names};
    return $held->{until} > answer_deadline($held);
}

# Writes tuples to the kernel as their names now have them.
sub settle_answers {
    my ($now, @tuples) = @_;
    my (@close, @open);
    for my $tuple (@tuples) {
        my $held = $answers{$tuple};
        my $deadline = answer_deadline($held);
        if ($deadline <= $now) {
            push @close, "del $opt{answers} $tuple\n";
            delete $answers{$tuple};
            next;
        }
        my $timeout = sprintf('%.0f', $deadline - $now);
        push @open, "add $opt{answers} $tuple timeout " . ($timeout < 1 ? 1 : $timeout) . "\n";
        @$held{qw(until confirmed)} = ($deadline, 1);
    }
    return change_answers(@close, @open) if @close || @open || $answers_reset;
    return 1;
}

# The first `$count` tuples to give up, soonest to expire first.
sub soonest_answers {
    my ($count, $deadline, @tuples) = @_;
    return () if $count <= 0;
    my %until = map { $_ => $deadline->($_) } @tuples;
    my @order = sort { $until{$a} <=> $until{$b} || $a cmp $b } @tuples;
    return splice(@order, 0, $count);
}

# Opens the public addresses of an answer to an allowlist entry, before the
# answer is relayed, so the client can connect as soon as it reads it. When
# this cannot be done the answer still goes out and the address stays closed.
sub admit_answer {
    my ($name, $message, $question_end) = @_;
    # An entry's own TCP ports. A name that is only staged for lookups, one
    # allowed for UDP alone and GitHub's built-in names have none.
    return unless defined $name && $tcp_ports{$name};
    my $now = monotonic();
    return if $now < $answers_paused || !$networks_known;
    my @ports = grep { ($nameless_ports{"$name\ttcp:$_"} // 0) <= $now } @{$tcp_ports{$name}};
    my @found = grep { public_address($_->[0]) } answer_addresses($message, $question_end);
    splice(@found, ANSWER_ADDRESSES) if @found > ANSWER_ADDRESSES;
    my %wanted;    # tuple => deadline
    for my $record (@found) {
        my ($address, $ttl) = @$record;
        my $life = $ttl < ANSWER_MIN_LIFE ? ANSWER_MIN_LIFE : $ttl > ANSWER_MAX_LIFE ? ANSWER_MAX_LIFE : $ttl;
        for my $port (@ports) {
            my $tuple = inet_ntoa($address) . ",tcp:$port";
            last if keys(%wanted) >= ANSWERS_PER_NAME && !$wanted{$tuple};
            $wanted{$tuple} = $now + $life if ($wanted{$tuple} // 0) < $now + $life;
        }
    }
    return unless %wanted;
    drop_expired_answers($now);

    # Past its own bound the name gives up what it would lose first. Another
    # name's hold on the same tuple stays. Past the bound of the set a tuple
    # goes for every name.
    my %changed;
    my @others = grep { !$wanted{$_} && $answers{$_}{names}{$name} } keys %answers;
    for my $tuple (soonest_answers(@others + keys(%wanted) - ANSWERS_PER_NAME,
            sub { $answers{$_[0]}{names}{$name} }, @others)) {
        $changed{$tuple} = 1 if disown_answer($tuple, $name);
    }
    my @kept = grep { !$wanted{$_} && %{$answers{$_}{names}} } keys %answers;
    for my $tuple (soonest_answers(@kept + keys(%wanted) - MAX_ANSWERS,
            sub { answer_deadline($answers{$_[0]}) }, @kept)) {
        $answers{$tuple}{names} = {};
        $changed{$tuple} = 1;
    }

    # An answer that comes back soon is not written again at once. The tuple
    # is renewed before it runs out instead (maintain_answers).
    for my $tuple (keys %wanted) {
        my $held = $answers{$tuple} //= { until => 0, confirmed => 0, names => {} };
        $held->{names}{$name} = $wanted{$tuple} if ($held->{names}{$name} // 0) < $wanted{$tuple};
        $changed{$tuple} = 1 if !$held->{confirmed} || $held->{until} < $wanted{$tuple} - ANSWER_RENEW;
    }
    settle_answers($now, sort keys %changed) if %changed;
}

# Every second: empties a set left unknown by a failure, without waiting for a
# lookup or an edit, reads the namespace's networks if that failed, and renews
# the tuples whose last answer outlives the timeout the kernel holds.
sub maintain_answers {
    my $now = monotonic();
    reap_ipsets();
    load_local_networks($opt{routes}) unless $networks_known;
    return if $now < $answers_paused;
    return change_answers() if $answers_reset;
    return if $now - $answers_swept < ANSWER_SWEEP;
    $answers_swept = $now;
    drop_expired_answers($now);
    my @due = grep {
        $answers{$_}{until} <= $now + ANSWER_RENEW && $answers{$_}{until} < answer_deadline($answers{$_})
    } keys %answers;
    settle_answers($now, sort @due) if @due;
}

# After an edit: closes the tuples no remaining entry asks for. The rest are
# written again by their next answer, since the firewall's setup, which also
# rewrites the names, starts from an empty set.
sub prune_answers {
    my $now = monotonic();
    $answers_paused = 0;
    for my $learned (\%nameless_ports, \%named_ports) {
        delete @$learned{grep { !$allowed_ports{$_} } keys %$learned};
    }
    drop_expired_answers($now);
    my @changed;
    for my $tuple (sort keys %answers) {
        my $held = $answers{$tuple};
        my ($spec) = $tuple =~ /,(.*)$/;
        $held->{confirmed} = 0;
        my @gone = grep { !$allowed_ports{"$_\t$spec"} } keys %{$held->{names}};
        push @changed, $tuple if @gone && disown_answer($tuple, @gone);
    }
    # Also with nothing to close, when an earlier failure left a set to empty.
    settle_answers($now, @changed);
}

# A connection asked for this name on this port, so its clients speak TLS or
# HTTP there, whatever a stray connection does.
sub learn_named {
    my ($name, $port) = @_;
    my $entry = "$name\ttcp:$port";
    return unless $allowed_ports{$entry};
    $named_ports{$entry} = 1;
    delete $nameless_ports{$entry};
}

# A connection refused because its protocol names no site (SSH, a database)
# can never work at an address only an answer opened. Such an address is
# better closed: the client is then rejected at once and goes on to one the
# firewall looked up itself. So answers stop opening this port for the names
# that led here, for a time, unless a client has asked for the name there.
sub learn_nameless {
    my ($c) = @_;
    return unless $c->{named_only} && $c->{port} != 443;
    my $held = $answers{$c->{tuple} // ''} or return;
    my $now = monotonic();
    my $spec = "tcp:$c->{port}";
    my @names = grep { !$named_ports{"$_\t$spec"} } keys %{$held->{names}};
    return unless @names;
    $nameless_ports{"$_\t$spec"} = $now + NAMELESS_LIFE for @names;
    my @changed;
    for my $tuple (sort keys %answers) {
        next unless $tuple =~ /,\Q$spec\E$/;
        my @gone = grep { $answers{$tuple}{names}{$_} } @names;
        push @changed, $tuple if @gone && disown_answer($tuple, @gone);
    }
    settle_answers($now, @changed) if @changed;
}

# ---------------------------------------------------------------------------
# DNS
# ---------------------------------------------------------------------------

my %pending;    # upstream query id => query in flight
my $dns_tcp_count = 0;

# (id, flags, name, question end, has EDNS) or () for a message that is not
# one ordinary query.
sub parse_query {
    my ($message) = @_;
    return () if length($message) < 17;
    my ($id, $flags, $qd, $an, $ns, $ar) = unpack('n6', $message);
    return () if ($flags & 0x8000) || $qd != 1;
    my ($at, $total, @labels) = (12, 0);
    while (1) {
        return () if $at >= length($message);
        my $size = ord(substr($message, $at, 1));
        $at++;
        last if $size == 0;
        return () if $size > 63 || ($total += $size + 1) > 255 || $at + $size > length($message);
        push @labels, substr($message, $at, $size);
        $at += $size;
    }
    return () if $at + 4 > length($message);
    $at += 4;
    my $name = @labels && !grep({ /[^A-Za-z0-9_-]/ } @labels) ? normal_name(join('.', @labels)) : undef;
    my $edns = $an == 0 && $ns == 0 && $ar >= 1 && length($message) >= $at + 11
        && substr($message, $at, 1) eq "\0" && unpack('n', substr($message, $at + 1, 2)) == 41;
    return ($id, $flags, $name, $at, $edns ? 1 : 0);
}

sub dns_answer {
    my ($message, $flags, $question_end, $edns, $rcode) = @_;
    my $id = unpack('n', $message);
    my $reply_flags = 0x8000 | ($flags & 0x7900) | 0x0080 | $rcode;
    my $reply = pack('n6', $id, $reply_flags, 1, 0, 0, $edns ? 1 : 0)
        . substr($message, 12, $question_end - 12);
    if ($edns) {
        my $ede = pack('n', $rcode == 5 ? 18 : 22)
            . ($rcode == 5 ? "not on this environment's network allowlist (Orkestrator egress gateway)" : 'no resolver answered');
        my $option = pack('n n', 15, length $ede) . $ede;
        $reply .= pack('C n n N n', 0, 41, 1232, 0, length $option) . $option;
    }
    return $reply;
}

# The resolvers a query may go to, or () when it is refused. An allowed
# query goes where it was sent: one sent to Docker's resolver (it arrives
# over loopback) to that resolver, one sent anywhere else to the upstreams.
# Docker relays a name it does not hold to its upstreams from this
# namespace, and that relay is redirected here as an off-loopback query, so
# it can never be sent back to Docker: no loop. Docker's own names are
# answered only for a query sent to Docker's resolver.
sub query_resolvers {
    my ($name, $from_loopback) = @_;
    return () unless defined $name;
    if (docker_name($name)) {
        return $from_loopback ? @docker_resolvers : ();
    }
    return () unless $allowed_names{$name} || github_name($name);
    return $from_loopback ? @docker_resolvers : @external_resolvers;
}

sub random_word {
    open(my $random, '<', '/dev/urandom') or die "random: $!\n";
    read($random, my $bytes, 2) == 2 or die "random read: $!\n";
    close $random;
    return unpack('n', $bytes);
}

# Source ports for the daemon's own UDP queries, outside the range the kernel
# gives clients. The workload and the firewall's checks share this namespace
# and its connection tracking, and a UDP flow stays tracked for 30 seconds or
# more after its socket closed. A client given the port of such a flow, asking
# the same resolver, would be taken for a part of it: not redirected here, and
# rejected because it carries no mark.
my ($query_port_first, $query_port_count) = (0, 0);

sub load_query_ports {
    my ($file) = @_;
    ($query_port_first, $query_port_count) = (0, 0);
    open(my $fh, '<', $file) or return;
    my $line = <$fh> // '';
    close $fh;
    my ($low, $high) = $line =~ /^(\d{1,5})\s+(\d{1,5})\s*$/ or return;
    my ($below, $above) = ($low - QUERY_PORT_FLOOR, 65535 - $high);
    my ($first, $count) = $below >= $above ? (QUERY_PORT_FLOOR, $below) : ($high + 1, $above);
    ($query_port_first, $query_port_count) = ($first, $count) if $count >= QUERY_PORTS_MIN;
}

# Without a free port, or a range to take one from, the kernel picks.
sub bind_query_port {
    my ($fh) = @_;
    return unless $query_port_count;
    for (1 .. QUERY_PORT_TRIES) {
        my $port = $query_port_first + random_word() % $query_port_count;
        return if bind($fh, pack_sockaddr_in($port, INADDR_ANY));
    }
}

my $dns_udp;
my %udp_sockets; # fileno of a connected query socket => upstream id

sub dns_udp_query {
    while (1) {
        my $from = recv($dns_udp, my $message, 4096, 0);
        last unless defined $from && length $from;
        my ($id, $flags, $name, $question_end, $edns) = parse_query($message);
        next unless defined $id;
        refresh_names();
        my ($port, $address) = unpack_sockaddr_in($from);
        my @resolvers = query_resolvers($name, inet_ntoa($address) =~ /^127\./);
        if (!@resolvers || ($flags & 0x7800)) {
            count_refusal('queries');
            send($dns_udp, dns_answer($message, $flags, $question_end, $edns, 5), 0, $from);
            next;
        }
        next if keys(%pending) >= MAX_PENDING_DNS;
        my $upstream_id;
        do { $upstream_id = random_word(); } while exists $pending{$upstream_id};
        $pending{$upstream_id} = {
            client => $from, id => $id, name => $name, message => $message, flags => $flags,
            question_end => $question_end, edns => $edns,
            resolvers => \@resolvers, attempt => 0, sent => time,
        };
        dns_send($upstream_id);
    }
}

sub close_query_socket {
    my ($query) = @_;
    if (my $fh = delete $query->{socket}) {
        delete $udp_sockets{fileno($fh)};
        soft_close($fh);
    }
}

sub dns_send {
    my ($upstream_id) = @_;
    my $query = $pending{$upstream_id};
    close_query_socket($query);
    my $resolver = $query->{resolvers}[$query->{attempt}];
    my $message = pack('n', $upstream_id) . substr($query->{message}, 2);
    $query->{sent} = time;
    my $fh = marked_socket(SOCK_DGRAM) or return;
    # A separate connected socket supplies a fresh random port and lets
    # the kernel reject datagrams from any other resolver endpoint.
    bind_query_port($fh);
    unless (connect($fh, pack_sockaddr_in(53, inet_aton($resolver)))) {
        soft_close($fh);
        return;
    }
    $query->{socket} = $fh;
    $udp_sockets{fileno($fh)} = $upstream_id;
    $poll->mask($fh => POLLIN);
    send($fh, $message, 0);
}

sub dns_response_matches {
    my ($message, $query, $id) = @_;
    return 0 if length($message) < $query->{question_end};
    my ($reply_id, $flags, $questions) = unpack('n3', $message);
    return $reply_id == $id && ($flags & 0x8000) && $questions == 1
        && ($flags & 0x7800) == ($query->{flags} & 0x7800)
        && substr($message, 12, $query->{question_end} - 12)
            eq substr($query->{message}, 12, $query->{question_end} - 12);
}

sub dns_udp_answer {
    my ($fh) = @_;
    my $upstream_id = $udp_sockets{fileno($fh)};
    my $query = $pending{$upstream_id} or return;
    while (1) {
        my $from = recv($fh, my $message, 65535, 0);
        last unless defined $from && length $from;
        my ($port, $address) = unpack_sockaddr_in($from);
        next unless $port == 53 && inet_ntoa($address) eq $query->{resolvers}[$query->{attempt}];
        next unless dns_response_matches($message, $query, $upstream_id);
        delete $pending{$upstream_id};
        close_query_socket($query);
        admit_answer($query->{name}, $message, $query->{question_end});
        send($dns_udp, pack('n', $query->{id}) . substr($message, 2), 0, $query->{client});
        last;
    }
}

sub expire_queries {
    my $now = time;
    for my $upstream_id (keys %pending) {
        my $query = $pending{$upstream_id};
        next if $now - $query->{sent} < DNS_TIMEOUT;
        if (++$query->{attempt} < @{$query->{resolvers}}) {
            dns_send($upstream_id);
            next;
        }
        delete $pending{$upstream_id};
        close_query_socket($query);
        send($dns_udp, dns_answer($query->{message}, $query->{flags}, $query->{question_end}, $query->{edns}, 2),
            0, $query->{client});
    }
}

# DNS over TCP: one query at a time per client, each to its own upstream
# connection, so a refusal can never interleave with a relayed answer.
sub accept_dns_tcp {
    my ($listener) = @_;
    while (1) {
        my $address = accept(my $client, $listener);
        last unless $address;
        if ($dns_tcp_count >= MAX_DNS_TCP) {
            hard_close($client);
            next;
        }
        my ($port, $ip) = unpack_sockaddr_in($address);
        nonblocking($client);
        my $c = {
            kind => 'dns', client => $client, inbound => '', to_client => '', to_upstream => '',
            from_loopback => inet_ntoa($ip) =~ /^127\./ ? 1 : 0, deadline => time + DNS_TCP_TIMEOUT,
        };
        $connections{fileno($client)} = $c;
        $dns_tcp_count++;
        dns_tcp_masks($c);
    }
}

sub dns_tcp_drop {
    my ($c) = @_;
    return if $c->{closed};
    $c->{closed} = 1;
    for my $side (qw(client upstream)) {
        my $fh = $c->{$side} or next;
        delete $connections{fileno($fh)};
        soft_close($fh);
    }
    $dns_tcp_count--;
}

sub dns_tcp_masks {
    my ($c) = @_;
    return if $c->{closed};
    my $reading = !$c->{eof} && !$c->{upstream} && !length($c->{to_client})
        && length($c->{inbound}) < 65537;
    $poll->mask($c->{client} => ($reading ? POLLIN : 0) | (length $c->{to_client} ? POLLOUT : 0));
    if ($c->{upstream}) {
        $poll->mask($c->{upstream} => $c->{connecting} || length $c->{to_upstream} ? POLLOUT : POLLIN);
    }
}

sub dns_tcp_next {
    my ($c) = @_;
    # One outstanding response per client bounds the output to one DNS frame
    # (65535-byte payload plus its length), including a non-reading client.
    return if $c->{upstream} || length($c->{to_client}) || length($c->{inbound}) < 2;
    my $size = unpack('n', $c->{inbound});
    return if length($c->{inbound}) < 2 + $size;
    my $message = substr($c->{inbound}, 2, $size);
    substr($c->{inbound}, 0, 2 + $size, '');
    $c->{deadline} = time + DNS_TCP_TIMEOUT;
    my ($id, $flags, $name, $question_end, $edns) = parse_query($message);
    return dns_tcp_drop($c) unless defined $id;
    refresh_names();
    my @resolvers = query_resolvers($name, $c->{from_loopback});
    if (!@resolvers || ($flags & 0x7800)) {
        count_refusal('queries');
        my $reply = dns_answer($message, $flags, $question_end, $edns, 5);
        $c->{to_client} .= pack('n', length $reply) . $reply;
        return;
    }
    $c->{query} = { name => $name, message => $message, flags => $flags, question_end => $question_end, edns => $edns };
    $c->{resolvers} = \@resolvers;
    $c->{attempt} = 0;
    dns_tcp_attempt($c);
}

sub dns_tcp_attempt {
    my ($c) = @_;
    if (my $old = delete $c->{upstream}) {
        delete $connections{fileno($old)};
        soft_close($old);
    }
    my $q = $c->{query};
    while ($c->{attempt} < @{$c->{resolvers}}) {
        my $resolver = $c->{resolvers}[$c->{attempt}++];
        my $upstream = marked_socket(SOCK_STREAM);
        next unless $upstream;
        my $connected = connect($upstream, pack_sockaddr_in(53, inet_aton($resolver)));
        if (!$connected && $! != EINPROGRESS) { soft_close($upstream); next; }
        $c->{upstream} = $upstream;
        $c->{connecting} = $connected ? 0 : 1;
        $c->{to_upstream} = pack('n', length $q->{message}) . $q->{message};
        $c->{answer} = '';
        $c->{deadline} = time + DNS_TIMEOUT;
        $connections{fileno($upstream)} = $c;
        dns_tcp_masks($c);
        return;
    }
    my $reply = dns_answer($q->{message}, $q->{flags}, $q->{question_end}, $q->{edns}, 2);
    $c->{to_client} .= pack('n', length $reply) . $reply;
    delete $c->{query};
    $c->{deadline} = time + DNS_TCP_TIMEOUT;
    dns_tcp_masks($c);
}

sub transient { return $! == EAGAIN || $! == EWOULDBLOCK || $! == EINTR; }

sub dns_tcp_event {
    my ($c, $fh, $events) = @_;
    return $fh == $c->{client} ? dns_tcp_drop($c) : dns_tcp_attempt($c) if $events & (POLLERR | POLLNVAL);
    if ($fh == $c->{client}) {
        if (($events & POLLOUT) && length $c->{to_client}) {
            my $written = syswrite($fh, $c->{to_client});
            return dns_tcp_drop($c) unless defined $written || transient();
            substr($c->{to_client}, 0, $written, '') if $written;
        }
        if (!$c->{eof} && !$c->{upstream} && !length($c->{to_client})
            && length($c->{inbound}) < 65537 && ($events & (POLLIN | POLLHUP))) {
            my $read = sysread($fh, my $data, READ_CHUNK);
            if (defined $read && $read == 0) {
                $c->{eof} = 1;
            } elsif ($read) {
                $c->{inbound} .= $data;
            } elsif (!transient()) {
                return dns_tcp_drop($c);
            }
        }
    } else {
        if ($c->{connecting}) {
            my $error = unpack('i', getsockopt($fh, SOL_SOCKET, SO_ERROR) // pack('i', 1));
            return dns_tcp_attempt($c) if $error;
            $c->{connecting} = 0;
        }
        if (length $c->{to_upstream}) {
            my $written = syswrite($fh, $c->{to_upstream});
            return dns_tcp_attempt($c) unless defined $written || transient();
            substr($c->{to_upstream}, 0, $written, '') if $written;
        } elsif ($events & (POLLIN | POLLHUP)) {
            my $read = sysread($fh, my $data, READ_CHUNK);
            return dns_tcp_attempt($c) if defined $read && $read == 0;
            return dns_tcp_attempt($c) if !defined $read && !transient();
            $c->{answer} .= $data if $read;
            return dns_tcp_attempt($c) if length($c->{answer}) > 65537;
            if (length($c->{answer}) >= 2 && length($c->{answer}) >= 2 + unpack('n', $c->{answer})) {
                my $reply = substr($c->{answer}, 2, unpack('n', $c->{answer}));
                return dns_tcp_attempt($c) unless dns_response_matches($reply, $c->{query}, unpack('n', $c->{query}{message}));
                admit_answer($c->{query}{name}, $reply, $c->{query}{question_end});
                $c->{to_client} .= pack('n', length $reply) . $reply;
                delete $c->{query};
                $c->{deadline} = time + DNS_TCP_TIMEOUT;
                delete $connections{fileno($fh)};
                soft_close($fh);
                $c->{upstream} = undef;
            }
        }
    }
    return if $c->{closed};
    dns_tcp_next($c);
    return if $c->{closed};
    # A client that has closed its side is done once its answers are out.
    return dns_tcp_drop($c) if $c->{eof} && !$c->{upstream} && !length $c->{to_client}
        && length($c->{inbound}) < 2;
    dns_tcp_masks($c);
}

sub expire_dns_tcp {
    my $now = time;
    maintain_connections('dns', sub {
        my ($c) = @_;
        $c->{upstream} ? dns_tcp_attempt($c) : dns_tcp_drop($c) if $now > $c->{deadline};
    });
}

# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------

sub run_worker {
    my ($proxy, $udp, $dns_tcp, $named) = @_;
    $dns_udp = $udp;
    load_resolvers();
    load_query_ports($opt{client_ports});
    load_names();
    load_refusals();
    write_refusals();
    # A previous worker's connections ended with it, and what it opened is
    # not known here: start from an empty set, which the next answers fill.
    # Either can fail here: maintain_answers tries again, and until it works
    # answers open nothing and no connection to an earlier one is relayed.
    load_local_networks($opt{routes});
    change_answers();
    $poll->mask($_ => POLLIN) for $proxy, $dns_udp, $dns_tcp, $named;
    my $tmp = "$opt{ready}.tmp.$$";
    open(my $ready, '>', $tmp) or die "ready: $!\n";
    print {$ready} "$$\n";
    close $ready;
    rename($tmp, $opt{ready}) or die "ready: $!\n";
    my $last_check = time;
    while (1) {
        $poll->poll(0.5);
        for my $fh ($poll->handles(POLLIN | POLLOUT | POLLERR | POLLHUP | POLLNVAL)) {
            my $events = $poll->events($fh);
            next unless $events;
            if ($fh == $proxy) { accept_connections($proxy, 0); next; }
            if ($fh == $named) { accept_connections($named, 1); next; }
            if ($fh == $dns_udp) { dns_udp_query(); next; }
            if (exists $udp_sockets{fileno($fh)}) { dns_udp_answer($fh); next; }
            if ($fh == $dns_tcp) { accept_dns_tcp($dns_tcp); next; }
            my $c = $connections{fileno($fh)} or next;
            next if $c->{closed};
            # One connection's malformed input must never end the daemon.
            eval {
                $c->{kind} eq 'proxy' ? proxy_event($c, $fh, $events) : dns_tcp_event($c, $fh, $events);
                1;
            } or do {
                $c->{kind} eq 'proxy' ? drop_connection($c, 1) : dns_tcp_drop($c);
            };
        }
        my $now = time;
        if ($now - $last_check >= RELOAD_INTERVAL) {
            $last_check = $now;
            refresh_names();
            maintain_answers();
            expire_connections();
            expire_dns_tcp();
            write_refusals();
        }
        expire_queries();
    }
}

# ---------------------------------------------------------------------------
# Entry
# ---------------------------------------------------------------------------

sub parse_options {
    my @args = @_;
    while (@args) {
        my $arg = shift @args;
        if ($arg eq '--supervise') { $opt{supervise} = 1; next; }
        die "usage: missing value for $arg\n" unless @args;
        my $value = shift @args;
        if    ($arg eq '--names')      { $opt{names} = $value; }
        elsif ($arg eq '--resolv')     { $opt{resolv} = $value; }
        elsif ($arg eq '--mark')       { $opt{mark} = $value; }
        elsif ($arg eq '--proxy-port') { $opt{proxy_port} = $value; }
        elsif ($arg eq '--dns-port')   { $opt{dns_port} = $value; }
        elsif ($arg eq '--ready')      { $opt{ready} = $value; }
        elsif ($arg eq '--answers')    { $opt{answers} = $value; }
        elsif ($arg eq '--named-port') { $opt{named_port} = $value; }
        elsif ($arg eq '--named-mark') { $opt{named_mark} = $value; }
        elsif ($arg eq '--counts')     { $opt{counts} = $value; }
        elsif ($arg eq '--quiet')      { $opt{quiet} = $value; }
        else { die "usage: unknown option $arg\n"; }
    }
    for my $key (qw(names resolv mark proxy_port dns_port ready answers named_port named_mark)) {
        die "usage: --" . ($key =~ s/_/-/r) . " is required\n" unless defined $opt{$key};
    }
    for my $key (qw(mark named_mark)) {
        $opt{$key} = $opt{$key} =~ /^0x([0-9a-f]+)$/i ? hex($1) : $opt{$key};
        die "invalid $key\n" unless $opt{$key} =~ /^\d+$/ && $opt{$key} > 0 && $opt{$key} < 2**32;
    }
    die "invalid answers\n" unless $opt{answers} =~ /^[a-z][a-z-]{0,30}$/;
    for my $key (qw(proxy_port dns_port named_port)) {
        die "invalid $key\n" unless $opt{$key} =~ /^\d+$/ && $opt{$key} > 0 && $opt{$key} < 65536;
    }
}

sub main {
    parse_options(@ARGV);
    $SIG{PIPE} = 'IGNORE';
    # The supervisor holds these for its entire lifetime, including worker
    # restart gaps. In particular, UDP must never permit a second bind.
    my @listeners = (listener(SOCK_STREAM, $opt{proxy_port}),
        listener(SOCK_DGRAM, $opt{dns_port}), listener(SOCK_STREAM, $opt{dns_port}),
        listener(SOCK_STREAM, $opt{named_port}));

    # Restarts the worker when it exits, so one crash costs a second of
    # egress rather than all of it. The namespace stays closed in between.
    if ($opt{supervise}) {
        my $child = 0;
        $SIG{TERM} = $SIG{INT} = sub { kill 'TERM', $child if $child; exit 0; };
        while (1) {
            unlink $opt{ready};
            my $pid = fork();
            if (!defined $pid) { sleep 1; next; }
            if ($pid == 0) {
                $SIG{TERM} = $SIG{INT} = 'DEFAULT';
                run_worker(@listeners);
                exit 0;
            }
            $child = $pid;
            waitpid($pid, 0);
            unlink $opt{ready};
            $child = 0;
            sleep 1;
        }
    }
    run_worker(@listeners);
    exit 0;
}

# Loaded by a test (`require`), only the functions are defined.
main() unless caller;
1;
