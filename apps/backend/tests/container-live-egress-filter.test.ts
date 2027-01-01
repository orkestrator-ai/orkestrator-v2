/**
 * Real-Docker qualification of the egress gateway's name checks
 * (`egress-filter=1`, security finding M12): TLS SNI and HTTP Host checked
 * against the allowlist, DNS answered only for allowlisted names, addresses
 * opened by those answers, live edits,
 * failing closed when the daemon dies, a full-mode runtime unaffected, the
 * rollback switch, and an older image under this backend.
 *
 * Opt-in: RUN_LIVE_DOCKER_TESTS=1 and ORKESTRATOR_QUALIFICATION_IMAGE=<image>.
 * ORKESTRATOR_QUALIFICATION_OLDER_IMAGE=<image> adds the older-image case
 * (an image with `egress-gateway` but not `egress-filter`).
 *
 * Outside traffic goes only to hosts on the default allowlist
 * (registry.npmjs.org, GitHub). Names off the list are reserved `.invalid`
 * names, refused before anything leaves; Host checks run against a fixture
 * server this suite starts on the environment's own network. Every resource
 * is labelled with this run's private owner namespace and removed by that
 * label afterwards.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand } from "../src/core/shell";
import { dockerOwnerNamespace } from "../src/core/containers/ownership";
import { waitForContainerBoot } from "../src/core/containers/readiness";
import { networkOwnerContainer } from "../src/core/containers/network-owner";
import type { Environment } from "../src/core/models";
import { lifecycleEnvironment, memoryLifecycleContext } from "./container-lifecycle-fixtures";
import { removeLabelledResources } from "./container-live-cleanup";
import { restartRuntime, startRuntime as startRuntimeContainer } from "./container-live-start";
import { directQueryPorts } from "./conntrack-records";

const IMAGE = process.env.ORKESTRATOR_QUALIFICATION_IMAGE?.trim() ?? "";
const OLDER_IMAGE = process.env.ORKESTRATOR_QUALIFICATION_OLDER_IMAGE?.trim() ?? "";
const ENABLED = process.env.RUN_LIVE_DOCKER_TESTS === "1" && IMAGE.length > 0;
const live = ENABLED ? test : test.skip;
const liveOlder = ENABLED && OLDER_IMAGE ? test : test.skip;
const RUN = `n${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const LIVE_TIMEOUT_MS = 900_000;
const FIXTURE = `fixture.${RUN}.test`;
const ALIAS = `alias.${RUN}.test`;
const BLOCKED = `c2VjcmV0.exfil.${RUN}.invalid`;

let dataDir = "";
let owner = "";

async function docker(args: string[], timeoutMs = 120_000): Promise<string> {
  return (await runCommand("docker", args, { timeoutMs })).stdout.trim();
}

beforeAll(async () => {
  if (!ENABLED) return;
  // A second guard: any Git this process runs reads no user or system config.
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_TERMINAL_PROMPT = "0";
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-egress-filter-"));
  owner = dockerOwnerNamespace(dataDir);
});

/**
 * Removes what this run created. After every case, because each case has a
 * network of its own and Docker has address ranges for about thirty in all:
 * kept until the end, they left none for another suite on the same daemon.
 */
async function removeRunResources(): Promise<void> {
  if (!ENABLED) return;
  const leftovers = await removeLabelledResources(docker, [`label=orkestrator-owner=${owner}`]);
  expect(leftovers).toEqual([]);
}

afterEach(removeRunResources, 180_000);

afterAll(async () => {
  if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
  await removeRunResources();
}, 180_000);

function filterContext(environments: Environment[]) {
  const fixture = memoryLifecycleContext(environments, dataDir);
  Object.assign(fixture.context, { runtimeFlavor: "agent-test", credentialSources: new Set() });
  Object.assign(fixture.context.storage, {
    getProject: async () => ({
      id: "project-1",
      name: "Project",
      // Not a remote URL: the create path runs no host-side Git mirror, so
      // nothing here can reach the host's Git configuration or credentials.
      gitUrl: "file:///nonexistent/none.git",
      localPath: null,
      addedAt: new Date(0).toISOString(),
      order: 0,
    }),
    loadConfig: async () => ({
      version: "1.0.0",
      global: { allowedDomains: ["registry.npmjs.org"], enabledAgentPlatforms: [] },
      repositories: {},
    }),
  });
  return fixture;
}

/**
 * Runs a shell command as node in the runtime: its output (stdout and stderr,
 * without trailing newlines), then `rc=<status>` on a line of its own.
 */
async function inRuntime(containerId: string, script: string): Promise<string> {
  return docker([
    "exec",
    "-u",
    "node",
    containerId,
    "bash",
    "-c",
    `out=$( ${script} 2>&1 ); rc=$?; printf '%s\\nrc=%s' "$out" "$rc"`,
  ]);
}

async function inGateway(gateway: string, ...command: string[]): Promise<string> {
  return docker(["exec", "-u", "root", gateway, ...command], 200_000);
}

/**
 * Records what decides the path the name checks take on this daemon: whether
 * it is rootless (its network lives in RootlessKit's namespace), how Docker
 * names its upstream resolvers in the gateway's protected resolv.conf
 * (`host(...)` or by address, #2044), and the gateway's nat
 * redirections, Docker's own included. Printed, and appended as a JSON line to
 * ORKESTRATOR_QUALIFICATION_EVIDENCE when set, since a logged run deletes
 * passing output. Addresses and ports only.
 */
async function recordTopology(gateway: string): Promise<void> {
  const security = await docker(["info", "--format", "{{json .SecurityOptions}}"]);
  const resolv = await inGateway(gateway, "cat", "/etc/orkestrator/trusted-network/resolv.conf");
  const nat = await inGateway(gateway, "iptables", "-t", "nat", "-S");
  const line = JSON.stringify({
    run: RUN,
    scenario: "topology",
    at: new Date().toISOString(),
    daemonRootless: security.includes("name=rootless"),
    resolvers: resolv.split("\n").filter((entry) => /^(nameserver |# ExtServers:)/.test(entry)),
    nat: nat.split("\n").filter((entry) => /-j (DNAT|REDIRECT)\b/.test(entry)),
  });
  console.log(`[egress-filter] ${line}`);
  const file = process.env.ORKESTRATOR_QUALIFICATION_EVIDENCE;
  if (file) await fs.appendFile(file, `${line}\n`);
}

async function booted(containerId: string): Promise<void> {
  try {
    await waitForContainerBoot(containerId);
  } catch (error) {
    const logs = await docker(["logs", "--tail", "40", containerId]).catch(() => "");
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${logs}`);
  }
}

async function startRuntime(containerId: string): Promise<void> {
  await startRuntimeContainer(containerId);
  await booted(containerId);
}

async function restart(containerId: string): Promise<void> {
  await restartRuntime(containerId);
  await booted(containerId);
}

// An HTTP server that reports the Host it was asked for and a digest of the
// body, and a server-first TCP service (a banner, then echo).
const FIXTURE_SERVER = `
let requests = 0;
// 31444 is also a port number of the gateway's own daemon.
for (const port of [8080, 31444]) Bun.serve({ hostname: "0.0.0.0", port, async fetch(request) {
  if (new URL(request.url).pathname === "/count") return new Response(String(requests));
  requests++;
  const body = new Uint8Array(await request.arrayBuffer());
  const sha256 = new Bun.CryptoHasher("sha256").update(body).digest("hex");
  return Response.json({ host: request.headers.get("host"), length: body.length, sha256 });
} });
Bun.listen({ hostname: "0.0.0.0", port: 2526, socket: {
  data(socket, data) { socket.write(data); },
} });
Bun.listen({ hostname: "0.0.0.0", port: 2525, socket: {
  open(socket) { socket.write("220 fixture ready\\r\\n"); },
  data(socket, data) { socket.write(data); },
} });
`;

/**
 * Starts the fixture on the gateway's network, under both names. It also
 * answers on `publicAddresses`: they exist only on the fixture's own interface
 * and in a route inside the gateway's namespace, so nothing leaves the network.
 */
async function startFixture(
  gateway: string,
  suffix: string,
  publicAddresses: string[] = [],
): Promise<string> {
  const network = await docker(["inspect", "--format", "{{.HostConfig.NetworkMode}}", gateway]);
  const name = `ork-${RUN}-${suffix}-fixture`;
  await docker([
    "run",
    "-d",
    "--name",
    name,
    "--label",
    `orkestrator-owner=${owner}`,
    "--network",
    network,
    "--network-alias",
    FIXTURE,
    "--network-alias",
    ALIAS,
    ...(publicAddresses.length > 0 ? ["--cap-add", "NET_ADMIN"] : []),
    "--entrypoint",
    "bun",
    IMAGE,
    "-e",
    FIXTURE_SERVER,
  ]);
  if (publicAddresses.length > 0) {
    const via = await docker([
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
      name,
    ]);
    for (const address of publicAddresses) {
      await docker(["exec", "-u", "root", name, "ip", "addr", "add", `${address}/32`, "dev", "lo"]);
      await inGateway(gateway, "ip", "route", "add", `${address}/32`, "via", via);
    }
  }
  return name;
}

async function fixtureRequests(fixture: string): Promise<number> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const count = await docker([
      "exec",
      fixture,
      "bun",
      "-e",
      'console.log(await (await fetch("http://127.0.0.1:8080/count")).text())',
    ]).catch(() => "");
    if (/^\d+$/.test(count)) return Number(count);
    await Bun.sleep(200);
  }
  throw new Error("the fixture never answered");
}

async function createRuntime(
  id: string,
  options: { image?: string; mode?: "restricted" | "full"; domains?: string[] } = {},
) {
  const { createDockerContainer } = await import("../src/core/commands/containers");
  const { resolveDockerImage } = await import("../src/core/containers/image");
  const environment = lifecycleEnvironment({
    id: `env-${RUN}-${id}`,
    networkAccessMode: options.mode ?? "restricted",
    allowedDomains: options.domains ?? [
      "registry.npmjs.org",
      `${FIXTURE}:8080`,
      `${ALIAS}:8080`,
      `${FIXTURE}:2525`,
      `${FIXTURE}:2526`,
      `${FIXTURE}:53`,
    ],
  });
  const { context } = filterContext([environment]);
  const resolved = await resolveDockerImage(options.image ?? IMAGE);
  if (resolved.kind !== "present") throw new Error("qualification image missing");
  const containerId = await createDockerContainer(environment, context, {
    imageId: resolved.imageId,
    runtimeGeneration: 1,
  });
  await context.storage.updateEnvironment(environment.id, { containerId, status: "running" });
  return { environment, context, containerId, gateway: await networkOwnerContainer(containerId) };
}

// "communications error" says whether an unanswered question was rejected or
// timed out.
const dig = (containerId: string, args: string) =>
  inRuntime(
    containerId,
    `dig +time=3 +tries=1 ${args} | grep -E 'status:|EDE|no servers|communications error'`,
  );

/**
 * Sends one UDP question to port 53 of `address` from a chosen source port:
 * as root with the daemon's mark, or as node without one. Returns the answer,
 * or `nothing`.
 */
const askFrom = (
  port: number,
  container: string,
  address: string,
  question: string,
  marked: boolean,
) =>
  docker([
    "exec",
    "-u",
    marked ? "root" : "node",
    container,
    "perl",
    "-MSocket",
    "-e",
    `socket(my $s, PF_INET, SOCK_DGRAM, 0) or die $!;
     ${marked ? "setsockopt($s, SOL_SOCKET, 36, pack('L', 0x6f726b)) or die $!;" : ""}
     bind($s, sockaddr_in(${port}, INADDR_ANY)) or die $!;
     send($s, $ARGV[1], 0, sockaddr_in(53, inet_aton($ARGV[0])));
     my $ready = ''; vec($ready, fileno($s), 1) = 1;
     my $got = select($ready, undef, undef, 2) ? recv($s, my $answer, 99, 0) : undef;
     print defined $got && length $got ? $answer : 'nothing';`,
    address,
    question,
  ]);

/**
 * Gives the gateway's namespace a range of client ports, whatever the host's
 * is, and restarts the daemon's worker, which reads it as it starts. The
 * gateway cannot write the setting itself; a privileged container that joins
 * its namespace can, and changes it there only. DNS flows from before are
 * forgotten.
 */
async function useClientPorts(gateway: string, range: string): Promise<void> {
  await docker([
    "run",
    "--rm",
    "--privileged",
    "--label",
    `orkestrator-owner=${owner}`,
    "--network",
    `container:${gateway}`,
    "--user",
    "root",
    "--entrypoint",
    "sh",
    IMAGE,
    "-c",
    `echo '${range}' > /proc/sys/net/ipv4/ip_local_port_range`,
  ]);
  const setting = await inGateway(gateway, "cat", "/proc/sys/net/ipv4/ip_local_port_range");
  expect(setting.split(/\s+/).join(" ")).toBe(range);
  const ready = () =>
    inGateway(gateway, "cat", "/run/orkestrator-firewall/egress-filter.ready").catch(() => "");
  const worker = await ready();
  expect(worker).toMatch(/^\d+$/);
  await inGateway(gateway, "kill", "-KILL", worker);
  let restarted = "";
  for (let i = 0; i < 50; i++) {
    restarted = await ready();
    if (/^\d+$/.test(restarted) && restarted !== worker) break;
    await Bun.sleep(100);
  }
  expect(restarted).toMatch(/^\d+$/);
  expect(restarted).not.toBe(worker);
  // Finding none is an error to conntrack, and not one here.
  await inGateway(gateway, "sh", "-c", "conntrack -D -p udp --orig-port-dst 53 || true");
}

describe("M12 name checks at the egress gateway", () => {
  live(
    "SNI, Host and DNS are checked against the allowlist, edits apply in place, and a dead daemon fails closed",
    async () => {
      const { environmentNetworkPolicy, applyEnvironmentAllowedDomains } =
        await import("../src/core/containers/network");
      const { environment, context, containerId, gateway } = await createRuntime("checks");
      expect(gateway).not.toBe(containerId);
      const fixture = await startFixture(gateway, "checks");
      await startRuntime(containerId);
      expect(await inGateway(gateway, "cat", "/etc/orkestrator/egress-filter")).toBe("on");
      await recordTopology(gateway);
      const policy = await environmentNetworkPolicy(environment.id, context);
      expect(policy.enforcement).toBe("gateway");
      expect(policy.effective?.egressFilter).toBe("enforced");

      // An allowed name over TLS works; the same address asked for a name
      // off the allowlist is refused at the ClientHello.
      expect(
        await inRuntime(
          containerId,
          "curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://registry.npmjs.org/",
        ),
      ).toMatch(/^200\nrc=0$/);
      const npm = await inRuntime(
        containerId,
        "getent ahostsv4 registry.npmjs.org | awk 'NR == 1 { print $1 }'",
      );
      const address = npm.split("\n")[0]!;
      expect(address).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      expect(
        await inRuntime(
          containerId,
          `curl -k -sS -o /dev/null --max-time 15 --resolve tenant.${RUN}.invalid:443:${address} https://tenant.${RUN}.invalid/`,
        ),
      ).toMatch(/alert access denied[\s\S]*rc=35$/);

      // Plain HTTP on a named port: the Host is checked, and a refused
      // request never reaches the server behind the allowed address.
      const before = await fixtureRequests(fixture);
      expect(
        await inRuntime(containerId, `curl -sS --max-time 15 http://${FIXTURE}:8080/`),
      ).toContain(`"host":"${FIXTURE}:8080"`);
      const fixtureAddress = (
        await inRuntime(containerId, `getent ahostsv4 ${FIXTURE} | awk 'NR == 1 { print $1 }'`)
      ).split("\n")[0]!;
      const refused = await inRuntime(
        containerId,
        `curl -sS -w '\\n%{http_code}' --max-time 15 -H 'Host: tenant.${RUN}.invalid' http://${fixtureAddress}:8080/`,
      );
      expect(refused).toContain("egress gateway refused this request");
      expect(refused).toMatch(/403\nrc=0$/);
      expect(await fixtureRequests(fixture)).toBe(before + 1);
      for (const request of [
        "\r\nGET / HTTP/1.1\r\n",
        "\r\n\r\nget / HTTP/1.1\r\n",
        "GET\t/\tHTTP/1.1\r\n",
        "custom / HTTP/1.1\r\n",
        "GET /é/🦊 HTTP/1.1\r\n",
        "custom /é HTTP/1.1\r\n",
      ]) {
        const response = await docker([
          "exec",
          "-u",
          "node",
          containerId,
          "perl",
          "-MIO::Socket::INET",
          "-e",
          `my $s = IO::Socket::INET->new(PeerAddr => $ARGV[0], PeerPort => 8080, Timeout => 5) or die $!;
           $s->autoflush(1); my $request = $ARGV[1] . "Host: tenant.invalid\\r\\n\\r\\n";
           for my $byte (split //, $request) { syswrite($s, $byte); select undef, undef, undef, 0.001; }
           alarm 5; my $line = <$s>; print $line // '';`,
          fixtureAddress,
          request,
        ]);
        expect(response).toContain("403 Forbidden");
      }
      expect(await fixtureRequests(fixture)).toBe(before + 1);
      for (const command of ["EHLO mail.test", "USER alice", "AUTH fixture"]) {
        expect(
          await docker([
            "exec",
            "-u",
            "node",
            containerId,
            "perl",
            "-MIO::Socket::INET",
            "-e",
            `my $s = IO::Socket::INET->new(PeerAddr => $ARGV[0], PeerPort => 2526, Timeout => 5) or die $!;
           $s->autoflush(1); print {$s} "$ARGV[1]\\r\\n"; alarm 5; print scalar <$s>;`,
            fixtureAddress,
            command,
          ]),
        ).toBe(command);
      }

      // The tuple proxy must never take port 53 ahead of the DNS filter.
      expect(await dig(containerId, `+tcp @${fixtureAddress} ${BLOCKED} A`)).toContain(
        "status: REFUSED",
      );
      // Workloads share the namespace but cannot reuse the held UDP listener
      // or create sockets bearing the gateway mark, even as workload root.
      for (const user of ["node", "orkroot"]) {
        expect(
          await docker([
            "exec",
            "-u",
            user,
            containerId,
            "perl",
            "-MSocket",
            "-e",
            `for my $ip ('127.0.0.1', $ARGV[0]) {
             socket(my $s, PF_INET, SOCK_DGRAM, 0) or die $!;
             setsockopt($s, SOL_SOCKET, SO_REUSEADDR, 1) or die $!;
             die 'DNS listener hijacked' if bind($s, sockaddr_in(31453, inet_aton($ip)));
             die "wrong bind error: $!" unless $!{EADDRINUSE};
           }
           socket(my $s, PF_INET, SOCK_DGRAM, 0) or die $!;
           die 'workload set SO_MARK' if setsockopt($s, SOL_SOCKET, 36, pack('L', 0x6f726b));
           die "wrong mark error: $!" unless $!{EPERM}; print 'protected';`,
            (await inGateway(gateway, "hostname", "-i")).split(" ")[0]!,
          ]),
        ).toBe("protected");
      }
      // Query the actual embedded DNS listening ports, not its port-53 alias.
      const embeddedPorts = await docker([
        "exec",
        "-u",
        "node",
        containerId,
        "perl",
        "-e",
        `for my $file ('/proc/net/udp', '/proc/net/tcp') {
           open(my $f, '<', $file) or die $!;
           while (<$f>) { print hex($1), "\\n" if /0B00007F:([0-9A-F]{4})/; }
         }`,
      ]);
      expect(embeddedPorts).not.toBe("");
      for (const port of new Set(embeddedPorts.split("\n"))) {
        expect(await dig(containerId, `@127.0.0.11 -p ${port} ${BLOCKED} A`)).toContain(
          "no servers could be reached",
        );
        expect(await dig(containerId, `+tcp @127.0.0.11 -p ${port} ${BLOCKED} A`)).toContain(
          "no servers could be reached",
        );
      }
      // Exercise the pending-query socket with a workload that knows both
      // its transaction ID and ephemeral port. Hold back the genuine reply.
      const resolverDrop = [
        "-d",
        "127.0.0.11",
        "-p",
        "udp",
        "-m",
        "mark",
        "--mark",
        "0x6f726b",
        "-j",
        "DROP",
      ];
      await inGateway(gateway, "iptables", "-I", "OUTPUT", "1", ...resolverDrop);
      try {
        const question = Buffer.concat([
          Buffer.from("123401000001000000000000", "hex"),
          ..."registry.npmjs.org"
            .split(".")
            .map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])),
          Buffer.from("0000010001", "hex"),
        ]).toString("hex");
        await docker([
          "exec",
          "-d",
          "-u",
          "root",
          gateway,
          "perl",
          "-e",
          `open(my $f, '<', '/usr/local/bin/orkestrator-egress-filter') or die $!;
           my $source = do { local $/; <$f> }; $source =~ s/main\\(\\) unless caller;//;
           eval $source . "\\n" . $ARGV[0]; die $@ if $@;`,
          `$opt{mark} = 0x6f726b;
           my $message = pack('H*', '${question}');
           my ($id, $flags, undef, $end) = parse_query($message);
           $pending{$id} = { message => $message, flags => $flags, question_end => $end,
             resolvers => ['127.0.0.11'], attempt => 0 };
           dns_send($id); my $fh = $pending{$id}{socket} or die 'no socket';
           my ($port) = unpack_sockaddr_in(getsockname($fh));
           open(my $ready, '>', '/tmp/udp-auth.port'); print {$ready} $port; close $ready;
           select undef, undef, undef, 2;
           dns_udp_answer($fh);
           open(my $done, '>', '/tmp/udp-auth.result');
           print {$done} exists $pending{$id} ? 'ignored' : 'forgery accepted'; close $done;`,
        ]);
        let port = "";
        for (let i = 0; i < 30; i++) {
          port = await inGateway(gateway, "cat", "/tmp/udp-auth.port").catch(() => "");
          if (port) break;
          await Bun.sleep(100);
        }
        expect(port).toMatch(/^\d+$/);
        expect(
          await docker([
            "exec",
            "-u",
            "node",
            containerId,
            "perl",
            "-MSocket",
            "-e",
            `socket(my $s, PF_INET, SOCK_DGRAM, 0) or die $!;
           bind($s, sockaddr_in(0, inet_aton('127.0.0.11'))) or die $!;
           my $answer = pack('H*', $ARGV[1]); substr($answer, 2, 2, pack('n', 0x8180));
           send($s, $answer, 0, sockaddr_in($ARGV[0], inet_aton('127.0.0.1'))) or die $!; print 'sent';`,
            port,
            question,
          ]),
        ).toBe("sent");
        // Before Docker's POSTROUTING SNAT, genuine resolver responses have
        // a private high source port. An unmarked workload cannot claim 53.
        expect(
          await docker([
            "exec",
            "-u",
            "node",
            containerId,
            "perl",
            "-MSocket",
            "-e",
            `socket(my $s, PF_INET, SOCK_DGRAM, 0) or die $!;
           bind($s, sockaddr_in(53, inet_aton('127.0.0.11'))) or die $!;
           connect($s, sockaddr_in($ARGV[0], inet_aton('127.0.0.1'))) or die $!;
           my $written = send($s, pack('H*', $ARGV[1]), 0);
           die 'forged source endpoint permitted' if defined $written;
           die "wrong send error: $!" unless $!{EPERM}; print 'blocked';`,
            port,
            question,
          ]),
        ).toBe("blocked");
        let result = "";
        for (let i = 0; i < 40; i++) {
          result = await inGateway(gateway, "cat", "/tmp/udp-auth.result").catch(() => "");
          if (result) break;
          await Bun.sleep(100);
        }
        expect(result).toBe("ignored");
      } finally {
        await inGateway(gateway, "iptables", "-D", "OUTPUT", ...resolverDrop);
      }

      const supervisor = await inGateway(
        gateway,
        "cat",
        "/run/orkestrator-firewall/egress-filter.pid",
      );
      const worker = await inGateway(
        gateway,
        "cat",
        "/run/orkestrator-firewall/egress-filter.ready",
      );
      await inGateway(gateway, "/usr/local/bin/init-firewall.sh");
      await inGateway(gateway, "/usr/local/bin/init-firewall.sh");
      expect(await inGateway(gateway, "cat", "/run/orkestrator-firewall/egress-filter.pid")).toBe(
        supervisor,
      );
      expect(await inGateway(gateway, "cat", "/run/orkestrator-firewall/egress-filter.ready")).toBe(
        worker,
      );
      expect(await inGateway(gateway, "pgrep", "-P", supervisor)).toBe(worker);
      expect(await dig(containerId, `${BLOCKED} A`)).toContain("status: REFUSED");

      // Bodies pass intact both ways, and a server-first protocol on a
      // named port gets its banner before the client says anything.
      expect(
        await inRuntime(
          containerId,
          `head -c 4194304 /dev/urandom > /tmp/upload && sha=$(sha256sum /tmp/upload | cut -c1-64) && curl -sS --max-time 60 --data-binary @/tmp/upload http://${FIXTURE}:8080/upload | grep -c "\\"sha256\\":\\"$sha\\""`,
        ),
      ).toMatch(/^1\nrc=0$/);
      expect(
        await inRuntime(
          containerId,
          `timeout 10 bash -c 'exec 3<>/dev/tcp/${FIXTURE}/2525; head -c 17 <&3'`,
        ),
      ).toMatch(/^220 fixture ready\nrc=0$/);
      // GitHub over SSH still works by address.
      expect(
        await inRuntime(
          containerId,
          "timeout 10 bash -c 'exec 3<>/dev/tcp/github.com/22; head -c 7 <&3'",
        ),
      ).toMatch(/^SSH-2.0\nrc=0$/);

      // DNS: an allowed name resolves; an attacker-style name gets REFUSED
      // with an Extended DNS Error from the gateway, over UDP and TCP and
      // when sent straight to a resolver off the host.
      expect(await dig(containerId, "registry.npmjs.org A")).toContain("status: NOERROR");
      for (const args of [`${BLOCKED} A`, `+tcp ${BLOCKED} A`, `@192.0.2.53 ${BLOCKED} TXT`]) {
        const answer = await dig(containerId, args);
        expect(answer).toContain("status: REFUSED");
        expect(answer).toContain("EDE: 18 (Prohibited)");
      }
      expect(await inRuntime(containerId, `getent hosts ${BLOCKED}`)).toMatch(/rc=2$/);

      // An edit applies in place: a name added resolves and connects; a name
      // removed is refused although its address stays allowed for another.
      // Keep two classified connections open through removal. Revoking one
      // must close only it, with no worker restart or loss of the other.
      await docker([
        "exec",
        "-d",
        "-u",
        "node",
        containerId,
        "perl",
        "-MIO::Socket::INET",
        "-e",
        `eval {
           $SIG{PIPE} = 'IGNORE'; alarm 30;
           my @sockets;
           for my $host (@ARGV) {
             my $s = IO::Socket::INET->new(PeerAddr => $host, PeerPort => 8080, Timeout => 5) or die $!;
             $s->autoflush(1); print {$s} "GET / HTTP/1.1\\r\\nHost: $host:8080\\r\\n\\r\\n";
             my $buffer = ''; my $head;
             while ($buffer !~ /\\r\\n\\r\\n/) { sysread($s, my $byte, 1) == 1 or die 'no response'; $buffer .= $byte; }
             my ($size) = $buffer =~ /content-length: (\\d+)/i;
             read($s, my $body, $size) == $size or die 'short response'; push @sockets, $s;
           }
           open(my $ready, '>', '/tmp/revoke.ready') or die $!; print {$ready} 'ready'; close $ready;
           my $read = sysread($sockets[0], my $data, 1);
           die 'revoked socket stayed open' if $read;
           print {$sockets[1]} "GET / HTTP/1.1\\r\\nHost: $ARGV[1]:8080\\r\\n\\r\\n";
           sysread($sockets[1], $data, 128) > 0 or die 'unrelated connection lost';
           open(my $done, '>', '/tmp/revoke.result') or die $!; print {$done} 'ok'; close $done;
           1;
         } or do { open(my $f, '>', '/tmp/revoke.result'); print {$f} 'failed'; };`,
        ALIAS,
        FIXTURE,
      ]);
      for (let i = 0; i < 30; i++) {
        if ((await inRuntime(containerId, "cat /tmp/revoke.ready")).startsWith("ready")) break;
        await Bun.sleep(100);
      }
      expect(await inRuntime(containerId, "cat /tmp/revoke.ready")).toContain("ready");
      await context.storage.updateEnvironment(environment.id, {
        allowedDomains: ["registry.npmjs.org", "nodejs.org", `${FIXTURE}:8080`, `${FIXTURE}:2525`],
      });
      expect((await applyEnvironmentAllowedDomains(environment.id, context)).kind).toBe("applied");
      for (let i = 0; i < 30; i++) {
        if ((await inRuntime(containerId, "cat /tmp/revoke.result")).startsWith("ok")) break;
        await Bun.sleep(100);
      }
      expect(await inRuntime(containerId, "cat /tmp/revoke.result")).toContain("ok");
      expect(await inGateway(gateway, "cat", "/run/orkestrator-firewall/egress-filter.ready")).toBe(
        worker,
      );
      expect(await dig(containerId, "nodejs.org A")).toContain("status: NOERROR");
      expect(
        await inRuntime(
          containerId,
          "curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://nodejs.org/en",
        ),
      ).toMatch(/^200\nrc=0$/);
      expect(await dig(containerId, `${ALIAS} A`)).toContain("status: REFUSED");
      expect(
        await inRuntime(
          containerId,
          `curl -sS -o /dev/null -w '%{http_code}' --max-time 15 -H 'Host: ${ALIAS}:8080' http://${fixtureAddress}:8080/`,
        ),
      ).toMatch(/^403\nrc=0$/);
      expect(
        await inRuntime(containerId, `curl -sS --max-time 15 http://${FIXTURE}:8080/`),
      ).toContain(`"host":"${FIXTURE}:8080"`);

      // Nothing in the runtime, root included, can see or stop the daemon.
      expect(
        await docker([
          "exec",
          "--user",
          "orkroot",
          containerId,
          "sh",
          "-c",
          "pgrep -f '[o]rkestrator-egress-filter' | wc -l",
        ]),
      ).toBe("0");

      // Killed outright, supervisor and worker: allowed traffic is refused
      // and DNS gets no answer. Nothing falls back to open.
      await inGateway(
        gateway,
        "sh",
        "-c",
        'p=$(cat /run/orkestrator-firewall/egress-filter.pid); kill -KILL $p $(pgrep -P "$p")',
      );
      expect(
        await inRuntime(
          containerId,
          `curl -sS -o /dev/null --max-time 10 --resolve registry.npmjs.org:443:${address} https://registry.npmjs.org/`,
        ),
      ).toMatch(/rc=7$/);
      expect(
        await inRuntime(
          containerId,
          `curl -sS -o /dev/null --max-time 10 http://${fixtureAddress}:8080/`,
        ),
      ).toMatch(/rc=7$/);
      expect(await dig(containerId, "registry.npmjs.org A")).toContain(
        "no servers could be reached",
      );
      expect(await dig(containerId, `@192.0.2.53 ${BLOCKED} A`)).toContain(
        "no servers could be reached",
      );
      // The refresher starts it again.
      await inGateway(gateway, "/usr/local/bin/update-firewall.sh", "--refresh");
      expect(
        await inRuntime(
          containerId,
          "curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://registry.npmjs.org/",
        ),
      ).toMatch(/^200\nrc=0$/);
      // A worker that dies alone is restarted by its supervisor.
      await inGateway(
        gateway,
        "sh",
        "-c",
        'kill -KILL $(pgrep -P "$(cat /run/orkestrator-firewall/egress-filter.pid)")',
      );
      expect(
        await docker([
          "exec",
          "-u",
          "node",
          containerId,
          "perl",
          "-MSocket",
          "-e",
          `for (1 .. 200) {
           socket(my $s, PF_INET, SOCK_DGRAM, 0) or die $!;
           setsockopt($s, SOL_SOCKET, SO_REUSEADDR, 1) or die $!;
           die 'restart listener gap' if bind($s, sockaddr_in(31453, inet_aton('127.0.0.1')));
           die "wrong bind error: $!" unless $!{EADDRINUSE};
           close $s; select undef, undef, undef, 0.01;
         } print 'held';`,
        ]),
      ).toBe("held");
      expect(await dig(containerId, "registry.npmjs.org A")).toContain("status: NOERROR");

      // A restart keeps the recorded shape and the checks.
      await restart(containerId);
      expect(
        (await environmentNetworkPolicy(environment.id, context)).effective?.egressFilter,
      ).toBe("enforced");
      expect(await dig(containerId, `${BLOCKED} A`)).toContain("status: REFUSED");
    },
    LIVE_TIMEOUT_MS,
  );

  live(
    "addressed DNS upstreams reject forged replies and fail over after refusal or timeout",
    async () => {
      const { containerId, gateway } = await createRuntime("dns-upstreams");
      await startRuntime(containerId);
      // Controlled addressed upstreams in this test's namespace. The first
      // has no listener, the second sends bad packets before a real answer.
      await docker([
        "exec",
        "-d",
        "-u",
        "root",
        gateway,
        "perl",
        "-MSocket",
        "-e",
        `socket(my $udp, PF_INET, SOCK_DGRAM, 0) or die $!;
         bind($udp, sockaddr_in(53, inet_aton('127.0.0.3'))) or die $!;
         socket(my $tcp, PF_INET, SOCK_STREAM, 0) or die $!;
         setsockopt($tcp, SOL_SOCKET, SO_REUSEADDR, 1);
         bind($tcp, sockaddr_in(53, inet_aton('127.0.0.3'))) or die $!;
         listen($tcp, 8) or die $!;
         my $child = fork(); die $! unless defined $child;
         if (!$child) {
           while (my $peer = accept(my $s, $tcp)) {
             read($s, my $length, 2) == 2 or next;
             read($s, my $query, unpack('n', $length)) == unpack('n', $length) or next;
             my $answer = substr($query, 0, 2) . pack('n5', 0x8180, 1, 1, 0, 0) . substr($query, 12)
               . pack('n n n N n C4', 0xc00c, 1, 1, 60, 4, 198, 51, 100, 7);
             syswrite($s, pack('n', length($answer)) . $answer); close $s;
           } exit;
         }
         open(my $ready, '>', '/tmp/dns-fixture.ready'); print {$ready} $child; close $ready;
         while (my $from = recv($udp, my $query, 4096, 0)) {
           open(my $seen, '>>', '/tmp/dns-fixture.queries'); print {$seen} unpack('H*', $query), "\\n"; close $seen;
           my $forged = substr($query, 0, 2) . pack('n5', 0x8180, 1, 1, 0, 0) . substr($query, 12)
             . pack('n n n N n C4', 0xc00c, 1, 1, 60, 4, 203, 0, 113, 99);
           socket(my $wrong, PF_INET, SOCK_DGRAM, 0) or die $!;
           bind($wrong, sockaddr_in(0, inet_aton('127.0.0.3'))) or die $!;
           send($wrong, $forged, 0, $from); close $wrong;
           # Even from the right endpoint a query, wrong ID or wrong
           # question must not consume the pending request.
           send($udp, $query, 0, $from);
           my $bad_id = pack('n', (unpack('n', $query) + 1) % 65536) . substr($forged, 2);
           send($udp, $bad_id, 0, $from);
           my $bad_question = $forged; substr($bad_question, 13, 1, 'x'); send($udp, $bad_question, 0, $from);
           select undef, undef, undef, 0.1;
           # Truncated UDP requires a new TCP query, which must also fail
           # over past the unavailable first resolver.
           my $tc = substr($query, 0, 2) . pack('n5', 0x8380, 1, 0, 0, 0) . substr($query, 12);
           send($udp, $tc, 0, $from);
         }`,
      ]);
      for (let i = 0; i < 30; i++) {
        if (
          await inGateway(gateway, "test", "-s", "/tmp/dns-fixture.ready").then(
            () => true,
            () => false,
          )
        )
          break;
        await Bun.sleep(100);
      }
      await inGateway(
        gateway,
        "sh",
        "-c",
        "printf 'nameserver 127.0.0.11\\n# ExtServers: [127.0.0.2 127.0.0.3]\\n' > /etc/orkestrator/trusted-network/resolv.conf",
      );
      // Only this fixture gateway's worker is restarted to load its new
      // protected resolver snapshot; its supervisor still holds listeners.
      await inGateway(
        gateway,
        "sh",
        "-c",
        `p=$(cat /run/orkestrator-firewall/egress-filter.pid); w=$(cat /run/orkestrator-firewall/egress-filter.ready); test "$(awk '/PPid:/ {print $2}' /proc/$w/status)" = "$p" && grep -q orkestrator-egress-filter /proc/$w/cmdline && kill -TERM "$w"`,
      );
      await Bun.sleep(1_500);
      const answer = await inRuntime(
        containerId,
        "dig +noedns +time=8 +tries=1 @192.0.2.53 registry.npmjs.org A",
      );
      expect(answer).toContain("198.51.100.7");
      expect(answer).not.toContain("203.0.113.99");
      expect(answer).toContain("Truncated, retrying in TCP mode");
      // Now the primary accepts TCP but never answers before the per-attempt
      // deadline. The secondary must still answer the same query.
      await docker([
        "exec",
        "-d",
        "-u",
        "root",
        gateway,
        "perl",
        "-MSocket",
        "-e",
        `socket(my $tcp, PF_INET, SOCK_STREAM, 0) or die $!;
         setsockopt($tcp, SOL_SOCKET, SO_REUSEADDR, 1);
         bind($tcp, sockaddr_in(53, inet_aton('127.0.0.2'))) or die $!; listen($tcp, 8) or die $!;
         open(my $ready, '>', '/tmp/dns-primary.ready'); print {$ready} 'ready'; close $ready;
         while (my $from = accept(my $s, $tcp)) { select undef, undef, undef, 4; close $s; }`,
      ]);
      for (let i = 0; i < 30; i++) {
        if (
          await inGateway(gateway, "test", "-s", "/tmp/dns-primary.ready").then(
            () => true,
            () => false,
          )
        )
          break;
        await Bun.sleep(100);
      }
      expect(
        await inRuntime(
          containerId,
          "dig +tcp +noedns +time=8 +tries=1 @192.0.2.53 registry.npmjs.org A",
        ),
      ).toContain("198.51.100.7");
      const before = await inGateway(gateway, "wc", "-l", "/tmp/dns-fixture.queries");
      expect(await dig(containerId, `@192.0.2.53 ${BLOCKED} A`)).toContain("status: REFUSED");
      expect(await dig(containerId, `+tcp @192.0.2.53 ${BLOCKED} A`)).toContain("status: REFUSED");
      expect(await inGateway(gateway, "wc", "-l", "/tmp/dns-fixture.queries")).toBe(before);
    },
    LIVE_TIMEOUT_MS,
  );

  live(
    "an address only the runtime's own lookup returned is opened for allowed names on the entry's ports, and nothing else",
    async () => {
      const { applyEnvironmentAllowedDomains } = await import("../src/core/containers/network");
      const site = `site.${RUN}.test`;
      // Not private, and routed nowhere but to the fixture (startFixture).
      const [first, second] = ["11.22.33.44", "11.22.33.55"];
      const { environment, context, containerId, gateway } = await createRuntime("answers", {
        domains: [
          "registry.npmjs.org",
          `${site}:8080`,
          `${site}:31444`,
          `${site}:2525`,
          `${site}:2526/udp`,
        ],
      });
      await startRuntime(containerId);
      const fixture = await startFixture(gateway, "answers", [first, second]);
      const opened = async (set: string) =>
        (await inGateway(gateway, "ipset", "list", set))
          .split("\n")
          .flatMap((line) => /^(\S+,(?:tcp|udp):\d+) timeout/.exec(line)?.[1] ?? [])
          .sort();
      /** Waits, within ten seconds, until the daemon's own set is empty. */
      const closed = async () => {
        for (let i = 0; i < 100 && (await opened("allowed-answers")).length > 0; i++) {
          await Bun.sleep(100);
        }
        return opened("allowed-answers");
      };
      const fetchCode = (args: string) =>
        inRuntime(containerId, `curl -sS -o /dev/null -w '%{http_code}' --max-time 15 ${args}`);

      // A real site: forget every address the firewall's own lookups returned
      // for it, as if its delivery network had moved on.
      const npm = (await inGateway(gateway, "cat", "/var/lib/orkestrator/domain-addresses"))
        .split("\n")
        .flatMap((line) => /^registry\.npmjs\.org (\S+) /.exec(line)?.[1] ?? []);
      expect(npm.length).toBeGreaterThan(0);
      for (const address of npm) {
        await inGateway(gateway, "ipset", "del", "allowed-domains", `${address},tcp:443`);
      }
      await inGateway(gateway, "ipset", "flush", "allowed-answers");
      // Without a lookup the address is refused by the final rule...
      expect(
        await fetchCode(`--resolve registry.npmjs.org:443:${npm[0]} https://registry.npmjs.org/`),
      ).toMatch(/rc=7$/);
      // ...and a rewritten list makes the daemon write its addresses again.
      await inGateway(
        gateway,
        "sh",
        "-c",
        "f=/run/orkestrator-firewall/egress-names; cp $f $f.new && mv $f.new $f",
      );
      expect(await fetchCode("https://registry.npmjs.org/")).toMatch(/^200\nrc=0$/);

      // From here every lookup goes to a resolver this test runs in the
      // gateway. It gives the site the addresses in /tmp/site-answers, behind
      // a CNAME as a delivery network does.
      await docker([
        "exec",
        "-d",
        "-u",
        "root",
        gateway,
        "perl",
        "-MSocket",
        "-e",
        `socket(my $udp, PF_INET, SOCK_DGRAM, 0) or die $!;
         bind($udp, sockaddr_in(53, inet_aton('127.0.0.3'))) or die $!;
         open(my $ready, '>', '/tmp/site-dns.ready'); print {$ready} 'ready'; close $ready;
         while (my $from = recv($udp, my $query, 4096, 0)) {
           my ($end, @labels) = (12);
           while (my $size = ord(substr($query, $end, 1))) { push @labels, substr($query, $end + 1, $size); $end += $size + 1; }
           my $type = unpack('n', substr($query, $end + 1, 2)); $end += 5;
           my $body = '';
           my $count = 0;
           if ($type == 1 && lc(join('.', @labels)) eq $ARGV[0]) {
             my $edge = "\\x04edge\\x04test\\x00";
             $body = pack('n n n N n', 0xc00c, 5, 1, 30, length $edge) . $edge; $count = 1;
             open(my $f, '<', '/tmp/site-answers'); chomp(my @addresses = <$f>); close $f;
             for (@addresses) { $body .= $edge . pack('n n N n', 1, 1, 30, 4) . inet_aton($_); $count++; }
           }
           send($udp, substr($query, 0, 2) . pack('n5', 0x8180, 1, $count, 0, 0) . substr($query, 12, $end - 12) . $body, 0, $from);
         }`,
        site,
      ]);
      const answerWith = (...addresses: string[]) =>
        inGateway(gateway, "sh", "-c", `printf '%s\\n' ${addresses.join(" ")} > /tmp/site-answers`);
      await answerWith(first);
      for (let i = 0; i < 50; i++) {
        const ready = await inGateway(gateway, "cat", "/tmp/site-dns.ready").catch(() => "");
        if (ready === "ready") break;
        await Bun.sleep(100);
      }
      await inGateway(
        gateway,
        "sh",
        "-c",
        `printf 'nameserver 127.0.0.3\n' > /etc/orkestrator/trusted-network/resolv.conf
         p=$(cat /run/orkestrator-firewall/egress-filter.pid); w=$(cat /run/orkestrator-firewall/egress-filter.ready)
         test "$(awk '/PPid:/ {print $2}' /proc/$w/status)" = "$p" && grep -q orkestrator-egress-filter /proc/$w/cmdline && kill -TERM "$w"`,
      );
      // A new worker starts from an empty set.
      expect(await closed()).toEqual([]);

      // The first connection after the lookup works, at an address the
      // firewall's own set has never held.
      expect(await inRuntime(containerId, `curl -sS --max-time 15 http://${site}:8080/`)).toContain(
        `"host":"${site}:8080"`,
      );
      expect(await opened("allowed-domains")).not.toContain(`${first},tcp:8080`);
      // The entry's TCP ports and no other; nothing for its UDP port.
      expect(await opened("allowed-answers")).toEqual([
        `${first},tcp:2525`,
        `${first},tcp:31444`,
        `${first},tcp:8080`,
      ]);
      expect(await fetchCode(`http://${first}:2526/`)).toMatch(/rc=7$/);
      // A remote port that is also one of the daemon's own numbers works, by
      // way of an answer and of the firewall's own set; the daemon's port
      // itself still takes no direct connection.
      expect(await fetchCode(`http://${site}:31444/`)).toMatch(/^200\nrc=0$/);
      const remote = `${first},tcp:31444`;
      await inGateway(gateway, "ipset", "add", "allowed-domains", remote, "timeout", "600");
      expect(await fetchCode(`http://${site}:31444/`)).toMatch(/^200\nrc=0$/);
      await inGateway(gateway, "ipset", "del", "allowed-domains", remote);
      const own = await inGateway(
        gateway,
        "sh",
        "-c",
        "ip -4 route get 192.0.2.1 | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p'",
      );
      expect(own).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      expect(await fetchCode(`-H 'Host: ${site}' http://${own}:31444/`)).toMatch(/rc=(?:52|56)$/);

      // Another site at the same address is refused by name, and its lookup too.
      const before = await fixtureRequests(fixture);
      expect(await fetchCode(`-H 'Host: tenant.${RUN}.invalid' http://${first}:8080/`)).toMatch(
        /^403\nrc=0$/,
      );
      expect(await dig(containerId, `tenant.${RUN}.invalid A`)).toContain("status: REFUSED");
      expect(await fixtureRequests(fixture)).toBe(before);
      // Nor does it reach the server as a later request on a connection opened
      // for the allowed site: pipelined, then after a response.
      expect(
        await inRuntime(
          containerId,
          `perl -MIO::Socket::INET -e '$SIG{PIPE} = "IGNORE"; alarm 60;
            my ($address, @hosts) = @ARGV;
            for my $wait (0, 1) {
              my $s = IO::Socket::INET->new(PeerAddr => $address, PeerPort => 8080, Timeout => 5) or die "connect";
              $s->autoflush(1);
              my ($first, $second) = map { "GET / HTTP/1.1\\r\\nHost: $_\\r\\n\\r\\n" } @hosts;
              if ($wait) { print {$s} $first; sysread($s, my $head, 4096) or die "no response"; print {$s} $second; }
              else { print {$s} $first . $second; }
              1 while sysread($s, my $rest, 4096);
              print "ended;";
            }' ${first} ${site}:8080 tenant.${RUN}.invalid`,
        ),
      ).toMatch(/^ended;ended;\nrc=0$/);
      expect(await fixtureRequests(fixture)).toBe(before + 2);
      // A protocol that carries no name gets nothing there: no banner from the
      // server, and no byte to it.
      expect(
        await inRuntime(
          containerId,
          `timeout 5 bash -c 'exec 3<>/dev/tcp/${first}/2525; printf "EHLO mail.test\\r\\n" >&3; cat <&3'`,
        ),
      ).not.toMatch(/220|EHLO/);
      // Such a client is better rejected at once: the port is closed to
      // answers from here on, also for the next address.
      expect(await opened("allowed-answers")).toEqual([`${first},tcp:31444`, `${first},tcp:8080`]);
      expect(await fetchCode(`http://${first}:2525/`)).toMatch(/rc=7$/);

      // A connection opened now is used again after each change below.
      await docker([
        "exec",
        "-d",
        "-u",
        "node",
        containerId,
        "perl",
        "-MIO::Socket::INET",
        "-e",
        `$SIG{PIPE} = 'IGNORE'; alarm 120;
         my $s = IO::Socket::INET->new(PeerAddr => $ARGV[0], PeerPort => 8080, Timeout => 5) or die $!;
         $s->autoflush(1);
         my $ask = sub {
           print {$s} "GET / HTTP/1.1\\r\\nHost: $ARGV[1]:8080\\r\\n\\r\\n"; my $head = '';
           while ($head !~ /\\r\\n\\r\\n/) { sysread($s, my $byte, 1) == 1 or return 'closed'; $head .= $byte; }
           my ($size) = $head =~ /content-length: (\\d+)/i; read($s, my $body, $size) == $size or return 'closed';
           return 'answered';
         };
         for my $step (1 .. 3) {
           select undef, undef, undef, 0.05 until $step == 1 || -e "/tmp/held.go$step";
           my $result = $ask->(); open(my $f, '>', "/tmp/held.tmp"); print {$f} $result; close $f;
           rename '/tmp/held.tmp', "/tmp/held.$step";
         }`,
        first,
        site,
      ]);
      const held = async (step: number) => {
        await inRuntime(containerId, `touch /tmp/held.go${step}`);
        return inRuntime(
          containerId,
          `for i in $(seq 1 100); do [ -s /tmp/held.${step} ] && break; sleep 0.1; done; cat /tmp/held.${step}`,
        );
      };
      expect(await held(1)).toMatch(/^answered\nrc=0$/);

      // The answer rotates and carries addresses that are no public host: only
      // the public one is opened.
      const fixtureAddress = (await inGateway(gateway, "ip", "route", "get", first)).split(" ")[2]!;
      await answerWith(second, fixtureAddress, "127.0.0.1", "169.254.169.254", "168.63.129.16");
      expect(await fetchCode(`http://${site}:8080/`)).toMatch(/^200\nrc=0$/);
      expect(await opened("allowed-answers")).toEqual([
        `${first},tcp:31444`,
        `${first},tcp:8080`,
        `${second},tcp:31444`,
        `${second},tcp:8080`,
      ]);

      // The first address runs out: new connections are refused, the open one
      // goes on, and a refresh of the firewall's own set changes neither, even
      // when that set held the first address too and loses it now.
      await answerWith(second);
      await inGateway(
        gateway,
        "ipset",
        "add",
        "allowed-domains",
        `${first},tcp:8080`,
        "timeout",
        "600",
      );
      await inGateway(
        gateway,
        "sh",
        "-c",
        `ipset -exist add allowed-answers ${first},tcp:8080 timeout 1`,
      );
      await Bun.sleep(2_500);
      await inGateway(gateway, "/usr/local/bin/update-firewall.sh", "--refresh");
      expect(await opened("allowed-domains")).not.toContain(`${first},tcp:8080`);
      expect(await fetchCode(`-H 'Host: ${site}' http://${first}:8080/`)).toMatch(/rc=7$/);
      expect(await held(2)).toMatch(/^answered\nrc=0$/);
      expect(await opened("allowed-answers")).toContain(`${second},tcp:8080`);

      // Removing the site closes its addresses and its open connection.
      await context.storage.updateEnvironment(environment.id, {
        allowedDomains: ["registry.npmjs.org"],
      });
      expect((await applyEnvironmentAllowedDomains(environment.id, context)).kind).toBe("applied");
      expect(await closed()).toEqual([]);
      expect(await held(3)).toMatch(/^closed\nrc=0$/);
      expect(await fetchCode(`-H 'Host: ${site}' http://${second}:8080/`)).toMatch(/rc=7$/);
    },
    LIVE_TIMEOUT_MS,
  );

  live(
    "the firewall report counts refused connections and queries since boot, and keeps no name",
    async () => {
      const { environmentNetworkPolicy } = await import("../src/core/containers/network");
      const { environment, context, containerId, gateway } = await createRuntime("refusals");
      expect(gateway).not.toBe(containerId);
      await startRuntime(containerId);
      // A label no other part of this gateway's state can contain.
      const secret = `r${RUN}c2VjcmV0`;
      const refused = (suffix: string) => `${secret}.${suffix}.invalid`;
      const refusals = async () =>
        (await environmentNetworkPolicy(environment.id, context)).effective?.refusals;
      const settle = async (expected: { connections: number; queries: number }) => {
        // The daemon rewrites its counts at most once a second.
        let seen = await refusals();
        for (let i = 0; i < 20 && JSON.stringify(seen) !== JSON.stringify(expected); i++) {
          await Bun.sleep(250);
          seen = await refusals();
        }
        return seen;
      };

      // The firewall's own boot checks ask for names off the list; they are
      // not counted, and neither is anything the workload's boot did.
      expect(await refusals()).toEqual({ connections: 0, queries: 0 });

      // Allowed traffic is not a refusal.
      expect(
        await inRuntime(
          containerId,
          "curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://registry.npmjs.org/",
        ),
      ).toMatch(/^200\nrc=0$/);
      expect(await dig(containerId, "registry.npmjs.org A")).toContain("status: NOERROR");
      const address = (
        await inRuntime(
          containerId,
          "getent ahostsv4 registry.npmjs.org | awk 'NR == 1 { print $1 }'",
        )
      ).split("\n")[0]!;
      expect(address).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      expect(await settle({ connections: 0, queries: 0 })).toEqual({ connections: 0, queries: 0 });

      // Three refused connections: two foreign SNIs at an allowed address,
      // and a foreign Host in plain HTTP on 443.
      for (const suffix of ["tls-one", "tls-two"]) {
        expect(
          await inRuntime(
            containerId,
            `curl -k -sS -o /dev/null --max-time 15 --resolve ${refused(suffix)}:443:${address} https://${refused(suffix)}/`,
          ),
        ).toMatch(/alert access denied[\s\S]*rc=35$/);
      }
      expect(
        await inRuntime(
          containerId,
          `curl -sS -w '\\n%{http_code}' --max-time 15 -H 'Host: ${refused("http")}' http://${address}:443/`,
        ),
      ).toMatch(/egress gateway refused this request[\s\S]*403\nrc=0$/);
      // Three refused queries: over UDP, over TCP, and sent straight to a
      // resolver off the host.
      for (const args of [
        `${refused("udp")} A`,
        `+tcp ${refused("tcp")} A`,
        `@192.0.2.53 ${refused("direct")} TXT`,
      ]) {
        expect(await dig(containerId, args)).toContain("status: REFUSED");
      }
      expect(await settle({ connections: 3, queries: 3 })).toEqual({ connections: 3, queries: 3 });

      // Counts only: the file holds two numbers, and no refused name is in
      // the gateway's files or its log.
      expect(
        await inGateway(gateway, "cat", "/run/orkestrator-firewall/egress-refusals.json"),
      ).toBe('{"refusedConnections":3,"refusedQueries":3}');
      expect(
        await inGateway(
          gateway,
          "sh",
          "-c",
          `grep -rlF '${secret}' /run /etc /tmp /var/log /root 2>/dev/null; echo "found=$?"`,
        ),
      ).toBe("found=1");
      const logs = await runCommand("docker", ["logs", gateway], { timeoutMs: 30_000 });
      expect(`${logs.stdout}${logs.stderr}`).not.toContain(secret);

      // A worker restart keeps the counts; the next refusal adds to them.
      const worker = await inGateway(
        gateway,
        "cat",
        "/run/orkestrator-firewall/egress-filter.ready",
      );
      await inGateway(gateway, "kill", "-KILL", worker);
      let restarted = "";
      for (let i = 0; i < 50; i++) {
        restarted = await inGateway(
          gateway,
          "cat",
          "/run/orkestrator-firewall/egress-filter.ready",
        ).catch(() => "");
        if (/^\d+$/.test(restarted) && restarted !== worker) break;
        await Bun.sleep(100);
      }
      expect(restarted).not.toBe(worker);
      expect(await refusals()).toEqual({ connections: 3, queries: 3 });
      expect(await dig(containerId, `${refused("after-restart")} A`)).toContain("status: REFUSED");
      expect(await settle({ connections: 3, queries: 4 })).toEqual({ connections: 3, queries: 4 });

      // A new boot of the gateway counts from zero again.
      await restart(containerId);
      expect(await refusals()).toEqual({ connections: 0, queries: 0 });
    },
    LIVE_TIMEOUT_MS,
  );

  // The kernel's own range leaves the daemon ports no client gets. A range
  // that leaves no room makes it use the kernel's, and only the rule holds.
  for (const { range, separate } of [
    { range: "32768 60999", separate: true },
    { range: "1024 65535", separate: false },
  ]) {
    live(
      `a client on the source port of the daemon's own query is not taken for the daemon (client ports ${range})`,
      async () => {
        const { containerId, gateway } = await createRuntime(separate ? "ports" : "ports-wide");
        await startRuntime(containerId);
        await useClientPorts(gateway, range);
        for (let i = 0; i < 5; i++) {
          expect(await dig(containerId, "registry.npmjs.org A")).toContain("status: NOERROR");
        }
        const [low, high] = range.split(" ").map(Number) as [number, number];
        const ports = directQueryPorts(
          await inGateway(gateway, "conntrack", "-L", "-p", "udp"),
          "127.0.0.11",
        );
        expect(ports.length).toBeGreaterThanOrEqual(5);
        // Apart, a client's question is never tracked as a part of the
        // daemon's flow and rejected.
        const shared = ports.filter((port) => port >= low && port <= high);
        expect(shared).toEqual(separate ? [] : ports);

        // A workload that takes the port on purpose, asking an upstream Docker
        // names by address: the established flow must not carry its question out.
        const upstream = await startFixture(gateway, separate ? "ports" : "ports-wide");
        const address = await docker([
          "inspect",
          "--format",
          "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
          upstream,
        ]);
        await docker([
          "exec",
          "-d",
          "-u",
          "root",
          upstream,
          "perl",
          "-MSocket",
          "-e",
          `socket(my $s, PF_INET, SOCK_DGRAM, 0) or die $!;
           bind($s, sockaddr_in(53, INADDR_ANY)) or die $!;
           open(my $seen, '>', '/tmp/questions') or die $!; $seen->autoflush(1);
           while (my $from = recv($s, my $question, 4096, 0)) {
             print {$seen} "$question\\n"; send($s, 'answer', 0, $from);
           }`,
        ]);
        const seen = () => docker(["exec", "-u", "root", upstream, "cat", "/tmp/questions"]);
        for (let i = 0; i < 30 && (await seen().catch(() => null)) === null; i++) {
          await Bun.sleep(100);
        }
        const accept = `OUTPUT 1 -p udp -d ${address} --dport 53 -m mark --mark 0x6f726b -j ACCEPT`;
        await inGateway(gateway, "iptables", "-I", ...accept.split(" "));
        expect(await askFrom(20053, gateway, address, "daemon", true)).toBe("answer");
        expect(await askFrom(20053, containerId, address, "workload", false)).toBe("nothing");
        expect(await seen()).toBe("daemon");
      },
      LIVE_TIMEOUT_MS,
    );
  }

  live(
    "a DNS flow tracked before the redirects is forgotten once they are in",
    async () => {
      const { containerId, gateway } = await createRuntime("old-flow");
      await startRuntime(containerId);
      // A marked question passes the redirects, so it is tracked with the
      // direct route a lookup before them gets. It is kept for ten minutes:
      // only a deletion can end it here.
      await askFrom(20054, gateway, "127.0.0.11", "old", true);
      const port = ["-p", "udp", "--orig-port-src", "20054"];
      await inGateway(gateway, "conntrack", "-U", ...port, "--timeout", "600");
      const tracked = async () =>
        directQueryPorts(
          await inGateway(gateway, "conntrack", "-L", "-p", "udp"),
          "127.0.0.11",
        ).includes(20054);
      expect(await tracked()).toBe(true);
      await inGateway(gateway, "/usr/local/bin/init-firewall.sh");
      expect(await tracked()).toBe(false);
    },
    LIVE_TIMEOUT_MS,
  );

  live(
    "a DNS check without an answer is asked again, a wrong answer refuses the start, and both are named",
    async () => {
      const { containerId, gateway } = await createRuntime("dns-check");
      await startRuntime(containerId);
      const daemon = "/usr/local/bin/orkestrator-egress-filter";
      const probe = "$name eq 'orkestrator-dns-probe.invalid'";
      await inGateway(gateway, "cp", "-p", daemon, "/root/daemon");
      /** Runs `code` before the daemon refuses a name over UDP, from its next boot. */
      const beforeRefusal = async (code: string) => {
        await inGateway(
          gateway,
          "perl",
          "-e",
          `local $/; open(my $in, '<', '/root/daemon') or die $!; my $text = <$in>;
           my $refusal = 'send($dns_udp, dns_answer($message, $flags, $question_end, $edns, 5)';
           my $at = index($text, $refusal); die 'no refusal' if $at < 0;
           substr($text, $at, 0) = $ARGV[1];
           open(my $out, '>', $ARGV[0]) or die $!; print {$out} $text; close $out or die $!;`,
          daemon,
          code,
        );
      };
      const refusedStart = async () => {
        const error = await restart(containerId).then(
          () => null,
          (reason: unknown) => reason as Error,
        );
        expect(await docker(["inspect", "--format", "{{.State.Running}}", containerId])).toBe(
          "false",
        );
        return error?.message ?? "the runtime started";
      };

      // Still starting: the first question is lost, the second is answered.
      await beforeRefusal(`next if ${probe} && !$main::lost++; `);
      await restart(containerId);
      expect(await docker(["logs", "--tail", "40", gateway])).toContain(
        "No answer from the name checks yet (no reply within 3 seconds); asking again (attempt 2 of 3)",
      );

      await beforeRefusal(`next if ${probe}; `);
      const silent = await refusedStart();
      expect(silent).toContain("The gateway's name checks did not answer");
      expect(silent).not.toContain("not blocking");
      expect(silent).toContain("the name checks gave no answer to 3 DNS questions");

      await beforeRefusal(
        `if (${probe}) { send($dns_udp, dns_answer($message, $flags, $question_end, $edns, 3), 0, $from); next; } `,
      );
      const answered = await refusedStart();
      expect(answered).toContain("not blocking as it should");
      expect(answered).toContain(
        "a name off the allowlist was not refused by DNS (it answered NXDOMAIN)",
      );

      await inGateway(gateway, "cp", "-p", "/root/daemon", daemon);
      await restart(containerId);
      expect(await dig(containerId, `${BLOCKED} A`)).toContain("status: REFUSED");
    },
    LIVE_TIMEOUT_MS,
  );

  live(
    "a full-mode runtime has no gateway and no name checks",
    async () => {
      const { environmentNetworkPolicy } = await import("../src/core/containers/network");
      const { environment, context, containerId, gateway } = await createRuntime("full", {
        mode: "full",
      });
      expect(gateway).toBe(containerId);
      await startRuntime(containerId);
      const policy = await environmentNetworkPolicy(environment.id, context);
      expect(policy.enforcement).toBe("none");
      expect(policy.effective?.mode).toBe("full");
      expect(policy.effective?.egressFilter ?? null).toBeNull();
      expect(await dig(containerId, "registry.npmjs.org A")).toContain("status: NOERROR");
      // A reserved name is answered by Docker's resolver as it always was.
      const answer = await dig(containerId, "orkestrator-dns-probe.invalid A");
      expect(answer).not.toContain("REFUSED");
      expect(answer).not.toContain("EDE");
      expect(
        await docker([
          "exec",
          containerId,
          "sh",
          "-c",
          "pgrep -f '[o]rkestrator-egress-filter' | wc -l; test -e /etc/orkestrator/egress-filter; echo $?",
        ]),
      ).toBe("0\n1");
    },
    LIVE_TIMEOUT_MS,
  );

  live(
    "the rollback switch creates a gateway without name checks, and it stays that way",
    async () => {
      const { environmentNetworkPolicy } = await import("../src/core/containers/network");
      const previous = process.env.ORKESTRATOR_EGRESS_FILTER;
      process.env.ORKESTRATOR_EGRESS_FILTER = "off";
      let created: Awaited<ReturnType<typeof createRuntime>>;
      try {
        created = await createRuntime("rollback");
      } finally {
        if (previous === undefined) delete process.env.ORKESTRATOR_EGRESS_FILTER;
        else process.env.ORKESTRATOR_EGRESS_FILTER = previous;
      }
      const { environment, context, containerId, gateway } = created;
      const fixture = await startFixture(gateway, "rollback");
      await startRuntime(containerId);
      expect(await inGateway(gateway, "cat", "/etc/orkestrator/egress-filter")).toBe("off");
      expect(
        (await environmentNetworkPolicy(environment.id, context)).effective?.egressFilter,
      ).toBe("off");
      const fixtureAddress = (
        await inRuntime(containerId, `getent ahostsv4 ${FIXTURE} | awk 'NR == 1 { print $1 }'`)
      ).split("\n")[0]!;
      const before = await fixtureRequests(fixture);
      expect(
        await inRuntime(
          containerId,
          `curl -sS --max-time 15 -H 'Host: tenant.${RUN}.invalid' http://${fixtureAddress}:8080/`,
        ),
      ).toContain(`"host":"tenant.${RUN}.invalid"`);
      expect(await fixtureRequests(fixture)).toBe(before + 1);
      expect(await dig(containerId, `${BLOCKED} A`)).not.toContain("EDE");
      // Without the checks an answer opens nothing: an address the firewall's
      // own lookups did not return stays refused after a lookup returned it.
      expect(await inGateway(gateway, "iptables-save")).not.toContain("allowed-answers");
      await inGateway(
        gateway,
        "sh",
        "-c",
        'awk \'$1 == "registry.npmjs.org" { print $2 }\' /var/lib/orkestrator/domain-addresses | while read -r a; do ipset del allowed-domains "$a,tcp:443"; done',
      );
      expect(
        await inRuntime(
          containerId,
          "getent ahostsv4 registry.npmjs.org >/dev/null && curl -sS -o /dev/null --max-time 10 https://registry.npmjs.org/",
        ),
      ).toMatch(/rc=7$/);
      // A restart with the switch gone keeps what the gateway recorded.
      await restart(containerId);
      expect(
        (await environmentNetworkPolicy(environment.id, context)).effective?.egressFilter,
      ).toBe("off");
    },
    LIVE_TIMEOUT_MS,
  );

  liveOlder(
    "an older image under this backend keeps address-only enforcement, and a start does not change it",
    async () => {
      const { environmentNetworkPolicy } = await import("../src/core/containers/network");
      const { environment, context, containerId, gateway } = await createRuntime("older", {
        image: OLDER_IMAGE,
      });
      expect(gateway).not.toBe(containerId);
      const fixture = await startFixture(gateway, "older");
      await startRuntime(containerId);
      const check = async () => {
        const policy = await environmentNetworkPolicy(environment.id, context);
        expect(policy.enforcement).toBe("gateway");
        expect(policy.effective?.state).toBe("applied");
        // The older report has no field, which reads as "not checked".
        expect(policy.effective?.egressFilter).toBeNull();
        expect(
          await docker([
            "exec",
            gateway,
            "sh",
            "-c",
            "test -e /etc/orkestrator/egress-filter; echo $?",
          ]),
        ).toBe("1");
        const fixtureAddress = (
          await inRuntime(containerId, `getent ahostsv4 ${FIXTURE} | awk 'NR == 1 { print $1 }'`)
        ).split("\n")[0]!;
        const before = await fixtureRequests(fixture);
        expect(
          await inRuntime(
            containerId,
            `curl -sS --max-time 15 -H 'Host: tenant.${RUN}.invalid' http://${fixtureAddress}:8080/`,
          ),
        ).toContain(`"host":"tenant.${RUN}.invalid"`);
        expect(await fixtureRequests(fixture)).toBe(before + 1);
        expect(await dig(containerId, `${BLOCKED} A`)).not.toContain("EDE");
      };
      await check();
      await restart(containerId);
      await check();
    },
    LIVE_TIMEOUT_MS,
  );
});
