import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The worker's image test may skip its command sandbox check only where the host
// refuses a worker. This runs that one function of smoke.sh against a made-up
// Docker, which runs the container's script on made-up worker programs.
const smoke = readFileSync(path.resolve(import.meta.dir, "../../docker/portable/smoke.sh"), "utf8");
const sandboxChecks = /^sandbox_checks\(\) \{\n[\s\S]*?^\}$/m.exec(smoke)?.[0] ?? "";

const preflight = "Portable worker preflight: ";
const refused = {
  namespaces: `${preflight}Rootless namespaces. Namespace creation denied. Check the outer seccomp profile and user namespace policy.`,
  operation: `${preflight}Rootless namespaces. Operation denied. Check the runtime policy for rootless nesting.`,
  proc: `${preflight}Child container. Nested /proc mount failed. Ask the operator to check system path restrictions.`,
};

const programs = {
  docker: `#!/usr/bin/env bash
case "$*" in
  *' cat /usr/local/share/worker-seccomp.json') echo '{}'; exit 0 ;;
esac
export MODE=STANDARD
case "$*" in *seccomp=*) MODE=RELAXED ;; esac
echo "ran $MODE" >&2
status="DOCKER_$MODE"
if [[ -n \${!status:-} ]]; then exit "\${!status}"; fi
exec bash -seu
`,
  start: `#!/usr/bin/env bash
message="START_$MODE"
if [[ -z \${!message:-} ]]; then exit 0; fi
echo "\${!message}" >&2
exit 125
`,
  unshare: `#!/usr/bin/env bash
nesting="NESTING_$MODE"
[[ \${!nesting:-} == allowed ]]
`,
  bwrap: "#!/usr/bin/env bash\nexit 1\n",
};

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "worker-smoke-sandbox-"));
  mkdirSync(path.join(dir, "bin"));
  for (const [name, text] of Object.entries(programs))
    writeFileSync(path.join(dir, "bin", name), text, { mode: 0o755 });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function check(env: Record<string, string>) {
  const script = `set -euo pipefail
image=worker:test session_id=test
${sandboxChecks}
sandbox_checks "$PWD/seccomp.json"`;
  const result = Bun.spawnSync(["bash", "-c", script], {
    cwd: dir,
    env: { PATH: `${dir}/bin:${process.env.PATH ?? ""}`, HOME: dir, TMPDIR: dir, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
}

/** What the publish workflow sets. */
const publishing = { ACCEPT_RELAXED: "1", SANDBOX_OPTIONAL: "1" };
const standardRefused = { ...publishing, START_STANDARD: refused.namespaces };

describe("the worker image's command sandbox check", () => {
  test("is found in smoke.sh", () => {
    expect(sandboxChecks).toContain("start --check");
  });

  test.each(Object.entries(refused))(
    "a host that refuses a worker may be skipped: %s",
    (_name, message) => {
      const env = { ...standardRefused, START_RELAXED: message };
      const skipped = check(env);
      expect(skipped.out).toContain("ran RELAXED");
      expect(skipped.out).toContain("NOT CHECKED");
      expect(skipped.out).not.toContain("::warning");
      expect(skipped.code).toBe(0);
      expect(check({ ...env, SANDBOX_OPTIONAL: "" }).code).toBe(1);
    },
  );

  test("a skipped check gives a warning on GitHub", () => {
    const { code, out } = check({
      ...standardRefused,
      START_RELAXED: refused.operation,
      GITHUB_ACTIONS: "true",
    });
    expect(out).toMatch(/^::warning title=.+::.+worker:test/m);
    expect(code).toBe(0);
  });

  test("relaxed mode is not tried without consent", () => {
    const { code, out } = check({ ...standardRefused, ACCEPT_RELAXED: "" });
    expect(out).not.toContain("ran RELAXED");
    expect(code).toBe(0);
  });

  test.each([
    `${preflight}Rootless namespaces. Probe timed out.`,
    `${preflight}Rootless namespaces. UID/GID mapping failed. Check subordinate IDs and helper file capabilities.`,
    `${preflight}Private Docker engine exited during startup.`,
    `${preflight}Image import. Probe failed with exit status 2.`,
    `${preflight}Child container. Operation denied. Check the runtime policy for rootless nesting.`,
    `${preflight}Probe cleanup. Probe timed out.`,
  ])("another failure of the worker fails the test: %s", (message) => {
    for (const env of [
      { ...publishing, START_STANDARD: message },
      { ...standardRefused, START_RELAXED: message },
    ]) {
      const { code, out } = check(env);
      expect(out).toContain(message);
      expect(out).toContain("not because this host refuses it");
      expect(out).not.toContain("NOT CHECKED");
      expect(code).toBe(1);
    }
  });

  test("a refusal that the kernel does not confirm fails the test", () => {
    const { code, out } = check({
      ...standardRefused,
      START_RELAXED: refused.operation,
      NESTING_RELAXED: "allowed",
    });
    expect(out).toContain("not because this host refuses it");
    expect(code).toBe(1);
  });

  test("a container that Docker cannot start fails the test", () => {
    const { code, out } = check({ ...standardRefused, DOCKER_RELAXED: "125" });
    expect(out).toContain("Docker could not start the container for the relaxed mode");
    expect(code).toBe(1);
  });

  test("a sandbox that does not start where a worker runs fails the test", () => {
    const { code, out } = check({ ...standardRefused, NESTING_RELAXED: "allowed" });
    expect(out).toContain("A worker can run here in relaxed mode, but a command sandbox cannot");
    expect(code).toBe(1);
  });
});
