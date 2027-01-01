import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fixtureScript,
  policyPath,
  read,
  SHELL_FIXTURE_TEST_TIMEOUT_MS,
  statusFile,
  withCallerPath,
  withDir,
  writeStub,
} from "./firewall-test-support";
import { firewallFailureReason } from "../../apps/backend/src/core/containers/index.js";
import {
  formatGithubRangesSeed,
  githubRangesSeed,
  githubRangesSeedDirectory,
} from "../../apps/backend/src/core/git/index.js";
import { gnuToolPath, missingGnuTools, titleWithSkip } from "./gnu-shell-tools";

// Expiry stamps go through GNU `date -d`.
const NO_GNU_DATE = missingGnuTools("date");

// Most cases run a real firewall script; see SHELL_FIXTURE_TEST_TIMEOUT_MS.
setDefaultTimeout(SHELL_FIXTURE_TEST_TIMEOUT_MS);

describe("container firewall policy", () => {
  test("installs fail-closed policies before mutating firewall state", () => {
    const script = read("docker/init-firewall.sh");
    const trap = script.indexOf("trap 'firewall_command_failed");
    const outputDrop = script.indexOf("iptables -P OUTPUT DROP", trap);
    const firstFlush = script.indexOf("iptables -F");

    expect(trap).toBeGreaterThan(-1);
    expect(outputDrop).toBeGreaterThan(trap);
    expect(firstFlush).toBeGreaterThan(outputDrop);
    expect(script).not.toContain("iptables -P OUTPUT ACCEPT");
  });

  test("scopes DNS to configured resolvers and has no blanket SSH exception", () => {
    const script = read("docker/init-firewall.sh");
    const activeLines = script
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    const dnsRules = activeLines.filter(
      (line) => line.includes("--dport 53") && !line.includes("! --dport 53"),
    );

    // With name checks every query is first redirected to the gateway's
    // daemon (firewall-egress-filter.test.ts). Then: resolv.conf nameservers,
    // plus the embedded resolver's upstreams that Docker names in resolv.conf
    // on a user-defined network, for the daemon's marked queries only when it
    // runs. The rule between them refuses an unmarked query that skipped the
    // redirects.
    expect(dnsRules).toEqual([
      'iptables -t nat -I OUTPUT 1 -p "$protocol" --dport 53 ! -d 127.0.0.0/8 -m mark ! --mark "$ORK_FILTER_MARK" \\',
      'iptables -t nat -I OUTPUT 1 -p "$protocol" --dport 53 -d 127.0.0.11 -m mark ! --mark "$ORK_FILTER_MARK" \\',
      'iptables -A OUTPUT -p udp ! -d 127.0.0.0/8 ! --sport "$ORK_FILTER_DNS_PORT" --dport 53 \\',
      'iptables -A OUTPUT -p udp -d "$resolver" --dport 53 "${FILTER_MATCH[@]}" -j ACCEPT',
      'iptables -A OUTPUT -p tcp -d "$resolver" --dport 53 "${FILTER_MATCH[@]}" -j ACCEPT',
      'iptables -A OUTPUT -p udp -d "$upstream" --dport 53 "${FILTER_MATCH[@]}" -j ACCEPT',
      'iptables -A OUTPUT -p tcp -d "$upstream" --dport 53 "${FILTER_MATCH[@]}" -j ACCEPT',
    ]);
    expect(activeLines[activeLines.indexOf(dnsRules[2]!) + 1]).toBe(
      '-m mark ! --mark "$ORK_FILTER_MARK" -j REJECT',
    );
    expect(activeLines.some((line) => line.includes("--dport 22"))).toBe(false);
  });

  test("gateway DNS and host lookups use private snapshots instead of shared network files", () => {
    const dir = mkdtempSync(join(tmpdir(), "ork-trusted-dns-"));
    try {
      fixtureScript(dir, "update-firewall.sh");
      const trusted = join(dir, "policy", "trusted-network");
      const bin = join(dir, "bin");
      mkdirSync(trusted, { recursive: true });
      mkdirSync(bin);
      writeFileSync(join(trusted, "resolv.conf"), "nameserver 203.0.113.53\n");
      writeFileSync(join(trusted, "host-addresses"), "192.0.2.10\n");
      writeStub(bin, "dig", `printf '%s\\n' "$*" >> "${join(dir, "lookups")}"; echo 192.0.2.20`);
      writeStub(bin, "getent", "exit 99");
      const result = Bun.spawnSync({
        cmd: [
          "bash",
          "-ec",
          `source '${join(dir, "lib", "firewall-domains.sh")}'; ork_dig +short A allowed.test; ork_host_addresses`,
        ],
        env: { ...process.env, PATH: `${bin}:${gnuToolPath}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toBe("192.0.2.20\n192.0.2.10\n");
      expect(readFileSync(join(dir, "lookups"), "utf8")).toBe(
        "-r @203.0.113.53 +short A allowed.test\n",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not let node override firewall policy through sudo", () => {
    const dockerfile = read("docker/Dockerfile");
    const wrapper = read("docker/run-root-setup.sh");
    const entrypoint = read("docker/entrypoint.sh");
    const bootstrap = read("docker/network-policy-entrypoint.sh");

    expect(dockerfile).not.toContain("SETENV:");
    expect(dockerfile).not.toMatch(/node\s+ALL=\(orkroot\)\s+NOPASSWD:\s+ALL/);
    expect(wrapper).toContain(`${policyPath}/network-mode`);
    // The root entrypoint runs the firewall before privileges drop; node has
    // no grant for it, and the node entrypoint only reads the recorded result.
    expect(entrypoint).not.toContain("sudo /usr/local/bin/init-firewall.sh");
    expect(entrypoint).toContain("/run/orkestrator-network/firewall-boot");
    expect(entrypoint).toContain(`${policyPath}/network-mode`);
    expect(bootstrap.indexOf("elif /usr/local/bin/init-firewall.sh; then")).toBeGreaterThan(0);
    expect(bootstrap.indexOf("elif /usr/local/bin/init-firewall.sh; then")).toBeLessThan(
      bootstrap.indexOf("exec setpriv"),
    );
    expect(bootstrap).toContain("chown root:root");
    expect(bootstrap).toContain(
      "if [ ! -e /etc/orkestrator/network-mode ] && [ ! -e /etc/orkestrator/allowed-domains ]",
    );
    expect(bootstrap).toContain("exec setpriv --reuid=node --regid=node --init-groups");
    // setpriv comes from util-linux, installed in the one apt layer; a later
    // `apt-get update` would only re-download the package lists.
    expect(dockerfile).toMatch(/^ {2}util-linux \\$/m);
    expect(dockerfile.match(/apt-get update/g)).toHaveLength(1);
    expect(dockerfile).toContain("&& command -v setpriv");
    expect(dockerfile).toContain("setpriv --reuid=node --regid=node --init-groups id -u");
    expect(dockerfile).toContain("USER node\n\n# Default terminal settings");
    expect(dockerfile).toContain(
      'ENTRYPOINT ["/usr/bin/sudo", "/usr/local/bin/network-policy-entrypoint.sh"]',
    );
    expect(dockerfile).not.toContain("update-firewall.sh *");
    expect(dockerfile).not.toContain("NOPASSWD: /usr/local/bin/init-firewall.sh");
    expect(dockerfile).toContain("NOPASSWD: /usr/local/bin/run-root-setup.sh *");
    // The gateway entrypoint is never a sudo target.
    expect(dockerfile).not.toContain("NOPASSWD: /usr/local/bin/orkestrator-egress-gateway");
  });

  test("privileged scripts read only the root-owned policy", () => {
    for (const path of ["docker/init-firewall.sh", "docker/run-root-setup.sh"]) {
      const script = read(path);
      expect(script).toContain(policyPath);
      expect(script).not.toContain("/proc/1/environ");
      expect(script).not.toContain("ORKESTRATOR_PID1_ENVIRON");
      expect(script).not.toContain("setpriv");
    }
  });

  test("root bootstrap records network policy once and ignores later caller values", () => {
    const dir = mkdtempSync(join(tmpdir(), "ork-policy-boot-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const script = join(dir, "network-policy-entrypoint.sh");
      writeFileSync(
        script,
        withCallerPath(read("docker/network-policy-entrypoint.sh"))
          .replaceAll(policyPath, join(dir, "policy"))
          .replaceAll("/run/orkestrator-network", join(dir, "run-network"))
          .replaceAll("/usr/local/bin/init-firewall.sh", join(dir, "init-firewall.sh"))
          .replaceAll("/usr/local/bin/entrypoint.sh", join(dir, "node-entrypoint.sh")),
      );
      writeStub(bin, "install", 'mkdir -p "${@: -1}"');
      writeStub(bin, "chown", "exit 0");
      writeStub(bin, "stat", "printf '0:644\\n'");
      writeStub(bin, "setpriv", 'shift 3; exec "$@"');
      writeFileSync(join(dir, "node-entrypoint.sh"), "#!/bin/bash\nprintf 'node-entrypoint\\n'\n");
      chmodSync(join(dir, "node-entrypoint.sh"), 0o755);

      const run = (mode: string, domains: string) =>
        Bun.spawnSync({
          cmd: ["bash", script],
          env: {
            ...process.env,
            PATH: `${bin}:${gnuToolPath}`,
            NETWORK_MODE: mode,
            ALLOWED_DOMAINS: domains,
          },
          stdout: "pipe",
          stderr: "pipe",
        });

      expect(run("invalid", "forged.example").exitCode).toBe(1);
      const first = run("restricted", "example.org");
      expect(first.exitCode).toBe(0);
      expect(first.stdout.toString()).toContain("node-entrypoint");
      const second = run("full", "forged.example");
      expect(second.exitCode).toBe(0);
      expect(readFileSync(join(dir, "policy/network-mode"), "utf8")).toBe("restricted\n");
      expect(readFileSync(join(dir, "policy/allowed-domains"), "utf8")).toBe("example.org\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bootstraps GitHub metadata through a scoped dig and an ipset", () => {
    const script = read("docker/init-firewall.sh");
    expect(script).toContain(`${policyPath}/network-mode`);
    expect(script).toContain(`${policyPath}/allowed-domains`);
    expect(script).toContain("dig +short A api.github.com");
    expect(script).toContain("ork_create_set allowed-domains");
    const library = read("docker/firewall-domains.sh");
    expect(library).toContain("local type=hash:net\n");
    expect(library).toContain("type=hash:net,port");
    expect(library).toContain('ipset create "$1" "$type" timeout 0 maxelem "$ORK_MAX_ENTRIES"');
    // Policy 3 matches address and port; earlier policies the address alone.
    expect(script).toContain(
      "iptables -A OUTPUT -m set --match-set allowed-domains dst,dst -j ACCEPT",
    );
    expect(script).toContain("iptables -A OUTPUT -m set --match-set allowed-domains dst -j ACCEPT");
  });

  test("root setup trusts policy files and denies missing or restricted mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "ork-root-setup-"));
    try {
      const wrapper = fixtureScript(dir, "run-root-setup.sh");
      const policy = join(dir, "policy");
      mkdirSync(policy);
      const run = () =>
        Bun.spawnSync({
          cmd: ["bash", wrapper, "echo ran-ok"],
          env: {
            ...process.env,
            NETWORK_MODE: "full",
            ORKESTRATOR_PID1_ENVIRON: join(dir, "forged"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });

      for (const mode of [null, "restricted", "invalid"]) {
        if (mode === null) rmSync(join(policy, "network-mode"), { force: true });
        else writeFileSync(join(policy, "network-mode"), `${mode}\n`);
        const denied = run();
        expect(denied.exitCode).toBe(1);
        expect(denied.stdout.toString()).not.toContain("ran-ok");
      }

      writeFileSync(join(policy, "network-mode"), "full\n");
      const allowed = run();
      expect(allowed.exitCode).toBe(0);
      expect(allowed.stdout.toString()).toContain("ran-ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("firewall skips only stored full mode and fails when policy is unreadable", () => {
    const dir = mkdtempSync(join(tmpdir(), "ork-firewall-mode-"));
    try {
      const script = fixtureScript(dir, "init-firewall.sh");
      const policy = join(dir, "policy");
      mkdirSync(policy);
      writeFileSync(join(policy, "allowed-domains"), "\n");
      const run = () =>
        Bun.spawnSync({
          cmd: ["bash", script],
          env: { ...process.env, NETWORK_MODE: "full", ALLOWED_DOMAINS: "forged.example" },
          stdout: "pipe",
          stderr: "pipe",
        });

      expect(run().exitCode).not.toBe(0);
      writeFileSync(join(policy, "network-mode"), "full\n");
      const full = run();
      expect(full.exitCode).toBe(0);
      expect(full.stdout.toString()).toContain("skipping firewall configuration");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("firewall uses stored domains and tolerates a repeated GitHub bootstrap range", () => {
    const dir = mkdtempSync(join(tmpdir(), "ork-firewall-"));
    try {
      const script = fixtureScript(dir, "init-firewall.sh");
      const policy = join(dir, "policy");
      const bin = join(dir, "bin");
      mkdirSync(policy);
      mkdirSync(bin);
      writeFileSync(join(policy, "network-mode"), "restricted\n");
      writeFileSync(join(policy, "allowed-domains"), "example.org\n");
      writeStub(bin, "iptables", 'printf "iptables %s\\n" "$*" >> "$CALL_LOG"');
      writeStub(bin, "iptables-save", "exit 0");
      writeStub(bin, "ip6tables", 'printf "ip6tables %s\\n" "$*" >> "$CALL_LOG"');
      writeStub(bin, "getent", "exit 2");
      writeStub(
        bin,
        "ipset",
        `
printf 'ipset %s\\n' "$*" >> "$CALL_LOG"
case "$1" in
  create) : > "$IPSET_STATE" ;;
  add)
    allow_duplicate=false
    if [ "$2" = -exist ]; then allow_duplicate=true; shift; fi
    entry="\${3%/32}"
    if grep -Fxq "$entry" "$IPSET_STATE"; then
      [ "$allow_duplicate" = true ] || exit 1
    else
      printf '%s\\n' "$entry" >> "$IPSET_STATE"
    fi
    ;;
esac`,
      );
      writeStub(
        bin,
        "dig",
        `
if [ "$1" = +short ]; then printf '192.0.2.10\\n'; exit; fi
printf 'example.org. 60 IN A 192.0.2.11\\n'`,
      );
      writeStub(
        bin,
        "curl",
        `
case "$*" in
  *api.github.com/meta*) printf '{"web":["192.0.2.10/32"],"api":[],"git":[]}\\n' ;;
  *example.com*) exit 22 ;;
  *) exit 0 ;;
esac`,
      );
      writeStub(
        bin,
        "jq",
        `
case "$*" in
  *'.web and .api and .git'*) cat >/dev/null; exit 0 ;;
  *) cat >/dev/null; printf '192.0.2.10/32\\n' ;;
esac`,
      );
      writeStub(bin, "aggregate", "cat");
      writeStub(bin, "ip", "printf 'default via 172.17.0.1 dev eth0\\n'");

      const result = Bun.spawnSync({
        cmd: ["bash", script],
        env: {
          ...process.env,
          PATH: `${bin}:${gnuToolPath}`,
          NETWORK_MODE: "full",
          ALLOWED_DOMAINS: "forged.example",
          CALL_LOG: join(dir, "calls"),
          IPSET_STATE: join(dir, "ipset-state"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      const calls = readFileSync(join(dir, "calls"), "utf8");
      expect(calls).toContain("ipset add -exist allowed-domains 192.0.2.10/32 timeout 0");
      // The stored domain resolves into an expiring entry; the caller's
      // environment is ignored.
      expect(calls).toContain("ipset add -exist allowed-domains 192.0.2.11 timeout 21600");
      expect(calls).not.toContain("forged.example");
      expect(result.stdout.toString()).not.toContain("forged.example");
      expect(calls).toContain("iptables -P OUTPUT DROP");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("policy 2 narrows host access to named ports and records what it applied", () => {
    const dir = mkdtempSync(join(tmpdir(), "ork-firewall-v2-"));
    try {
      const script = fixtureScript(dir, "init-firewall.sh");
      const policy = join(dir, "policy");
      const bin = join(dir, "bin");
      mkdirSync(policy);
      mkdirSync(bin);
      writeFileSync(join(policy, "network-mode"), "restricted\n");
      writeFileSync(join(policy, "allowed-domains"), "example.org\n");
      writeFileSync(join(policy, "network-policy"), "2\n");
      writeFileSync(join(policy, "host-service-ports"), "41234\n");
      writeFileSync(join(policy, "ingress-ports"), "4096,5173\n");
      writeStub(bin, "iptables", 'printf "iptables %s\\n" "$*" >> "$CALL_LOG"');
      writeStub(bin, "ip6tables", 'printf "ip6tables %s\\n" "$*" >> "$CALL_LOG"');
      writeStub(bin, "iptables-save", "exit 0");
      writeStub(
        bin,
        "ipset",
        'printf "ipset %s\\n" "$*" >> "$CALL_LOG"; [ "$1" = list ] && printf "Members:\\n192.0.2.10\\n"; exit 0',
      );
      writeStub(
        bin,
        "dig",
        "if [ \"$1\" = +short ]; then printf '192.0.2.10\\n'; exit; fi\nprintf 'example.org. 60 IN A 192.0.2.11\\n'",
      );
      writeStub(
        bin,
        "curl",
        `case "$*" in *api.github.com/meta*) printf '{}\\n' ;; *example.com*) exit 22 ;; *) exit 0 ;; esac`,
      );
      writeStub(
        bin,
        "jq",
        "cat >/dev/null; case \"$*\" in *'.web and'*) exit 0 ;; *) printf '192.0.2.10/32\\n' ;; esac",
      );
      writeStub(bin, "aggregate", "cat");
      writeStub(bin, "ip", "printf 'default via 172.20.0.1 dev eth0\\n'");
      writeStub(bin, "getent", "printf '172.17.0.1 STREAM host.docker.internal\\n'");
      const result = Bun.spawnSync({
        cmd: ["bash", script],
        env: {
          ...process.env,
          PATH: `${bin}:${gnuToolPath}`,
          CALL_LOG: join(dir, "calls"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      const calls = readFileSync(join(dir, "calls"), "utf8");
      expect(calls).not.toContain("/24");
      expect(calls).toContain(
        "iptables -A ORK_HOST_SERVICES -p tcp -d 172.20.0.1 --dport 41234 -j ACCEPT",
      );
      expect(calls).toContain(
        "iptables -A ORK_HOST_SERVICES -p tcp -d 172.17.0.1 --dport 41234 -j ACCEPT",
      );
      expect(calls).toContain(
        "iptables -A INPUT -p tcp --dport 4096 -m state --state NEW -j ACCEPT",
      );
      expect(calls).toContain(
        "iptables -A INPUT -p tcp --dport 5173 -m state --state NEW -j ACCEPT",
      );
      expect(calls).not.toMatch(/iptables -A INPUT -s /);
      expect(calls).toContain("ip6tables -P OUTPUT DROP");
      // Policy 2 still allows whole addresses, open on every port.
      expect(calls).toContain("ipset create allowed-domains hash:net timeout 0 maxelem 32768");
      expect(calls).toContain(
        "iptables -A OUTPUT -m set --match-set allowed-domains dst -j ACCEPT",
      );
      expect(calls).toContain("ipset add -exist allowed-domains 192.0.2.11 timeout 21600");
      expect(calls).not.toContain(",tcp:");
      const status = JSON.parse(readFileSync(statusFile(dir), "utf8"));
      expect(status).toMatchObject({
        policy: 2,
        mode: "restricted",
        state: "applied",
        hostServicePorts: "41234",
        ipv6: "blocked",
        allowedEntries: 1,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("policy 3 allows address, protocol and port tuples", () => {
    const dir = mkdtempSync(join(tmpdir(), "ork-firewall-v3-"));
    try {
      const script = fixtureScript(dir, "init-firewall.sh");
      const policy = join(dir, "policy");
      const bin = join(dir, "bin");
      mkdirSync(policy);
      mkdirSync(bin);
      writeFileSync(join(policy, "network-mode"), "restricted\n");
      writeFileSync(
        join(policy, "allowed-domains"),
        "example.org,example.org:5432,example.org:443/udp,example.org:0,bad.example:99999\n",
      );
      writeFileSync(join(policy, "network-policy"), "3\n");
      writeFileSync(join(policy, "host-service-ports"), "41234\n");
      writeFileSync(join(policy, "ingress-ports"), "4096\n");
      writeStub(bin, "iptables", 'printf "iptables %s\\n" "$*" >> "$CALL_LOG"');
      writeStub(bin, "ip6tables", 'printf "ip6tables %s\\n" "$*" >> "$CALL_LOG"');
      writeStub(bin, "iptables-save", "exit 0");
      writeStub(
        bin,
        "ipset",
        'printf "ipset %s\\n" "$*" >> "$CALL_LOG"; [ "$1" = list ] && printf "Members:\\n192.0.2.10,tcp:443\\n"; exit 0',
      );
      writeStub(
        bin,
        "dig",
        "printf 'dig %s\\n' \"$*\" >> \"$CALL_LOG\"\nif [ \"$1\" = +short ]; then printf '192.0.2.10\\n'; exit; fi\nprintf 'example.org. 60 IN A 192.0.2.11\\n'",
      );
      writeStub(
        bin,
        "curl",
        `case "$*" in *api.github.com/meta*) printf '{}\\n' ;; *example.com*) exit 22 ;; *) exit 0 ;; esac`,
      );
      writeStub(
        bin,
        "jq",
        "cat >/dev/null; case \"$*\" in *'.web and'*) exit 0 ;; *) printf '192.0.2.10/32\\n' ;; esac",
      );
      writeStub(bin, "aggregate", "cat");
      writeStub(bin, "ip", "printf 'default via 172.20.0.1 dev eth0\\n'");
      writeStub(bin, "getent", "exit 2");
      const result = Bun.spawnSync({
        cmd: ["bash", script],
        env: { ...process.env, PATH: `${bin}:${gnuToolPath}`, CALL_LOG: join(dir, "calls") },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      const calls = readFileSync(join(dir, "calls"), "utf8");
      expect(calls).toContain("ipset create allowed-domains hash:net,port timeout 0 maxelem 32768");
      expect(calls).toContain(
        "iptables -A OUTPUT -m set --match-set allowed-domains dst,dst -j ACCEPT",
      );
      expect(calls).not.toContain("--match-set allowed-domains dst -j ACCEPT");
      // The metadata bootstrap is HTTPS only; GitHub's ranges are HTTPS and SSH.
      expect(calls).toContain("ipset add -exist allowed-domains 192.0.2.10,tcp:443 timeout 0");
      expect(calls).toContain("ipset add -exist allowed-domains 192.0.2.10/32,tcp:443 timeout 0");
      expect(calls).toContain("ipset add -exist allowed-domains 192.0.2.10/32,tcp:22 timeout 0");
      // A bare domain is TCP 443; an entry with a port opens exactly that tuple.
      for (const tuple of ["tcp:443", "tcp:5432", "udp:443"]) {
        expect(calls).toContain(
          `ipset add -exist allowed-domains 192.0.2.11,${tuple} timeout 21600`,
        );
      }
      expect(calls).not.toMatch(/allowed-domains 192\.0\.2\.11 timeout/);
      expect(calls).not.toContain("tcp:0");
      expect(calls).not.toContain("99999");
      // One lookup per domain, however many ports its entries name.
      expect(calls.split("\n").filter((line) => line.endsWith(" A example.org"))).toHaveLength(1);
      // There is still no SSH rule outside the allowlist.
      expect(calls).not.toContain("--dport 22");
      // Host services and ingress keep their policy 2 rules.
      expect(calls).toContain(
        "iptables -A ORK_HOST_SERVICES -p tcp -d 172.20.0.1 --dport 41234 -j ACCEPT",
      );
      expect(calls).toContain(
        "iptables -A INPUT -p tcp --dport 4096 -m state --state NEW -j ACCEPT",
      );
      expect(JSON.parse(readFileSync(statusFile(dir), "utf8"))).toMatchObject({
        policy: 3,
        state: "applied",
        resolvedDomains: 1,
        invalidDomains: 2,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    [3, "example.org", "example.com", true],
    [2, "example.org,example.com", "example.net", false],
    [3, "example.org,example.com", "example.net", false],
    [3, "example.com:443", "example.net", false],
    [3, "example.com:443/tcp", "example.net", false],
    [3, " EXAMPLE.COM:443/tcp ", "example.net", false],
    [3, "example.com:80", "example.com", false],
    [3, "example.com:443/udp", "example.com", false],
    [3, "example.com,example.net:443,example.org:443/tcp", "", false],
  ])(
    "policy %i allowlist %s chooses blocked HTTPS probe %s (interrupted: %s)",
    (version, domains, probe, interrupted) => {
      const dir = mkdtempSync(join(tmpdir(), "ork-firewall-probe-"));
      try {
        const script = fixtureScript(dir, "init-firewall.sh");
        if (interrupted) {
          // Exit the probe subshell before the runner can record a verdict.
          const source = readFileSync(script, "utf8");
          const replaced = source.replace(/^blocked_probe\(\).*$/m, "blocked_probe() { exit 7; }");
          expect(replaced).not.toBe(source);
          writeFileSync(script, replaced);
        }
        const probeTmp = join(dir, "probe-tmp");
        mkdirSync(probeTmp);
        const policy = join(dir, "policy");
        const bin = join(dir, "bin");
        mkdirSync(policy);
        mkdirSync(bin);
        writeFileSync(join(policy, "network-mode"), "restricted\n");
        writeFileSync(join(policy, "allowed-domains"), `${domains}\n`);
        writeFileSync(join(policy, "network-policy"), `${version}\n`);
        writeStub(bin, "iptables", 'printf "iptables %s\\n" "$*" >> "$CALL_LOG"');
        writeStub(bin, "ip6tables", "exit 0");
        writeStub(bin, "iptables-save", "exit 0");
        writeStub(bin, "ipset", "exit 0");
        writeStub(
          bin,
          "dig",
          "if [ \"$1\" = +short ]; then printf '192.0.2.10\\n'; exit; fi\nprintf 'x. 60 IN A 192.0.2.11\\n'",
        );
        // Only the expected blocked probe fails; allowed HTTPS probes succeed.
        writeStub(
          bin,
          "curl",
          `printf 'curl %s\\n' "$*" >> "$CALL_LOG"; case "$*" in *api.github.com/meta*) printf '{}\\n' ;; *https://${probe || "unused.invalid"}*) exit 7 ;; *) exit 0 ;; esac`,
        );
        writeStub(
          bin,
          "jq",
          "cat >/dev/null; case \"$*\" in *'.web and'*) exit 0 ;; *) printf '192.0.2.10/32\\n' ;; esac",
        );
        writeStub(bin, "aggregate", "cat");
        writeStub(bin, "ip", "printf 'default via 172.20.0.1 dev eth0\\n'");
        writeStub(bin, "getent", "exit 2");
        const result = Bun.spawnSync({
          cmd: ["bash", script],
          env: {
            ...process.env,
            PATH: `${bin}:${gnuToolPath}`,
            TMPDIR: probeTmp,
            CALL_LOG: join(dir, "calls"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(readdirSync(probeTmp)).toEqual([]);
        if (interrupted) {
          expect(result.exitCode).toBe(1);
          expect(result.stdout.toString()).toContain(
            "blocked-host probe did not record a valid status",
          );
          expect(JSON.parse(readFileSync(statusFile(dir), "utf8")).state).toBe("failed");
          return;
        }
        expect(result.exitCode).toBe(0);
        const calls = readFileSync(join(dir, "calls"), "utf8");
        for (const candidate of ["example.com", "example.net", "example.org"]) {
          expect(calls.includes(`curl --connect-timeout 5 https://${candidate}`)).toBe(
            candidate === probe,
          );
        }
        if (!probe) expect(calls).toContain("iptables -C OUTPUT -j REJECT");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test.each([
    { failures: 0, leak: false, attempts: 1 },
    { failures: 1, leak: false, attempts: 2 },
    { failures: 2, leak: false, attempts: 3 },
    { failures: 3, leak: false, attempts: 3 },
    // A leak is reported as before, without waiting for GitHub to be retried.
    { failures: 3, leak: true, attempts: 1 },
    { failures: 0, leak: true, attempts: 1 },
  ])(
    "GitHub timing out $failures times with a leak ($leak) is asked $attempts times",
    ({ failures, leak, attempts }) => {
      withDir((dir) => {
        const script = fixtureScript(dir, "init-firewall.sh");
        const bin = join(dir, "bin");
        for (const name of ["policy", "bin"]) mkdirSync(join(dir, name));
        writeFileSync(join(dir, "policy", "network-mode"), "restricted\n");
        writeFileSync(join(dir, "policy", "allowed-domains"), "none\n");
        for (const name of ["iptables", "ip6tables"]) {
          writeStub(bin, name, `printf '${name} %s\\n' "$*" >> "$CALL_LOG"`);
        }
        for (const name of ["iptables-save", "ipset"]) writeStub(bin, name, "exit 0");
        writeStub(bin, "dig", "printf '192.0.2.10\\n'");
        writeStub(bin, "ip", "printf 'default via 172.20.0.1 dev eth0\\n'");
        writeStub(bin, "getent", "exit 2");
        writeStub(bin, "aggregate", "cat");
        writeStub(
          bin,
          "jq",
          "cat >/dev/null; case \"$*\" in *'.web and'*) exit 0 ;; *) printf '192.0.2.10/32\\n' ;; esac",
        );
        writeStub(bin, "sleep", `printf 'sleep %s\\n' "$*" >> "$CALL_LOG"`);
        writeStub(
          bin,
          "curl",
          `printf 'curl %s\\n' "$*" >> "$CALL_LOG"
case "$*" in
  *api.github.com/meta*) printf '{}\\n' ;;
  *https://github.com/*) [ "$(grep -c 'https://github.com/' "$CALL_LOG")" -gt ${failures} ] || exit 28 ;;
  *) exit ${leak ? 0 : 7} ;;
esac`,
        );
        const result = Bun.spawnSync({
          cmd: ["bash", script],
          env: { ...process.env, PATH: `${bin}:${gnuToolPath}`, CALL_LOG: join(dir, "calls") },
          stdout: "pipe",
          stderr: "pipe",
        });
        const calls = readFileSync(join(dir, "calls"), "utf8").split("\n");
        const github = calls.filter((line) => line.includes("https://github.com/"));
        const pauses = calls.filter((line) => line.startsWith("sleep "));
        expect(github).toHaveLength(attempts);
        // Never a pause after an answer, nor after the last attempt.
        expect(pauses).toHaveLength(attempts - 1);
        // A retry has longer to connect than the first attempt, and as long in all.
        expect(
          github.map((line) => /--connect-timeout \d+ --max-time \d+ /.exec(line)?.[0]),
        ).toEqual(
          [
            "--connect-timeout 5 --max-time 15 ",
            "--connect-timeout 8 --max-time 15 ",
            "--connect-timeout 8 --max-time 15 ",
          ].slice(0, attempts),
        );
        expect(calls.filter((line) => line.includes("https://example.com"))).toHaveLength(1);
        // The upper limit container-lifecycle.md states, in seconds.
        const limit =
          github.reduce((sum, line) => sum + Number(/--max-time (\d+)/.exec(line)?.[1]), 0) +
          pauses.reduce((sum, line) => sum + Number(line.slice("sleep ".length)), 0);
        expect(limit).toBeLessThanOrEqual(49);

        const lastLine = result.stdout.toString().trimEnd().split("\n").at(-1);
        expect(calls).toContain("iptables -P OUTPUT DROP");
        expect(calls).not.toContain("iptables -P OUTPUT ACCEPT");
        if (leak) {
          expect(result.exitCode).toBe(1);
          expect(lastLine).toBe(
            "ERROR: Firewall verification failed - was able to reach https://example.com",
          );
          expect(JSON.parse(readFileSync(statusFile(dir), "utf8")).state).toBe("failed");
        } else if (failures >= attempts) {
          expect(result.exitCode).toBe(1);
          expect(lastLine).toBe(
            "ERROR: Firewall verification failed - unable to reach https://github.com",
          );
          // Never reported applied; the entrypoint reports `failed`.
          expect(() => readFileSync(statusFile(dir), "utf8")).toThrow();
        } else {
          expect(result.exitCode).toBe(0);
          expect(JSON.parse(readFileSync(statusFile(dir), "utf8")).state).toBe("applied");
        }
      });
    },
  );

  test.skipIf(NO_GNU_DATE !== undefined)(
    titleWithSkip(
      "GitHub ranges come from a fresh backend seed, else live, else this container's cache",
      NO_GNU_DATE,
    ),
    () => {
      const dir = mkdtempSync(join(tmpdir(), "ork-firewall-gh-"));
      try {
        const script = fixtureScript(dir, "init-firewall.sh");
        const policy = join(dir, "policy");
        const bin = join(dir, "bin");
        mkdirSync(policy);
        mkdirSync(bin);
        mkdirSync(join(dir, "seed"));
        mkdirSync(join(dir, "var"));
        writeFileSync(join(policy, "network-mode"), "restricted\n");
        writeFileSync(join(policy, "allowed-domains"), "example.org\n");
        writeStub(bin, "iptables", 'printf "iptables %s\\n" "$*" >> "$CALL_LOG"');
        writeStub(bin, "ip6tables", "exit 0");
        writeStub(bin, "iptables-save", "exit 0");
        writeStub(bin, "ipset", 'printf "ipset %s\\n" "$*" >> "$CALL_LOG"; exit 0');
        writeStub(
          bin,
          "dig",
          "if [ \"$1\" = +short ]; then printf '192.0.2.10\\n'; exit; fi\nprintf 'example.org. 60 IN A 192.0.2.11\\n'",
        );
        writeStub(
          bin,
          "curl",
          `printf 'curl %s\\n' "$*" >> "$CALL_LOG"; case "$*" in *api.github.com/meta*) [ -n "$GITHUB_DOWN" ] && exit 22; printf '{}\\n' ;; *example.com*) exit 22 ;; *) exit 0 ;; esac`,
        );
        writeStub(
          bin,
          "jq",
          "cat >/dev/null; case \"$*\" in *'.web and'*) exit 0 ;; *) printf '198.51.100.0/24\\n' ;; esac",
        );
        writeStub(bin, "aggregate", "cat");
        writeStub(bin, "ip", "printf 'default via 172.20.0.1 dev eth0\\n'");
        writeStub(bin, "getent", "exit 2");
        const run = (env: Record<string, string> = {}) => {
          writeFileSync(join(dir, "calls"), "");
          const result = Bun.spawnSync({
            cmd: ["bash", script],
            env: {
              ...process.env,
              PATH: `${bin}:${gnuToolPath}`,
              CALL_LOG: join(dir, "calls"),
              ...env,
            },
            stdout: "pipe",
            stderr: "pipe",
          });
          return { result, calls: readFileSync(join(dir, "calls"), "utf8") };
        };
        const stamp = (ageSeconds: number) =>
          new Date(Date.now() - ageSeconds * 1000).toISOString().replace(/\.\d+Z$/, "Z");

        // A fresh seed: no call to GitHub at all.
        writeFileSync(
          join(dir, "seed", "github-ranges"),
          `# github-ranges ${stamp(60)}\n203.0.113.0/24\n`,
        );
        let run1 = run();
        expect(run1.result.exitCode).toBe(0);
        expect(run1.calls).not.toContain("api.github.com/meta");
        expect(run1.calls).toContain("ipset add -exist allowed-domains 203.0.113.0/24 timeout 0");
        // One `ipset restore` for the ranges and one for the domains, not a
        // process per entry (efficiency report D-6).
        expect(
          run1.calls.split("\n").filter((line) => line === "ipset -exist restore"),
        ).toHaveLength(2);
        expect(JSON.parse(readFileSync(statusFile(dir), "utf8")).githubRanges).toBe("seed");

        // A day-old seed: fetch live and cache it in the container.
        writeFileSync(
          join(dir, "seed", "github-ranges"),
          `# github-ranges ${stamp(2 * 86400)}\n203.0.113.0/24\n`,
        );
        run1 = run();
        expect(run1.result.exitCode).toBe(0);
        expect(run1.calls).toContain("api.github.com/meta");
        expect(readFileSync(join(dir, "var", "github-ranges"), "utf8")).toContain(
          "198.51.100.0/24",
        );

        // GitHub unreachable: the stale-but-usable seed still applies.
        run1 = run({ GITHUB_DOWN: "1" });
        expect(run1.result.exitCode).toBe(0);
        expect(JSON.parse(readFileSync(statusFile(dir), "utf8")).githubRanges).toBe("seed-stale");

        // Told that GitHub was asked just now: the same seed, without a call.
        const holdFile = join(dir, "seed", "github-ranges-hold");
        const holdFor = (seconds: number, cause = "hourly limit used up") =>
          writeFileSync(holdFile, `# github-ranges-hold ${stamp(-seconds)}\n${cause}\n`);
        holdFor(1_800);
        run1 = run();
        expect(run1.result.exitCode).toBe(0);
        expect(run1.calls).not.toContain("api.github.com/meta");
        expect(JSON.parse(readFileSync(statusFile(dir), "utf8")).githubRanges).toBe("seed-stale");
        // One that has passed, reaches too far or is damaged holds nothing.
        for (const damage of [
          () => holdFor(-60),
          () => holdFor(2 * 86400),
          () => holdFor(1_800, "$(id)"),
          () => writeFileSync(holdFile, ""),
        ]) {
          damage();
          run1 = run();
          expect(run1.result.exitCode).toBe(0);
          expect(run1.calls).toContain("api.github.com/meta");
        }
        rmSync(holdFile);

        // Nothing usable: fail closed.
        rmSync(join(dir, "seed", "github-ranges"));
        writeFileSync(
          join(dir, "var", "github-ranges"),
          `# github-ranges ${stamp(8 * 86400)}\n198.51.100.0/24\n`,
        );
        run1 = run({ GITHUB_DOWN: "1" });
        expect(run1.result.exitCode).not.toBe(0);
        expect(run1.calls).toContain("iptables -P OUTPUT DROP");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(NO_GNU_DATE !== undefined)(
    titleWithSkip(
      "a refused or damaged GitHub answer keeps the firewall closed and its log line gives the start error's reason",
      NO_GNU_DATE,
    ),
    () => {
      const reset = Math.floor(Date.now() / 1000) + 1_800;
      const resetIso = new Date(reset * 1000).toISOString().replace(".000Z", "Z");
      const limited = (extra: string) =>
        `HTTP/2 403\\r\\nX-RateLimit-Remaining: 0\\r\\n${extra}\\r\\n`;
      const cases: {
        headers: string;
        line: string;
        says: string;
        /** curl's exit code and output; 22 and nothing, as `-f` gives a refusal, unless set. */
        exit?: number;
        body?: string;
        /** The gateway's own resolver finds no address for api.github.com. */
        noLookup?: boolean;
      }[] = [
        {
          headers: limited(`x-ratelimit-reset: ${reset}\\r\\n`),
          line: `hourly limit used up, resets ${resetIso}`,
          says: "hourly limit for calls without a sign-in is used up",
        },
        {
          headers: limited(""),
          line: "hourly limit used up",
          says: "try again in an hour",
        },
        {
          // A reset that is no time in the next day is left out.
          headers: limited("x-ratelimit-reset: 99999999999\\r\\n"),
          line: "hourly limit used up",
          says: "try again in an hour",
        },
        {
          headers: "HTTP/2 403\\r\\nx-ratelimit-remaining: 12\\r\\n\\r\\n",
          line: "GitHub answered HTTP 403",
          says: "HTTP 403",
        },
        { headers: "", line: "GitHub did not answer", says: "internet connection" },
        {
          // The last call the allowance held, cut off: the limit is not why.
          headers: "HTTP/2 200\\r\\nx-ratelimit-remaining: 0\\r\\n\\r\\n",
          exit: 18,
          body: '{"web":[',
          line: "the answer was cut off",
          says: "not a usable list",
        },
        {
          headers: "HTTP/2 200\\r\\n\\r\\n",
          exit: 0,
          body: '{"web":[],"api":[]}',
          line: "the answer was not a list of address ranges",
          says: "not a usable list",
        },
        {
          headers: "HTTP/2 200\\r\\n\\r\\n",
          exit: 0,
          line: "the answer was not a list of address ranges",
          says: "not a usable list",
        },
        {
          headers: "",
          noLookup: true,
          line: "api.github.com did not resolve",
          says: "Check this machine's DNS",
        },
      ];
      const damagedSeeds = [
        "",
        `# github-ranges ${new Date(Date.now() - 8 * 86_400_000).toISOString()}\n203.0.113.0/24\n`,
        `# github-ranges ${new Date().toISOString()}\n<html>\n`,
      ];
      for (const [index, entry] of cases.entries()) {
        withDir((dir) => {
          const script = fixtureScript(dir, "init-firewall.sh");
          const bin = join(dir, "bin");
          for (const name of ["policy", "bin", "seed", "var"]) mkdirSync(join(dir, name));
          writeFileSync(join(dir, "policy", "network-mode"), "restricted\n");
          writeFileSync(join(dir, "policy", "allowed-domains"), "example.org\n");
          writeFileSync(
            join(dir, "seed", "github-ranges"),
            damagedSeeds[index % damagedSeeds.length]!,
          );
          for (const name of ["iptables", "ip6tables"]) {
            writeStub(bin, name, `printf '${name} %s\\n' "$*" >> "$CALL_LOG"`);
          }
          writeStub(bin, "iptables-save", "exit 0");
          writeStub(bin, "ipset", "exit 0");
          writeStub(bin, "dig", entry.noLookup ? "exit 9" : "printf '192.0.2.10\\n'");
          if (entry.noLookup) {
            const trusted = join(dir, "policy", "trusted-network");
            mkdirSync(trusted);
            writeFileSync(join(trusted, "resolv.conf"), "nameserver 203.0.113.53\n");
          }
          // Stands in for GitHub: writes the headers curl would, then its body and exit code.
          writeStub(
            bin,
            "curl",
            `while [ $# -gt 0 ]; do [ "$1" = -D ] && printf '${entry.headers}' > "$2"; shift; done; printf '%s' '${entry.body ?? ""}'; exit ${entry.exit ?? 22}`,
          );
          // Only an answer that lacks a field gets as far as jq.
          writeStub(bin, "jq", "cat >/dev/null; exit 1");
          const result = Bun.spawnSync({
            cmd: ["bash", script],
            env: {
              ...process.env,
              PATH: `${bin}:${gnuToolPath}`,
              CALL_LOG: join(dir, "calls"),
            },
            stdout: "pipe",
            stderr: "pipe",
          });
          const stdout = result.stdout.toString();
          expect(result.exitCode).toBe(1);
          expect(stdout.trimEnd().split("\n").at(-1)).toBe(
            `ERROR: Failed to fetch GitHub IP ranges: ${entry.line}`,
          );
          expect(firewallFailureReason(stdout, result.stderr.toString())).toContain(entry.says);
          // No earlier line or report may pass for the cause: the backend reads
          // the log as soon as the report says `failed`.
          expect(result.stderr.toString()).not.toContain("Firewall setup command failed");
          const calls = readFileSync(join(dir, "calls"), "utf8");
          expect(calls).toContain("iptables -P OUTPUT DROP");
          expect(calls).not.toContain("-P OUTPUT ACCEPT");
        });
      }
    },
  );

  test.skipIf(NO_GNU_DATE !== undefined)(
    titleWithSkip("one refusal by GitHub is the only call two test profiles make", NO_GNU_DATE),
    async () => {
      const root = mkdtempSync(join(tmpdir(), "ork-shared-refusal-"));
      try {
        for (const copyAgeHours of [undefined, 48]) {
          const base = join(root, `copy-${copyAgeHours}`);
          const shared = join(base, "shared");
          mkdirSync(shared, { recursive: true });
          if (copyAgeHours !== undefined) {
            writeFileSync(
              join(shared, "github-ranges"),
              formatGithubRangesSeed(["203.0.113.0/24"], Date.now() - copyAgeHours * 3_600_000),
            );
          }
          const reset = Math.floor(Date.now() / 1000) + 1_800;
          let backendCalls = 0;
          for (const profile of ["one", "two"]) {
            const dir = join(base, profile);
            for (const name of ["", "policy", "bin", "var"]) mkdirSync(join(dir, name));
            await githubRangesSeed(dir, {
              token: "",
              sharedDirectory: shared,
              fetcher: async () => {
                backendCalls += 1;
                return new Response("limit", {
                  status: 403,
                  headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
                });
              },
            });
            // The gateway sees the directory the backend wrote through its bind.
            symlinkSync(githubRangesSeedDirectory(dir), join(dir, "seed"));
            const script = fixtureScript(dir, "init-firewall.sh");
            const bin = join(dir, "bin");
            const calls = join(dir, "calls");
            writeFileSync(calls, "");
            writeFileSync(join(dir, "policy", "network-mode"), "restricted\n");
            writeFileSync(join(dir, "policy", "allowed-domains"), "none\n");
            for (const name of ["iptables", "ip6tables", "iptables-save", "ipset"]) {
              writeStub(bin, name, "exit 0");
            }
            writeStub(bin, "dig", "printf '192.0.2.10\\n'");
            writeStub(bin, "ip", "printf 'default via 172.20.0.1 dev eth0\\n'");
            writeStub(bin, "getent", "exit 2");
            writeStub(
              bin,
              "curl",
              `printf '%s\\n' "$*" >> "$CALL_LOG"; case "$*" in *https://github.com/*) exit 0 ;; *) exit 22 ;; esac`,
            );
            const result = Bun.spawnSync({
              cmd: ["bash", script],
              env: { ...process.env, PATH: `${bin}:${gnuToolPath}`, CALL_LOG: calls },
              stdout: "pipe",
              stderr: "pipe",
            });
            expect(readFileSync(calls, "utf8")).not.toContain("api.github.com");
            if (copyAgeHours === undefined) {
              expect(result.exitCode).toBe(1);
              const reason = firewallFailureReason(result.stdout.toString());
              expect(reason).toContain("hourly limit for calls without a sign-in is used up");
              expect(reason).toContain("when the limit resets");
            } else {
              expect(result.exitCode).toBe(0);
              expect(JSON.parse(readFileSync(statusFile(dir), "utf8")).githubRanges).toBe(
                "seed-stale",
              );
            }
          }
          expect(backendCalls).toBe(1);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("policy capture records policy 3 and refuses an unknown version", () => {
    const dir = mkdtempSync(join(tmpdir(), "ork-policy-version-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const script = join(dir, "network-policy-entrypoint.sh");
      writeFileSync(
        script,
        withCallerPath(read("docker/network-policy-entrypoint.sh"))
          .replaceAll(policyPath, join(dir, "policy"))
          .replaceAll("/run/orkestrator-network", join(dir, "run-network"))
          .replaceAll("/usr/local/bin/init-firewall.sh", join(dir, "init-firewall.sh"))
          .replaceAll("/usr/local/bin/entrypoint.sh", join(dir, "node-entrypoint.sh")),
      );
      writeStub(bin, "install", 'mkdir -p "${@: -1}"');
      writeStub(bin, "chown", "exit 0");
      writeStub(bin, "stat", "printf '0:644\\n'");
      writeStub(bin, "setpriv", 'shift 3; exec "$@"');
      writeFileSync(join(dir, "node-entrypoint.sh"), "#!/bin/bash\nexit 0\n");
      chmodSync(join(dir, "node-entrypoint.sh"), 0o755);
      const run = (version: string) =>
        Bun.spawnSync({
          cmd: ["bash", script],
          env: {
            ...process.env,
            PATH: `${bin}:${gnuToolPath}`,
            NETWORK_MODE: "restricted",
            ALLOWED_DOMAINS: "example.org:5432",
            ORKESTRATOR_NETWORK_POLICY: version,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
      expect(run("4").exitCode).toBe(1);
      expect(run("3").exitCode).toBe(0);
      expect(readFileSync(join(dir, "policy/network-policy"), "utf8")).toBe("3\n");
      expect(readFileSync(join(dir, "policy/allowed-domains"), "utf8")).toBe("example.org:5432\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The root entrypoint with stubbed tools: `timeout` stands in for the
  // probe's connect and prints what the kernel would report.
  function bootstrapFixture(dir: string, probe: { exit: number; output: string }) {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const script = join(dir, "network-policy-entrypoint.sh");
    writeFileSync(
      script,
      withCallerPath(read("docker/network-policy-entrypoint.sh"))
        .replaceAll(policyPath, join(dir, "policy"))
        .replaceAll("/run/orkestrator-network", join(dir, "run-network"))
        .replaceAll("/usr/local/bin/init-firewall.sh", join(dir, "init-firewall.sh"))
        .replaceAll("/usr/local/bin/entrypoint.sh", join(dir, "node-entrypoint.sh")),
    );
    writeStub(bin, "install", 'mkdir -p "${@: -1}"');
    writeStub(bin, "chown", "exit 0");
    writeStub(bin, "stat", "printf '0:644\\n'");
    writeStub(bin, "setpriv", 'shift 3; exec "$@"');
    writeStub(bin, "timeout", `printf '%s\\n' '${probe.output}' >&2; exit ${probe.exit}`);
    writeFileSync(
      join(dir, "init-firewall.sh"),
      `#!/bin/bash\nprintf 'ran\\n' >> "${join(dir, "init-calls")}"\nexit "\${INIT_EXIT:-0}"\n`,
    );
    chmodSync(join(dir, "init-firewall.sh"), 0o755);
    writeFileSync(join(dir, "node-entrypoint.sh"), "#!/bin/bash\nexit 0\n");
    chmodSync(join(dir, "node-entrypoint.sh"), 0o755);
    return (env: Record<string, string>) => {
      const result = Bun.spawnSync({
        cmd: ["bash", script],
        env: { ...process.env, PATH: `${bin}:${gnuToolPath}`, ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      let boot = "";
      let calls = "";
      try {
        boot = readFileSync(join(dir, "run-network", "firewall-boot"), "utf8").trim();
      } catch {}
      try {
        calls = readFileSync(join(dir, "init-calls"), "utf8");
      } catch {}
      return {
        exitCode: result.exitCode,
        boot,
        initRuns: calls.split("\n").filter(Boolean).length,
      };
    };
  }

  test.each([
    [
      "rejected by the gateway's policy",
      { exit: 1, output: "bash: connect: No route to host" },
      "gateway",
    ],
    [
      "the gateway has gone",
      { exit: 1, output: "bash: connect: Network is unreachable" },
      "gateway-unavailable",
    ],
    ["the attempt left the namespace", { exit: 124, output: "" }, "gateway-unverified"],
    ["the destination answered", { exit: 0, output: "" }, "gateway-unverified"],
  ])(
    "a gateway workload records its egress once and verifies enforcement without running the firewall: %s",
    (_name, probe, expected) => {
      const dir = mkdtempSync(join(tmpdir(), "ork-policy-egress-"));
      try {
        const run = bootstrapFixture(dir, probe);
        const env = {
          NETWORK_MODE: "restricted",
          ALLOWED_DOMAINS: "example.org",
          ORKESTRATOR_NETWORK_POLICY: "3",
          ORKESTRATOR_EGRESS: "gateway",
        };
        const first = run(env);
        expect(first.exitCode).toBe(0);
        expect(first.boot).toBe(expected);
        expect(first.initRuns).toBe(0);
        expect(readFileSync(join(dir, "policy/egress"), "utf8")).toBe("gateway\n");
        // A later caller cannot switch the recorded enforcement back.
        const second = run({ ...env, ORKESTRATOR_EGRESS: "container" });
        expect(second.boot).toBe(expected);
        expect(second.initRuns).toBe(0);
        expect(readFileSync(join(dir, "policy/egress"), "utf8")).toBe("gateway\n");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("the root entrypoint runs the firewall itself and records the outcome per mode", () => {
    for (const [mode, initExit, expected] of [
      ["restricted", "0", "applied"],
      ["restricted", "1", "failed"],
      ["full", "0", "full"],
      ["full", "1", "full-failed"],
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), "ork-policy-init-"));
      try {
        const run = bootstrapFixture(dir, { exit: 1, output: "" });
        const result = run({
          NETWORK_MODE: mode,
          ALLOWED_DOMAINS: "example.org",
          ORKESTRATOR_NETWORK_POLICY: "3",
          INIT_EXIT: initExit,
        });
        expect(result.exitCode).toBe(0);
        expect(result.boot).toBe(expected);
        expect(result.initRuns).toBe(1);
        // No egress record defaults to the in-container firewall.
        expect(readFileSync(join(dir, "policy/egress"), "utf8")).toBe("container\n");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("the root entrypoint refuses an unknown egress value and --record-only stops before the firewall", () => {
    const dir = mkdtempSync(join(tmpdir(), "ork-policy-record-"));
    try {
      const run = bootstrapFixture(dir, { exit: 1, output: "" });
      expect(run({ NETWORK_MODE: "restricted", ORKESTRATOR_EGRESS: "sidecar" }).exitCode).toBe(1);
      const script = join(dir, "network-policy-entrypoint.sh");
      const recorded = Bun.spawnSync({
        cmd: ["bash", script, "--record-only"],
        env: {
          ...process.env,
          PATH: `${join(dir, "bin")}:${gnuToolPath}`,
          NETWORK_MODE: "restricted",
          ORKESTRATOR_NETWORK_POLICY: "3",
        },
      });
      expect(recorded.exitCode).toBe(0);
      expect(readFileSync(join(dir, "policy/network-mode"), "utf8")).toBe("restricted\n");
      expect(() => readFileSync(join(dir, "init-calls"), "utf8")).toThrow();
      expect(() => readFileSync(join(dir, "run-network", "firewall-boot"), "utf8")).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the root entrypoint opens this boot's record before the firewall step and hands over its id", () => {
    const dir = mkdtempSync(join(tmpdir(), "ork-policy-bootrecord-"));
    try {
      const run = bootstrapFixture(dir, { exit: 1, output: "" });
      const script = join(dir, "network-policy-entrypoint.sh");
      mkdirSync(join(dir, "boot"));
      writeFileSync(
        script,
        readFileSync(script, "utf8")
          .replace("BOOT_STATUS_DIR=/run/orkestrator\n", `BOOT_STATUS_DIR=${join(dir, "boot")}\n`)
          .replace(
            "cat /proc/sys/kernel/random/uuid",
            "printf 01234567-89ab-cdef-0123-456789abcdef",
          )
          .replace("/proc/1/stat", join(dir, "stat")),
      );
      // PID 1's start time is field 22.
      writeFileSync(
        join(dir, "stat"),
        `${Array.from({ length: 21 }, () => "0").join(" ")} 4242 0\n`,
      );
      // The firewall stub records the boot record it sees while it runs.
      writeFileSync(
        join(dir, "init-firewall.sh"),
        `#!/bin/bash\ncat "${join(dir, "boot", "boot-status.json")}" > "${join(dir, "seen")}"\n`,
      );
      writeFileSync(
        join(dir, "node-entrypoint.sh"),
        `#!/bin/bash\nprintf '%s' "$ORKESTRATOR_BOOT_ID" > "${join(dir, "handed")}"\n`,
      );
      expect(run({ NETWORK_MODE: "restricted", ORKESTRATOR_NETWORK_POLICY: "3" }).exitCode).toBe(0);
      const seen = JSON.parse(readFileSync(join(dir, "seen"), "utf8")) as Record<string, unknown>;
      expect(seen.phase).toBe("initializing");
      expect(seen.version).toBe(1);
      expect(seen.pid1Start).toBe("4242");
      expect(readFileSync(join(dir, "handed"), "utf8")).toBe(String(seen.bootId));
      expect(String(seen.bootId)).toMatch(/^[0-9a-f-]{36}$/);
      // The node entrypoint keeps a handed-over id and drops it from its environment.
      const entrypoint = read("docker/entrypoint.sh");
      expect(entrypoint).toContain('BOOT_ID="$ORKESTRATOR_BOOT_ID"');
      expect(entrypoint).toContain("unset ORKESTRATOR_BOOT_ID");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the node entrypoint fails a restricted boot unless the firewall applied or a gateway enforces it", () => {
    const entrypoint = read("docker/entrypoint.sh");
    const block = entrypoint.slice(
      entrypoint.indexOf('case "$firewall_boot" in'),
      entrypoint.indexOf("write_boot_status network-ready"),
    );
    for (const [result, code] of [
      ["gateway-unverified", "egress-unverified"],
      ["gateway-unavailable", "egress-gateway-unavailable"],
      ["missing", "firewall-missing"],
    ]) {
      const arm = block.slice(block.indexOf(`    ${result})`));
      expect(arm.slice(0, arm.indexOf(";;"))).toContain(`BOOT_FAILURE_CODE=${code}`);
      expect(arm.slice(0, arm.indexOf(";;"))).toContain("exit 1");
    }
    // Anything else (failed, or no record at all) fails unless the mode is full.
    const fallback = block.slice(block.indexOf("    *)"));
    expect(fallback).toContain('if [ "${network_mode:-}" != "full" ]; then');
    expect(fallback).toContain("BOOT_FAILURE_CODE=firewall-failed");
  });

  test("the egress gateway records the policy, applies the unchanged firewall and idles", () => {
    const dir = mkdtempSync(join(tmpdir(), "ork-egress-gateway-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const script = join(dir, "gateway.sh");
      mkdirSync(join(dir, "policy"));
      writeFileSync(
        script,
        withCallerPath(read("docker/orkestrator-egress-gateway.sh"))
          .replaceAll("/etc/orkestrator", join(dir, "policy"))
          .replaceAll("/usr/local/bin/network-policy-entrypoint.sh", join(dir, "record.sh"))
          .replaceAll("/usr/local/bin/init-firewall.sh", join(dir, "init-firewall.sh"))
          .replaceAll("/run/orkestrator-firewall", join(dir, "run-firewall")),
      );
      writeFileSync(
        join(dir, "record.sh"),
        `#!/bin/bash\nprintf 'record %s\\n' "$*" >> "${join(dir, "calls")}"\n`,
      );
      writeFileSync(
        join(dir, "init-firewall.sh"),
        `#!/bin/bash\nprintf 'init\\n' >> "${join(dir, "calls")}"\nexit "\${INIT_EXIT:-0}"\n`,
      );
      chmodSync(join(dir, "record.sh"), 0o755);
      chmodSync(join(dir, "init-firewall.sh"), 0o755);
      writeStub(bin, "sleep", "exit 0");
      writeStub(bin, "iptables", `printf 'iptables %s\\n' "$*" >> "${join(dir, "calls")}"`);
      writeStub(bin, "install", 'mkdir -p "${@: -1}"');
      for (const initExit of ["0", "1"]) {
        rmSync(join(dir, "calls"), { force: true });
        rmSync(join(dir, "run-firewall"), { recursive: true, force: true });
        const result = Bun.spawnSync({
          cmd: ["bash", script],
          env: { ...process.env, PATH: `${bin}:${gnuToolPath}`, INIT_EXIT: initExit },
          stdout: "pipe",
          stderr: "pipe",
        });
        // A failed firewall keeps the gateway, closed, with a failed report
        // even when the script never wrote one, so the start gate refuses.
        expect(result.exitCode).toBe(0);
        const calls = readFileSync(join(dir, "calls"), "utf8");
        expect(calls.startsWith("record --record-only\ninit\n")).toBe(true);
        if (initExit === "0") {
          expect(calls).not.toContain("iptables");
        } else {
          expect(calls).toContain("iptables -P OUTPUT DROP");
          expect(
            JSON.parse(readFileSync(join(dir, "run-firewall", "firewall.json"), "utf8")).state,
          ).toBe("failed");
        }
      }
      expect(read("docker/orkestrator-egress-gateway.sh")).toContain(
        "ORKESTRATOR_CAPABILITY egress-gateway=1",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("policy capture validates port lists and keeps the legacy two-file policy readable", () => {
    const bootstrap = read("docker/network-policy-entrypoint.sh");
    expect(bootstrap).toContain("ORKESTRATOR_NETWORK_POLICY");
    expect(bootstrap).toContain('*[!0-9,]*) echo "Invalid network policy port list"');
    expect(bootstrap).toContain("if [ ! -e /etc/orkestrator/network-policy ]; then");
    const dockerfile = read("docker/Dockerfile");
    expect(dockerfile).toContain(
      'env_keep += "NETWORK_MODE ALLOWED_DOMAINS ORKESTRATOR_NETWORK_POLICY ORKESTRATOR_HOST_SERVICE_PORTS ORKESTRATOR_INGRESS_PORTS ORKESTRATOR_EGRESS"',
    );
    const update = read("docker/update-firewall.sh");
    // The replacement chain is attached before the old one is removed.
    expect(update.indexOf("iptables -I OUTPUT 1 -j ORK_HOST_SERVICES_NEXT")).toBeLessThan(
      update.indexOf("iptables -D OUTPUT -j ORK_HOST_SERVICES"),
    );
  });

  test("workspace setup treats a failed root step as fatal", () => {
    const setup = read("docker/workspace-setup.sh");
    expect(setup).toContain("Root setup failed with code");
    // Executed end to end in workspace-setup-root-steps.test.ts.
    expect(setup).toContain('return "$root_exit"');
    expect(setup).toContain("run_project_root_setup /workspace/orkestrator-ai.json");
    expect(setup).not.toContain("Root setup exited with code");
  });

  test("uses committed host keys instead of build-time trust on first use", () => {
    const dockerfile = read("docker/Dockerfile");
    const knownHosts = read("docker/known_hosts");

    expect(dockerfile).not.toContain("ssh-keyscan");
    expect(dockerfile).toContain(
      "COPY docker/known_hosts /usr/local/share/orkestrator-known-hosts",
    );
    for (const host of ["github.com", "gitlab.com", "bitbucket.org"]) {
      expect(knownHosts).toContain(host);
    }
  });
});
