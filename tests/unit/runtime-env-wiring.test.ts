import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  nonRotatingOAuthProviders,
  refreshOnlyOAuthFields,
} from "@orkestrator/protocol/login-snapshots";
import { titleWithSkip } from "./gnu-shell-tools";

const repoRoot = join(import.meta.dir, "..", "..");

// copy_agent_directory walks with GNU find's -printf and falls back to a
// portable walk where find lacks it (BSD find on macOS). Process counts are
// pinned only for the GNU walk.
const NO_FIND_PRINTF =
  Bun.spawnSync({ cmd: ["find", "/", "-prune", "-printf", ""], stderr: "pipe" }).exitCode === 0
    ? undefined
    : "needs GNU find -printf (macOS: brew install findutils)";

/** A find that refuses GNU's -printf and -fprintf as BSD find does, otherwise the real one. */
function bsdLikeFind(fakeBin: string): void {
  const real = Bun.which("find");
  if (!real) throw new Error("find is not installed");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(
    join(fakeBin, "find"),
    `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    -printf|-fprintf) echo "find: $arg: unknown primary or operator" >&2; exit 1 ;;
  esac
done
exec ${shellQuote(real)} "$@"
`,
  );
  chmodSync(join(fakeBin, "find"), 0o755);
}

function read(rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "orkestrator-runtime-env-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runShell(
  script: string,
  env: Record<string, string>,
): { stdout: string; stderr: string; exitCode: number | null } {
  // entrypoint.sh is `#!/bin/bash` and its helpers use bash-only expansions.
  // Running these under `sh` passed on macOS (where /bin/sh is bash) but was a
  // hard `Bad substitution` under dash, so the guards below silently tested
  // nothing on Linux CI. Match the shell the scripts actually run under.
  const result = Bun.spawnSync({
    cmd: ["bash", "-c", script],
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  return {
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
  };
}

const AGENT_HELPER_SED =
  "/^staged_input_path() {/,/^}$/p; " +
  "/^log_progress() {/,/^}$/p; " +
  "/^agent_copy_warn() {/,/^}$/p; " +
  "/^report_agent_copy_skips() {/,/^}$/p; " +
  "/^agent_source_path_has_symlink() {/,/^}$/p; " +
  "/^agent_destination_path_has_symlink() {/,/^}$/p; " +
  "/^copy_agent_file() {/,/^}$/p; " +
  "/^copy_agent_directory() {/,/^}$/p; " +
  "/^copy_agent_directory_entries() {/,/^}$/p; " +
  "/^agent_input_[a-z_]*() {/,/^}$/p; " +
  "/^import_agent_input() {/,/^}$/p; " +
  "/^forget_unchanged_agent_login() {/,/^}$/p; " +
  "/^remember_agent_login() {/,/^}$/p; " +
  "/^restrict_imported_login() {/,/^}$/p; " +
  "/^publish_claude_credentials() {/,/^}$/p";

function agentCopyHelperHarness(body: string): string {
  const entrypoint = join(repoRoot, "docker", "entrypoint.sh");
  // The copy helpers warn through log_progress, so the harness needs the real
  // helper plus a PROGRESS_FILE. Tests that care about the progress file pass
  // their own; the rest discard that half of the output.
  return `
set -e
eval "$(sed -n '${AGENT_HELPER_SED}' ${shellQuote(entrypoint)})"
PROGRESS_FILE="\${PROGRESS_FILE:-/dev/null}"
${body}
`;
}

describe("container runtime environment wiring", () => {
  test("Docker image installs and activates a pinned mise release", () => {
    const dockerfile = read("docker/Dockerfile");

    expect(dockerfile).toMatch(/^ARG MISE_VERSION=\d{4}\.\d+\.\d+$/m);
    expect(dockerfile).toContain(
      "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/${MISE_TARBALL}",
    );
    expect(dockerfile).toMatch(/amd64\) MISE_ARCH=x64; MISE_SHA=[a-f0-9]{64} ;;/);
    expect(dockerfile).toMatch(/arm64\) MISE_ARCH=arm64; MISE_SHA=[a-f0-9]{64} ;;/);
    expect(dockerfile).toContain("sha256sum -c -");
    expect(dockerfile).toContain("ln -s /opt/mise/bin/mise /usr/local/bin/mise");
    expect(dockerfile).toContain(`'eval "$(/usr/local/bin/mise activate zsh)"'`);
    expect(dockerfile).toContain("ENV MISE_TRUSTED_CONFIG_PATHS=/workspace");
    expect(dockerfile).toContain("typeset -f _mise_hook >/dev/null");
    // Above the bridges, which change nearly every release, and below the
    // agent CLIs and the browser, which a mise bump must not invalidate.
    const mise = dockerfile.indexOf("ARG MISE_VERSION=");
    expect(mise).toBeGreaterThan(dockerfile.indexOf("RUN playwright install --with-deps chromium"));
    expect(mise).toBeLessThan(dockerfile.indexOf("COPY --from=bridge-build"));
  });

  test("Docker image uses a pinned two-line Starship prompt for Zsh terminals", () => {
    const dockerfile = read("docker/Dockerfile");
    const zshrc = read("docker/container-zshrc.zsh");
    const config = read("docker/starship.toml");
    const gitAliases = read("docker/container-git-aliases.zsh");
    const shellVerifier = read("docker/verify-container-shell.sh");

    expect(dockerfile).toContain("ARG STARSHIP_VERSION=1.27.0");
    expect(dockerfile).toContain(
      "https://github.com/starship/starship/releases/download/v${STARSHIP_VERSION}/${STARSHIP_TARBALL}",
    );
    expect(dockerfile).toContain(
      "amd64) STARSHIP_TARGET=x86_64-unknown-linux-musl; STARSHIP_SHA=10c8eb4cb3b761d9bf59ea828444c2dab36c900b7d69a69e08814b286969df89 ;;",
    );
    expect(dockerfile).toContain(
      "arm64) STARSHIP_TARGET=aarch64-unknown-linux-musl; STARSHIP_SHA=341f5cbf24699fa0b27ec88965ad25f862ea09e15d35a543fd6ffdff1d2aa00d ;;",
    );
    expect(dockerfile).toContain("sha256sum -c -");
    expect(dockerfile).toContain("COPY docker/starship.toml /etc/starship.toml");
    expect(dockerfile).toContain(
      "COPY docker/container-git-aliases.zsh /etc/orkestrator/git-aliases.zsh",
    );
    expect(dockerfile).toContain("COPY docker/container-zshrc.zsh /etc/orkestrator/zshrc");
    expect(dockerfile).toContain("'source /etc/orkestrator/zshrc' >> /etc/zsh/zshrc");
    expect(dockerfile).toContain("ENV STARSHIP_CONFIG=/etc/starship.toml");
    expect(dockerfile).toContain("STARSHIP_CONFIG=/etc/starship.toml starship prompt >/dev/null");
    expect(dockerfile).toContain("ENV SHELL=/bin/zsh");
    expect(dockerfile).toContain("ENV LANG=en_US.UTF-8");
    expect(dockerfile).toContain("ENV LANGUAGE=en_US:en");
    expect(dockerfile).toContain("ENV LC_ALL=en_US.UTF-8");
    expect(dockerfile).toContain('CMD ["/bin/zsh"]');
    expect(zshrc).toContain("if command -v starship >/dev/null 2>&1; then");
    expect(zshrc).toContain('eval "$(starship init zsh)"');
    expect(zshrc).toContain("autoload -Uz compinit");
    expect(zshrc).toContain("compinit -u");
    expect(zshrc).toContain("compinit -i");
    expect(zshrc).toContain("source /etc/orkestrator/git-aliases.zsh");
    expect(zshrc).toContain("setopt APPEND_HISTORY SHARE_HISTORY");
    expect(zshrc).toContain("(( EUID == 0 ))");
    expect(zshrc).toContain("export HISTFILE=/root/.zsh_history");
    expect(zshrc).toContain("export HISTFILE=/commandhistory/.bash_history");
    expect(dockerfile).toContain("install -o root -g root -m 0600 /dev/null /root/.zsh_history");
    expect(gitAliases).toContain("alias gst='git status'");
    expect(gitAliases).toContain("alias gco='git checkout'");
    expect(dockerfile).not.toMatch(/zsh-in-docker|powerlevel10k/i);
    expect(zshrc).not.toMatch(/zsh-in-docker|powerlevel10k/i);
    const parsedConfig = Bun.TOML.parse(config);
    expect(Object.keys(parsedConfig)).toEqual([
      "$schema",
      "add_newline",
      "format",
      "container",
      "username",
      "directory",
      "git_branch",
      "git_status",
      "cmd_duration",
      "character",
    ]);
    expect(parsedConfig).toMatchObject({
      add_newline: false,
      container: { symbol: "⬢" },
      username: { show_always: true },
    });
    expect(config).toContain("add_newline = false");
    expect(config.indexOf("$line_break")).toBeLessThan(config.indexOf("$character"));
    expect(dockerfile).toContain(
      "COPY docker/verify-container-shell.sh /usr/local/share/verify-container-shell.sh",
    );
    expect(dockerfile).toContain("/usr/local/share/verify-container-shell.sh");
    expect(shellVerifier).toContain("assert_shell_contract node");
    expect(shellVerifier).toContain("assert_shell_contract orkroot");
    expect(shellVerifier).toContain("assert_history_round_trip node");
    expect(shellVerifier).toContain("assert_history_round_trip orkroot");
    expect(shellVerifier).toContain('sudo -H -u node test ! -r "$root_history"');
    expect(shellVerifier).toContain('[[ "$(locale charmap)" == UTF-8 ]]');
    expect(shellVerifier).toContain("(( ${+functions[compdef]} == 1 ))");
  });

  test("Docker image includes the shared runtime environment helper", () => {
    const dockerfile = read("docker/Dockerfile");

    expect(dockerfile).toContain(
      "COPY docker/runtime-env.sh /usr/local/bin/orkestrator-runtime-env.sh",
    );
    expect(dockerfile).toContain("/usr/local/bin/orkestrator-runtime-env.sh");
  });

  test("workspace setup captures a whitelisted runtime environment snapshot", () => {
    const setup = read("docker/workspace-setup.sh");
    const helper = read("docker/runtime-env.sh");

    expect(setup).toContain("capture_runtime_env_snapshot");
    expect(setup).toContain("orkestrator_capture_runtime_env");
    expect(helper).toContain("for name in PATH BUN_INSTALL CARGO_HOME GOPATH PNPM_HOME");
    expect(helper).toContain("MISE_DATA_DIR MISE_SHIMS_DIR");
    expect(helper).not.toContain("env >");
    expect(helper).not.toContain("printenv");
  });

  test("container setup disables host credential helpers and interactive git prompts", () => {
    const setup = read("docker/workspace-setup.sh");
    const entrypoint = read("docker/entrypoint.sh");

    expect(entrypoint).toContain('git config --global --replace-all credential.helper ""');
    expect(setup).toContain('git config --global --replace-all credential.helper ""');
    expect(setup).toContain("export GIT_TERMINAL_PROMPT=0");
  });

  test("container activity hooks write the terminal state file only outside the native bridge", () => {
    const entrypoint = read("docker/entrypoint.sh");
    const settingsBody = entrypoint.match(
      /cat > "\$HOME\/\.claude\/settings\.json" << 'EOF'\n([\s\S]*?)\nEOF\n/,
    )?.[1];
    expect(settingsBody).toBeDefined();
    const hooks = (
      JSON.parse(settingsBody!) as {
        hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
      }
    ).hooks;

    // StopFailure (an API error) writes `failed`. Only the snapshot is
    // written; the plain state file is no longer kept (#2319).
    for (const [event, expected] of [
      ["UserPromptSubmit", "working"],
      ["Stop", "waiting"],
      ["StopFailure", "failed"],
    ] as const) {
      const command = hooks[event]?.[0]?.hooks[0]?.command;
      expect(command).toContain(`/usr/local/bin/orkestrator-state-signal ${expected}`);
      withTempDir((dir) => {
        const stateFile = join(dir, "state");
        const script = command!.replaceAll(
          "/usr/local/bin/orkestrator-state-signal",
          `ORKESTRATOR_STATE_FILE=${shellQuote(stateFile)} sh ${shellQuote(join(repoRoot, "docker/orkestrator-state-signal.sh"))}`,
        );
        const path = process.env.PATH ?? "/usr/bin:/bin";

        expect(
          runShell(script, { PATH: path, ORKESTRATOR_NATIVE_AGENT_BRIDGE: "claude" }).exitCode,
        ).toBe(0);
        expect(() => statSync(`${stateFile}-snapshot`)).toThrow();

        expect(runShell(script, { PATH: path }).exitCode).toBe(0);
        expect(readFileSync(`${stateFile}-snapshot`, "utf8").trim()).toBe(`${expected} 1 0`);
        expect(() => statSync(stateFile)).toThrow();
      });
    }
  });

  test("container startup copies only bounded Codex configuration state", () => {
    const entrypoint = read("docker/entrypoint.sh");

    expect(entrypoint).toContain("copy_agent_file /codex-home");
    expect(entrypoint).toContain("copy_agent_directory /codex-home");
    // The login is imported on its own, on every start.
    expect(entrypoint).toContain('copy_agent_file /codex-home "$HOME/.codex" auth.json Codex');
    for (const allowlistedFile of [
      "config.toml",
      "AGENTS.md",
      "hooks.json",
      "models_cache.json",
      ".codex-global-state.json",
      "cloud-config-bundle-cache.json",
      "cloud-requirements-cache.json",
    ]) {
      expect(entrypoint).toMatch(
        new RegExp(
          `^[ \\t]*${allowlistedFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\\\?$`,
          "m",
        ),
      );
    }
    for (const allowlistedDirectory of [
      "rules",
      "skills",
      "prompts",
      "vendor_imports",
      "plugins/cache",
    ]) {
      expect(entrypoint).toMatch(
        new RegExp(
          `^[ \\t]*${allowlistedDirectory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\\\?$`,
          "m",
        ),
      );
    }
    expect(entrypoint).toContain("AGENT_COPY_MAX_FILE_BYTES");
    expect(entrypoint).toContain("AGENT_COPY_MAX_DIRECTORY_ENTRIES");
    expect(entrypoint).toContain("AGENT_COPY_MAX_DIRECTORY_KIB");
    expect(entrypoint).not.toContain("cp -r /codex-home/.");
    expect(entrypoint).not.toContain("cp -R /codex-home/.");

    for (const runtimeDirectory of [
      "sessions",
      "archived_sessions",
      "logs",
      "worktrees",
      "shell_snapshots",
      "generated_images",
      "computer-use",
      ".tmp",
      "plugins/.plugin-appserver",
    ]) {
      expect(entrypoint).not.toMatch(
        new RegExp(
          `^[ \\t]*${runtimeDirectory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\\\?$`,
          "m",
        ),
      );
    }
  });

  test("every agent copies host state through the shared bounded helpers", () => {
    const entrypoint = read("docker/entrypoint.sh");

    // One mechanism for every agent. An unguarded `find -maxdepth 1 -type f`
    // or a bare recursive `cp` of a mounted home is what these helpers replaced;
    // none of them should reappear for any agent.
    for (const mount of [
      "/claude-config",
      "/codex-home",
      "/opencode-data",
      "/grok-home",
      "/cursor-config",
    ]) {
      expect(entrypoint).toContain(`copy_agent_file ${mount}`);
      expect(entrypoint).not.toContain(`find ${mount} -maxdepth 1 -type f`);
      expect(entrypoint).not.toContain(`cp -r ${mount}/.`);
      expect(entrypoint).not.toContain(`cp -R ${mount}/.`);
    }
    // Codex keeps the strict whole-directory copy for its platform-binary-heavy
    // dirs; Claude and OpenCode user-authored directories copy per-entry so a
    // single symlinked or oversized entry cannot drop the whole directory.
    expect(entrypoint).toContain("copy_agent_directory /codex-home");
    expect(entrypoint).toContain("copy_agent_directory_entries /claude-config");
    expect(entrypoint).toContain("copy_agent_directory_entries /grok-home");
    expect(entrypoint).toContain("copy_agent_directory /grok-config");
    // Each call site names its agent so a skipped file is attributable.
    for (const label of ["Claude", "Codex", "OpenCode", "Grok", "Cursor"]) {
      expect(entrypoint).toMatch(
        new RegExp(`copy_agent_(file|directory) [^\\n]*\\s${label}$`, "m"),
      );
    }
  });

  test("Grok host state mounts do not replace its writable container home", () => {
    const backend = read("apps/backend/src/core/commands/containers.ts");

    expect(backend).not.toContain("/grok-home");
    expect(backend).not.toContain("/grok-config");
    expect(backend).not.toContain('path.join(home, ".cursor"), "/home/node/.cursor"');
    expect(backend).not.toContain('"/cursor-config"');
    expect(backend).not.toContain('path.join(home, ".grok"), "/home/node/.grok"');
  });

  /**
   * The slice of a script between two markers.
   *
   * Allowlist assertions are per-agent, and the agents' allowlists overlap. A
   * whole-file regex would let one agent's entry satisfy — or violate —
   * another's rule.
   */
  function section(source: string, start: string, end: string): string {
    const from = source.indexOf(start);
    expect(from).toBeGreaterThanOrEqual(0);
    const to = source.indexOf(end, from);
    expect(to).toBeGreaterThan(from);
    return source.slice(from, to);
  }

  test("container startup copies only bounded Claude configuration state", () => {
    // Scoped to the Claude block rather than the whole file. Every agent has its
    // own allowlist and they legitimately overlap — Pi copies a `settings.json`
    // that nothing later overwrites — so a whole-file assertion would read one
    // agent's allowlist as another's.
    const entrypoint = section(
      read("docker/entrypoint.sh"),
      "if [ -d /claude-config ]; then",
      "# Create credentials.json from the host's Claude Code credential.",
    );

    for (const allowlisted of [
      "CLAUDE.md",
      "settings.local.json",
      "commands",
      "agents",
      "ide",
      "plugins",
    ]) {
      expect(entrypoint).toMatch(
        new RegExp(
          `^[ \\t]*${allowlisted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\\\?$`,
          "m",
        ),
      );
    }
    // history.jsonl is the host's rolling prompt history, including pasted
    // content, across every project. The old unbounded top-level file copy swept
    // it into every container; it must never be allowlisted back in.
    for (const excluded of [
      "history.jsonl",
      "daemon.log",
      "stats-cache.json",
      "projects",
      "jobs",
      "file-history",
    ]) {
      expect(entrypoint).not.toMatch(
        new RegExp(`^[ \\t]*${excluded.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\\\?$`, "m"),
      );
    }
    // settings.json is rewritten below with the container's bypass-permissions
    // settings, so copying the host copy first was immediately discarded.
    expect(read("docker/entrypoint.sh")).toContain('cat > "$HOME/.claude/settings.json"');
    expect(entrypoint).not.toMatch(/^[ \t]*settings\.json[ \t]*\\?$/m);
  });

  test("every agent home the image pre-creates is owned by the node user", () => {
    // `mkdir -p` in this layer runs as root, so a directory left out of the
    // adjacent `chown` is root-owned at runtime — and the entrypoint, the
    // bridges and the agents all run as `node`. For Pi that meant credentials
    // that could not be copied in and a session directory the bridge could not
    // create, which surfaces as a working image and a broken platform.
    const dockerfile = read("docker/Dockerfile");
    const layer = dockerfile.split("\n").find((line) => line.includes("mkdir -p /workspace"));
    expect(layer).toBeDefined();
    const chown = dockerfile
      .split("\n")
      .find((line) => line.includes("chown -R node:node /workspace"));
    expect(chown).toBeDefined();

    for (const home of [".claude", ".codex", ".cursor", ".grok", ".pi"]) {
      expect(layer).toContain(`/home/node/${home}`);
      expect(chown).toContain(`/home/node/${home}`);
    }
  });

  test("container startup copies only bounded Pi configuration state", () => {
    const entrypoint = section(
      read("docker/entrypoint.sh"),
      'if [ -d /pi-config ] || [ -d "${STAGED_INPUT_RELAY_DIR:-/run/orkestrator-inputs}/pi-config" ]; then',
      "report_agent_copy_skips Pi",
    );

    // The login is imported on its own, on every start.
    expect(entrypoint).toContain('copy_agent_file /pi-config/agent "$HOME/.pi/agent" auth.json Pi');
    for (const allowlisted of [
      "models.json",
      "settings.json",
      // The bridge's MCP client reads user servers from here (mcp-management plan, step 13).
      "mcp.json",
      "skills",
      "prompts",
      "extensions",
      "themes",
    ]) {
      expect(entrypoint).toMatch(
        new RegExp(
          `^[ \\t]*${allowlisted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\\\?$`,
          "m",
        ),
      );
    }
    // Pi's session transcripts are the host's own conversation history. A
    // container that adopted them would offer to resume work that never
    // happened in this workspace.
    for (const excluded of ["sessions", "logs"]) {
      expect(entrypoint).not.toMatch(
        new RegExp(`^[ \\t]*${excluded.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\\\?$`, "m"),
      );
    }
    expect(entrypoint).toContain('chmod 600 "$HOME/.pi/agent/auth.json"');
    expect(entrypoint).toContain('chmod 600 "$HOME/.pi/agent/mcp.json"');
    expect(entrypoint).toContain('[ ! -L "$HOME/.pi/agent/mcp.json" ]');
  });

  test("Pi setup leaves a symlink target's mode unchanged", () => {
    withTempDir((dir) => {
      const agent = join(dir, ".pi", "agent");
      mkdirSync(agent, { recursive: true });
      const target = join(dir, "outside.json");
      writeFileSync(target, "{}\n");
      chmodSync(target, 0o644);
      symlinkSync(target, join(agent, "mcp.json"));
      const source = join(dir, "source");
      mkdirSync(source);
      writeFileSync(join(source, "mcp.json"), "{}\n");
      const entrypoint = read("docker/entrypoint.sh");
      const piSection = section(
        entrypoint,
        'if [ -d /pi-config ] || [ -d "${STAGED_INPUT_RELAY_DIR:-/run/orkestrator-inputs}/pi-config" ]; then',
        "report_agent_copy_skips Pi",
      );
      const guard = piSection.match(
        /if \[ -f "\$HOME\/\.pi\/agent\/mcp\.json" \].*?\n    fi/s,
      )?.[0];
      expect(guard).toBeDefined();
      const script = agentCopyHelperHarness(
        `copy_agent_file ${shellQuote(source)} ${shellQuote(agent)} mcp.json Pi\n${guard}`,
      );
      const result = runShell(script, { ...process.env, HOME: dir } as Record<string, string>);
      expect(result.exitCode).toBe(0);
      expect(statSync(target).mode & 0o777).toBe(0o644);
    });
  });

  test("Pi setup leaves a copied mcp.json owner-only", () => {
    withTempDir((dir) => {
      const agent = join(dir, ".pi", "agent");
      mkdirSync(agent, { recursive: true });
      const source = join(dir, "source");
      mkdirSync(source);
      // Server definitions may carry literal header or environment secrets.
      writeFileSync(join(source, "mcp.json"), '{"mcpServers":{}}\n');
      chmodSync(join(source, "mcp.json"), 0o644);
      const piSection = section(
        read("docker/entrypoint.sh"),
        'if [ -d /pi-config ] || [ -d "${STAGED_INPUT_RELAY_DIR:-/run/orkestrator-inputs}/pi-config" ]; then',
        "report_agent_copy_skips Pi",
      );
      const guard = piSection.match(
        /if \[ -f "\$HOME\/\.pi\/agent\/mcp\.json" \].*?\n    fi/s,
      )?.[0];
      expect(guard).toBeDefined();
      const script = agentCopyHelperHarness(
        `copy_agent_file ${shellQuote(source)} ${shellQuote(agent)} mcp.json Pi\n${guard}`,
      );
      const result = runShell(script, { ...process.env, HOME: dir } as Record<string, string>);
      expect(result.exitCode).toBe(0);
      const copied = join(agent, "mcp.json");
      expect(readFileSync(copied, "utf8")).toBe('{"mcpServers":{}}\n');
      expect(statSync(copied).mode & 0o777).toBe(0o600);

      // The copy lands owner-only through its temporary file; the guard is
      // what tightens a regular file already in place from an earlier start.
      chmodSync(copied, 0o644);
      const rerun = runShell(agentCopyHelperHarness(guard!), {
        ...process.env,
        HOME: dir,
      } as Record<string, string>);
      expect(rerun.exitCode).toBe(0);
      expect(statSync(copied).mode & 0o777).toBe(0o600);
    });
  });

  test("container startup copies only Cursor's mcp.json", () => {
    const cursorSection = section(
      read("docker/entrypoint.sh"),
      "# Set up Cursor configuration.",
      'log_progress "Cursor configuration ready"',
    );
    // User MCP servers only: account state, IDE state, hooks, plugins and the
    // SDK's own state stay on the host.
    const copies = [
      ...cursorSection.matchAll(/^\s*(?:import_agent_input )?copy_agent_[a-z_]+ .*$/gm),
    ].map((match) => match[0].trim());
    expect(copies).toEqual([
      'import_agent_input copy_agent_file /cursor-config "$HOME/.cursor" mcp.json Cursor',
    ]);
    expect(cursorSection).toContain('mkdir -p "$HOME/.cursor"');
    expect(cursorSection).toContain('chmod 600 "$HOME/.cursor/mcp.json"');
    expect(cursorSection).toContain('[ ! -L "$HOME/.cursor/mcp.json" ]');
    expect(cursorSection).toContain("report_agent_copy_skips Cursor");
  });

  test("Cursor setup leaves a copied mcp.json owner-only and a symlink target untouched", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      mkdirSync(source);
      writeFileSync(join(source, "mcp.json"), '{"mcpServers":{}}\n');
      chmodSync(join(source, "mcp.json"), 0o644);
      const cursorSection = section(
        read("docker/entrypoint.sh"),
        "# Set up Cursor configuration.",
        'log_progress "Cursor configuration ready"',
      ).replaceAll("/cursor-config", shellQuote(source));
      const home = join(dir, "home");
      const result = runShell(agentCopyHelperHarness(cursorSection), {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
      });
      expect(result.exitCode).toBe(0);
      const copied = join(home, ".cursor", "mcp.json");
      expect(readFileSync(copied, "utf8")).toBe('{"mcpServers":{}}\n');
      expect(statSync(copied).mode & 0o777).toBe(0o600);

      // A destination a previous workload replaced with a link is refused,
      // and the link's target keeps its mode.
      const linkedHome = join(dir, "linked-home");
      mkdirSync(join(linkedHome, ".cursor"), { recursive: true });
      const target = join(dir, "outside.json");
      writeFileSync(target, "{}\n");
      chmodSync(target, 0o644);
      symlinkSync(target, join(linkedHome, ".cursor", "mcp.json"));
      const linked = runShell(agentCopyHelperHarness(cursorSection), {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: linkedHome,
      });
      expect(linked.exitCode).toBe(0);
      expect(readFileSync(target, "utf8")).toBe("{}\n");
      expect(statSync(target).mode & 0o777).toBe(0o644);
    });
  });

  test("Claude data copy takes config and skips host history", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      mkdirSync(join(source, "commands"), { recursive: true });
      mkdirSync(join(source, "projects"), { recursive: true });
      writeFileSync(join(source, "CLAUDE.md"), "global instructions\n");
      writeFileSync(join(source, "settings.local.json"), '{"local":true}\n');
      writeFileSync(join(source, "history.jsonl"), '{"display":"secret prompt"}\n');
      writeFileSync(join(source, "daemon.log"), "log\n");
      writeFileSync(join(source, "stats-cache.json"), "{}\n");
      writeFileSync(join(source, "commands", "kept.md"), "kept\n");
      writeFileSync(join(source, "projects", "host.jsonl"), "host state\n");

      const result = runShell(
        agentCopyHelperHarness(`
for file in CLAUDE.md settings.local.json; do
  copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" "$file" Claude
done
for dir in commands agents ide plugins; do
  copy_agent_directory_entries "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" "$dir" Claude
done
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(readFileSync(join(destination, "CLAUDE.md"), "utf8")).toBe("global instructions\n");
      expect(readFileSync(join(destination, "settings.local.json"), "utf8")).toBe(
        '{"local":true}\n',
      );
      expect(readFileSync(join(destination, "commands", "kept.md"), "utf8")).toBe("kept\n");

      for (const excluded of ["history.jsonl", "daemon.log", "stats-cache.json", "projects"]) {
        expect(() => statSync(join(destination, excluded))).toThrow();
      }
    });
  });

  test("Claude copy refuses a symlinked host directory and a planted destination link", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      const outside = join(dir, "outside");
      mkdirSync(outside, { recursive: true });
      mkdirSync(destination, { recursive: true });
      mkdirSync(source, { recursive: true });
      writeFileSync(join(outside, "leaked.txt"), "host data outside the tree\n");
      // A dotfile manager symlinking ~/.claude/commands into a dotfiles repo is
      // ordinary; a plain `cp -r` followed it straight out of the mounted tree.
      symlinkSync(outside, join(source, "commands"));
      writeFileSync(join(source, "CLAUDE.md"), "real\n");
      // A previous workload in a reused container can plant this; plain `cp`
      // wrote through it.
      const plantedTarget = join(dir, "planted-target");
      writeFileSync(plantedTarget, "original\n");
      symlinkSync(plantedTarget, join(destination, "CLAUDE.md"));

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" commands Claude
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" CLAUDE.md Claude
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Warning: Skipping symlinked Claude directory: commands");
      expect(result.stdout).toContain(
        "Warning: Skipping Claude file with symlinked destination: CLAUDE.md",
      );
      expect(() => statSync(join(destination, "commands", "leaked.txt"))).toThrow();
      expect(readFileSync(plantedTarget, "utf8")).toBe("original\n");
    });
  });

  test("one symlinked command no longer drops the whole commands directory", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      const outside = join(dir, "outside");
      mkdirSync(join(source, "commands"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "secret.md"), "host content outside the tree\n");
      writeFileSync(join(source, "commands", "kept.md"), "kept\n");
      writeFileSync(join(source, "commands", "second.md"), "second\n");
      // A dotfile manager symlinking one command into the repo is ordinary. The
      // whole-directory helper used to reject the entire `commands` dir over
      // this single link; the per-entry walker must skip just the link.
      symlinkSync(join(outside, "secret.md"), join(source, "commands", "linked.md"));

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_directory_entries "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" commands Claude
report_agent_copy_skips Claude
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Skipping symlinked Claude entry: commands/linked.md");
      // The real commands survive.
      expect(readFileSync(join(destination, "commands", "kept.md"), "utf8")).toBe("kept\n");
      expect(readFileSync(join(destination, "commands", "second.md"), "utf8")).toBe("second\n");
      // The link is skipped, not followed, so no host content escapes the mount.
      expect(() => statSync(join(destination, "commands", "linked.md"))).toThrow();
      expect(() => statSync(join(destination, "commands", "secret.md"))).toThrow();
      // The consolidated summary names the skipped entry so it is not silent.
      expect(result.stdout).toContain("commands/linked.md");
    });
  });

  test("an oversized or symlinked subdirectory is skipped on its own, not the whole tree", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      const outside = join(dir, "outside");
      mkdirSync(join(source, "storage", "kept"), { recursive: true });
      mkdirSync(join(source, "storage", "huge"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(source, "storage", "kept", "a.json"), "kept\n");
      writeFileSync(join(outside, "b.json"), "outside\n");
      // A symlinked plugin record inside the storage tree.
      symlinkSync(outside, join(source, "storage", "linked"));
      // A subdirectory that exceeds the per-directory entry cap.
      for (let index = 0; index < 6; index += 1) {
        writeFileSync(join(source, "storage", "huge", `entry-${index}`), "x\n");
      }

      const result = runShell(
        agentCopyHelperHarness(`
AGENT_COPY_MAX_DIRECTORY_ENTRIES=3
copy_agent_directory_entries "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" storage OpenCode
report_agent_copy_skips OpenCode
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      // The sibling that is portable still lands.
      expect(readFileSync(join(destination, "storage", "kept", "a.json"), "utf8")).toBe("kept\n");
      // The symlinked subdirectory is skipped as an entry, never followed.
      expect(result.stdout).toContain("Skipping symlinked OpenCode entry: storage/linked");
      expect(() => statSync(join(destination, "storage", "linked", "b.json"))).toThrow();
      // The oversized subdirectory is skipped on its own.
      expect(result.stdout).toContain("Skipping oversized OpenCode directory: storage/huge");
      expect(() => statSync(join(destination, "storage", "huge"))).toThrow();
      // Both are named in the consolidated summary.
      expect(result.stdout).toContain("storage/linked");
      expect(result.stdout).toContain("storage/huge");
    });
  });

  describe("Claude credential resolution inside the container", () => {
    // Nothing orders the entrypoint against the backend's `docker exec` sync;
    // they run concurrently. Extract the real block and drive each ordering.
    function runCredentialBlock(
      dir: string,
      options: { mount?: string; existing?: string; envValue?: string; interleave?: boolean },
    ): { stdout: string; exitCode: number | null; credential: string | null } {
      const home = join(dir, "home");
      const mount = join(dir, "claude-config");
      mkdirSync(join(home, ".claude"), { recursive: true });
      mkdirSync(mount, { recursive: true });
      if (options.mount !== undefined) {
        writeFileSync(join(mount, ".credentials.json"), options.mount);
      }
      if (options.existing !== undefined) {
        writeFileSync(join(home, ".claude", ".credentials.json"), options.existing);
      }

      // The image restricts a copied login with node; a host without node uses Bun.
      const bin = join(dir, "bin");
      mkdirSync(bin, { recursive: true });
      if (!Bun.which("node")) {
        writeFileSync(join(bin, "node"), `#!/bin/sh\nexec ${shellQuote(process.execPath)} "$@"\n`);
        chmodSync(join(bin, "node"), 0o755);
      }
      const entrypointPath = join(repoRoot, "docker", "entrypoint.sh");
      const result = runShell(
        `
set -e
eval "$(sed -n '${AGENT_HELPER_SED}' ${shellQuote(entrypointPath)})"
block="$(sed -n '/^if \\[ -n "\\$CLAUDE_OAUTH_CREDENTIALS" \\]/,/^fi$/p' ${shellQuote(entrypointPath)} | sed "s#/claude-config#\\$AGENT_TEST_MOUNT#g")"
[ -n "$block" ] || { echo "harness failed to extract the credential block"; exit 9; }
log_progress() { echo "$1"; }
${
  options.interleave
    ? `eval ${shellQuote(
        read("docker/entrypoint.sh")
          .match(/^restrict_imported_login\(\) \{[\s\S]*?^}/m)![0]
          .replace(
            "        if (!login",
            '        const target = process.env.HOME + "/.claude/.credentials.json"; fs.writeFileSync(target + ".backend", JSON.stringify({claudeAiOauth:{accessToken:"fresh-backend"}})); fs.renameSync(target + ".backend", target);\n        if (!login',
          ),
      )}`
    : ""
}
eval "$block"
`,
        {
          HOME: home,
          PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          AGENT_TEST_MOUNT: mount,
          ...(options.envValue === undefined ? {} : { CLAUDE_OAUTH_CREDENTIALS: options.envValue }),
        },
      );

      let credential: string | null = null;
      try {
        credential = readFileSync(join(home, ".claude", ".credentials.json"), "utf8");
      } catch {
        credential = null;
      }
      return { stdout: result.stdout, exitCode: result.exitCode, credential };
    }

    test("leaves a credential the backend already synced in place", () => {
      withTempDir((dir) => {
        // On macOS the backend prefers the Keychain, so the mounted copy is the
        // weaker source. Letting it win reproduces the "Not logged in" symptom
        // this whole path exists to fix.
        const result = runCredentialBlock(dir, {
          existing: '{"claudeAiOauth":{"accessToken":"fresh-from-keychain"}}',
          mount: '{"claudeAiOauth":{"accessToken":"stale-on-disk"}}',
        });

        expect(result.exitCode).toBe(0);
        expect(result.credential).toContain("fresh-from-keychain");
        expect(result.credential).not.toContain("stale-on-disk");
        expect(result.stdout).toContain("Credential already present");
      });
    });

    test("copies the mounted credential when the sync has not landed yet", () => {
      withTempDir((dir) => {
        // Linux hosts keep the credential on disk, so the mount is the only
        // source; the entrypoint must still work when it wins the race.
        const result = runCredentialBlock(dir, {
          mount: '{"claudeAiOauth":{"accessToken":"from-mount"}}',
        });

        expect(result.exitCode).toBe(0);
        expect(result.credential).toContain("from-mount");
        expect(result.stdout).toContain("Copied credentials from host");
      });
    });

    test("a backend push during imported-login restriction cannot be overwritten", () => {
      withTempDir((dir) => {
        const result = runCredentialBlock(dir, {
          mount: JSON.stringify({
            claudeAiOauth: { accessToken: "stale-mounted", refreshToken: "SENTINEL" },
          }),
          interleave: true,
        });
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.credential!).claudeAiOauth.accessToken).toBe("fresh-backend");
        expect(result.credential).not.toContain("SENTINEL");
      });
    });

    test("a credential copied from the mount loses its refresh tokens", () => {
      withTempDir((dir) => {
        // A host-mounted ~/.claude, or a revision staged before logins were
        // access-only, still carries the host's single-use refresh token.
        const result = runCredentialBlock(dir, {
          mount: JSON.stringify({
            claudeAiOauth: {
              accessToken: "from-mount",
              refreshToken: "SENTINEL-CLAUDE",
              expiresAt: 1,
            },
            mcpOAuth: { server: { accessToken: "mcp", refreshToken: "SENTINEL-MCP" } },
          }),
        });

        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.credential ?? "{}")).toEqual({
          claudeAiOauth: { accessToken: "from-mount", expiresAt: 1 },
          mcpOAuth: { server: { accessToken: "mcp" } },
        });
        expect(result.stdout).not.toContain("SENTINEL");
      });
    });

    test("leaves an empty pre-existing file for the backend to replace atomically", () => {
      withTempDir((dir) => {
        // A zero-byte file is a failed write, not a login. `-s` is what makes
        // this differ from `-f`, which would strand the container logged out.
        const result = runCredentialBlock(dir, {
          existing: "",
          mount: '{"claudeAiOauth":{"accessToken":"from-mount"}}',
        });

        expect(result.exitCode).toBe(0);
        expect(result.credential).toBe("");
      });
    });

    test("reports when neither the mount nor the sync has provided anything", () => {
      withTempDir((dir) => {
        const result = runCredentialBlock(dir, {});

        expect(result.exitCode).toBe(0);
        expect(result.credential).toBeNull();
        expect(result.stdout).toContain("awaiting the backend credential sync");
      });
    });

    test("backend credentials win over a concurrently imported environment payload", () => {
      withTempDir((dir) => {
        const result = runCredentialBlock(dir, {
          envValue: '{"claudeAiOauth":{"accessToken":"from-env"}}',
          existing: '{"claudeAiOauth":{"accessToken":"already-synced"}}',
          mount: '{"claudeAiOauth":{"accessToken":"from-mount"}}',
        });

        expect(result.exitCode).toBe(0);
        expect(result.credential).toContain("already-synced");
      });
    });

    test("does not follow a destination credential symlink when injecting OAuth", () => {
      withTempDir((dir) => {
        const home = join(dir, "home");
        const leaked = join(dir, "workspace", "leaked.json");
        mkdirSync(join(home, ".claude"), { recursive: true });
        mkdirSync(join(dir, "workspace"), { recursive: true });
        writeFileSync(leaked, "");
        symlinkSync(leaked, join(home, ".claude", ".credentials.json"));

        const result = runCredentialBlock(dir, {
          envValue: '{"claudeAiOauth":{"accessToken":"from-env"}}',
        });

        expect(result.exitCode).toBe(0);
        expect(readFileSync(leaked, "utf8")).toBe("");
        expect(result.credential).toContain("from-env");
        expect(statSync(join(home, ".claude", ".credentials.json")).isSymbolicLink()).toBe(false);
        expect(statSync(join(home, ".claude", ".credentials.json")).mode & 0o777).toBe(0o600);
      });
    });

    test("does not follow a mounted credential symlink", () => {
      withTempDir((dir) => {
        const mount = join(dir, "claude-config");
        const leaked = join(dir, "workspace", "leaked.json");
        mkdirSync(mount, { recursive: true });
        mkdirSync(join(dir, "workspace"), { recursive: true });
        writeFileSync(leaked, '{"claudeAiOauth":{"accessToken":"via-symlink"}}');
        symlinkSync(leaked, join(mount, ".credentials.json"));

        const result = runCredentialBlock(dir, {});

        expect(result.exitCode).toBe(0);
        expect(result.credential).toBeNull();
        expect(readFileSync(leaked, "utf8")).toContain("via-symlink");
        expect(result.stdout).toContain("awaiting the backend credential sync");
      });
    });
  });

  test("container startup copies only bounded OpenCode state", () => {
    const entrypoint = read("docker/entrypoint.sh");

    // `find /opencode-data -maxdepth 1 -type f` copied every top-level file,
    // which meant the host's multi-GB opencode.db session database (plus its
    // -wal/-shm siblings) was copied into every container on every start.
    expect(entrypoint).not.toContain("find /opencode-data -maxdepth 1 -type f");
    // The login is the only portable OpenCode data. A live run of 1.19.4
    // (`git show 5f4e27b1c:scripts/qualify-opencode-seeded-data.sh`, retired
    // with OpenCode 1.x) never opened a host-seeded
    // snapshot/ directory or account.json, and read only storage/'s
    // legacy-migration index, which an empty storage/ recreates.
    const copies = entrypoint
      .split("\n")
      .filter((line) => /^\s*copy_agent_/.test(line) && line.includes(" /opencode-data "));
    expect(copies.map((line) => line.trim())).toEqual([
      'copy_agent_file /opencode-data "$HOME/.local/share/opencode" auth.json OpenCode',
    ]);
    for (const excluded of ["opencode.db", "account.json", "storage", "snapshot"]) {
      expect(entrypoint).not.toMatch(
        new RegExp(`^[ \\t]*${excluded.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\\\?$`, "m"),
      );
    }

    // node_modules under the config directory holds bun-installed plugin
    // dependencies built for the host platform; Mach-O binaries from a macOS
    // host cannot run in the Linux container.
    expect(entrypoint).not.toContain("cp -r /opencode-config/.");
    expect(entrypoint).toContain("OpenCode node_modules");
    expect(entrypoint).toContain('local excluded_entry="${5:-}"');
  });

  test("OpenCode config copy merges user-authored entries and drops node_modules", () => {
    withTempDir((dir) => {
      const source = join(dir, "opencode-config");
      const destination = join(dir, "destination");
      mkdirSync(join(source, "plugin"), { recursive: true });
      mkdirSync(join(source, "node_modules", "some-dep"), { recursive: true });
      mkdirSync(destination, { recursive: true });
      writeFileSync(join(source, "opencode.json"), '{"config":true}\n');
      writeFileSync(join(source, ".hidden"), "dotfiles are user-authored too\n");
      writeFileSync(join(source, "plugin", "custom.ts"), "export default {}\n");
      writeFileSync(join(source, "node_modules", "some-dep", "binary.node"), "mach-o\n");

      const harness = agentCopyHelperHarness(`
copy_agent_directory_entries \
    "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" "." OpenCode node_modules
# Re-running is the container-restart path: the entrypoint runs on every start.
copy_agent_directory_entries \
    "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" "." OpenCode node_modules
printf 'continued'
`);

      const result = runShell(harness, {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        AGENT_TEST_SOURCE: source,
        AGENT_TEST_DESTINATION: destination,
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("continued");
      expect(readFileSync(join(destination, "opencode.json"), "utf8")).toBe('{"config":true}\n');
      // `-mindepth 1` without `-name '.*'` handling would silently drop dotfiles.
      expect(readFileSync(join(destination, ".hidden"), "utf8")).toBe(
        "dotfiles are user-authored too\n",
      );
      // A second start must merge into the existing directory, not nest a copy
      // inside it or fail outright.
      expect(readFileSync(join(destination, "plugin", "custom.ts"), "utf8")).toBe(
        "export default {}\n",
      );
      expect(() => statSync(join(destination, "plugin", "plugin"))).toThrow();
      // Mach-O dependencies from a macOS host cannot run in the Linux container.
      expect(() => statSync(join(destination, "node_modules"))).toThrow();
    });
  });

  test("OpenCode data copy takes only the credential", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      mkdirSync(join(source, "storage"), { recursive: true });
      mkdirSync(join(source, "snapshot"), { recursive: true });
      mkdirSync(join(source, "log"), { recursive: true });
      writeFileSync(join(source, "auth.json"), '{"token":"opencode"}\n', { mode: 0o600 });
      writeFileSync(join(source, "account.json"), '{"account":"test"}\n');
      writeFileSync(join(source, "opencode.db"), "x".repeat(1024 * 1024));
      writeFileSync(join(source, "opencode.db-wal"), "wal");
      writeFileSync(join(source, "opencode.db-shm"), "shm");
      writeFileSync(join(source, "storage", "kept.json"), "kept\n");
      writeFileSync(join(source, "snapshot", "kept.json"), "kept\n");
      writeFileSync(join(source, "log", "huge.log"), "runtime log\n");

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" auth.json OpenCode
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      // OpenCode's credential is a plain file, so unlike Claude it rides the
      // existing mount — this is what keeps container OpenCode logged in.
      expect(readFileSync(join(destination, "auth.json"), "utf8")).toBe('{"token":"opencode"}\n');

      for (const excluded of [
        "opencode.db",
        "opencode.db-wal",
        "opencode.db-shm",
        "log",
        "account.json",
        "storage",
        "snapshot",
      ]) {
        expect(() => statSync(join(destination, excluded))).toThrow();
      }
    });
  });

  test("OpenCode copy warnings name OpenCode rather than Codex", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, "real.json"), "{}\n");
      symlinkSync(join(source, "real.json"), join(source, "auth.json"));

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" auth.json OpenCode
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Warning: Skipping symlinked OpenCode file: auth.json");
      expect(result.stdout).not.toContain("Codex");
    });
  });

  test("each agent block ends with a consolidated list of what it did not copy", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      const outside = join(dir, "outside");
      mkdirSync(join(outside, "real"), { recursive: true });
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, "CLAUDE.md"), "kept\n");
      symlinkSync(outside, join(source, "commands"));
      symlinkSync(join(outside, "real"), join(source, "agents"));

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" CLAUDE.md Claude
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" commands Claude
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" agents Claude
report_agent_copy_skips Claude
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      // An individual warning scrolls past in a wall of setup output; losing
      // your custom commands is not something to discover three prompts later.
      expect(result.stdout).toContain(
        "Claude host config NOT copied into this container: commands, agents",
      );
      // What did copy is not named in the summary.
      expect(result.stdout).not.toContain("CLAUDE.md, ");
      expect(readFileSync(join(destination, "CLAUDE.md"), "utf8")).toBe("kept\n");
    });
  });

  test("the skip summary stays silent when everything copied, and does not leak between agents", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      const outside = join(dir, "outside");
      mkdirSync(outside, { recursive: true });
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, "CLAUDE.md"), "kept\n");
      symlinkSync(outside, join(source, "commands"));

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" commands Claude
report_agent_copy_skips Claude
printf -- '--- next agent ---\\n'
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" CLAUDE.md Codex
report_agent_copy_skips Codex
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      const [claudePhase, codexPhase] = result.stdout.split("--- next agent ---");
      expect(claudePhase).toContain("Claude host config NOT copied");
      // Reporting Claude's skip again under Codex's name would be worse than
      // saying nothing: it accuses the wrong agent of losing state.
      expect(codexPhase).not.toContain("NOT copied");
    });
  });

  test("Codex configuration copy helpers overwrite changed inputs and merge repeatably", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      mkdirSync(join(source, "skills", "review"), { recursive: true });
      mkdirSync(join(source, "sessions"), { recursive: true });
      writeFileSync(join(source, "auth.json"), '{"token":"test"}\n');
      writeFileSync(join(source, "skills", "review", "SKILL.md"), "first\n");
      writeFileSync(join(source, "sessions", "rollout.jsonl"), "large runtime state\n");

      let result = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" auth.json Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(readFileSync(join(destination, "auth.json"), "utf8")).toBe('{"token":"test"}\n');
      expect(readFileSync(join(destination, "skills", "review", "SKILL.md"), "utf8")).toBe(
        "first\n",
      );
      expect(() => statSync(join(destination, "skills", "skills"))).toThrow();
      expect(() => statSync(join(destination, "sessions"))).toThrow();

      writeFileSync(join(source, "auth.json"), '{"token":"changed"}\n');
      writeFileSync(join(source, "skills", "review", "SKILL.md"), "changed\n");
      result = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" auth.json Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(readFileSync(join(destination, "auth.json"), "utf8")).toBe('{"token":"changed"}\n');
      expect(readFileSync(join(destination, "skills", "review", "SKILL.md"), "utf8")).toBe(
        "changed\n",
      );
    });
  });

  test("imported OpenCode and Pi OAuth logins lose rotating refresh tokens and DPoP keys, keeping keys", () => {
    const entrypoint = read("docker/entrypoint.sh");
    expect(entrypoint).toMatch(
      /chmod 600 "\$HOME\/\.local\/share\/opencode\/auth\.json"[^\n]*\n\s*restrict_imported_login "\$HOME\/\.local\/share\/opencode\/auth\.json" opencode OpenCode \/opencode-data auth\.json\n/,
    );
    expect(entrypoint).toMatch(
      /chmod 600 "\$HOME\/\.pi\/agent\/auth\.json"[^\n]*\n\s*restrict_imported_login "\$HOME\/\.pi\/agent\/auth\.json" pi Pi \/pi-config\/agent auth\.json\n/,
    );
    // The entrypoint keeps the same non-rotating providers as the backend.
    expect(entrypoint).toContain(
      `{ opencode: ${JSON.stringify(nonRotatingOAuthProviders("opencode")).replaceAll(",", ", ")}, pi: ${JSON.stringify(nonRotatingOAuthProviders("pi")).replaceAll(",", ", ")} }[kind]`,
    );
    // ...and drops the same refresh-only fields (Google AI Ultra's DPoP key).
    expect(entrypoint).toContain(
      `const refreshOnly = ${JSON.stringify(refreshOnlyOAuthFields()).replaceAll(",", ", ")};`,
    );
    withTempDir((dir) => {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      if (!Bun.which("node")) {
        writeFileSync(join(bin, "node"), `#!/bin/sh\nexec ${shellQuote(process.execPath)} "$@"\n`);
        chmodSync(join(bin, "node"), 0o755);
      }
      const opencode = join(dir, "opencode.json");
      const pi = join(dir, "pi.json");
      const dpopKey = { kty: "EC", crv: "P-256", x: "x", y: "y", d: "SENTINEL-PRIVATE" };
      const opencodeLogins = {
        "opencode-go": { type: "api", key: "go" },
        openai: { type: "oauth", access: "a", refresh: "SENTINEL-OC", expires: 1 },
        "github-copilot": { type: "oauth", access: "gho", refresh: "gho", expires: 0 },
        "google-ai-plan": {
          type: "oauth",
          access: "g",
          refresh: "SENTINEL-GOOGLE",
          expires: 3,
          metadata: { sub: "1", dpopKey, dpopNonce: "SENTINEL-NONCE" },
        },
      };
      const piLogins = {
        anthropic: { type: "oauth", access: "a", refresh: "SENTINEL-PI", expires: 1 },
        meta: { type: "oauth", access: "key", refresh: "identity", expires: 2 },
        openrouter: { type: "api_key", key: "or" },
        "google-ai-ultra": {
          type: "oauth",
          access: "g",
          refresh: "SENTINEL-GOOGLE",
          expires: 3,
          dpopKey,
          dpopNonce: "SENTINEL-NONCE",
        },
      };
      // A host home mounted directly: the source and the copy are the same file.
      mkdirSync(join(dir, "opencode-data"));
      mkdirSync(join(dir, "pi-config", "agent"), { recursive: true });
      writeFileSync(join(dir, "opencode-data", "auth.json"), JSON.stringify(opencodeLogins));
      writeFileSync(join(dir, "pi-config", "agent", "auth.json"), JSON.stringify(piLogins));
      writeFileSync(opencode, JSON.stringify(opencodeLogins));
      writeFileSync(pi, JSON.stringify(piLogins));
      const result = runShell(
        agentCopyHelperHarness(`
restrict_imported_login ${shellQuote(opencode)} opencode OpenCode ${shellQuote(join(dir, "opencode-data"))} auth.json
restrict_imported_login ${shellQuote(pi)} pi Pi ${shellQuote(join(dir, "pi-config", "agent"))} auth.json
`),
        { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(opencode, "utf8"))).toEqual({
        "opencode-go": { type: "api", key: "go" },
        openai: { type: "oauth", access: "a", refresh: "", expires: 1 },
        "github-copilot": { type: "oauth", access: "gho", refresh: "gho", expires: 0 },
        "google-ai-plan": {
          type: "oauth",
          access: "g",
          refresh: "",
          expires: 3,
          metadata: { sub: "1" },
        },
      });
      expect(JSON.parse(readFileSync(pi, "utf8"))).toEqual({
        anthropic: { type: "oauth", access: "a", refresh: "", expires: 1 },
        meta: { type: "oauth", access: "key", refresh: "identity", expires: 2 },
        openrouter: { type: "api_key", key: "or" },
        "google-ai-ultra": { type: "oauth", access: "g", refresh: "", expires: 3 },
      });
      expect(readFileSync(opencode, "utf8") + readFileSync(pi, "utf8")).not.toContain("SENTINEL");
      expect((statSync(pi).mode & 0o777).toString(8)).toBe("600");
      expect(result.stdout + result.stderr).not.toContain("SENTINEL");
    });
  });

  test("OpenCode and Pi logins made inside the container keep their refresh tokens", () => {
    withTempDir((dir) => {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      if (!Bun.which("node")) {
        writeFileSync(join(bin, "node"), `#!/bin/sh\nexec ${shellQuote(process.execPath)} "$@"\n`);
        chmodSync(join(bin, "node"), 0o755);
      }
      const own = { type: "oauth", access: "own", refresh: "own-refresh", expires: 2 };
      const restart = join(dir, "restart.json");
      const mixed = join(dir, "mixed.json");
      const linked = join(dir, "linked.json");
      const unreadable = join(dir, "unreadable.json");
      // A restart with no staged file leaves the container's file as it is.
      writeFileSync(restart, JSON.stringify({ kimi: own }));
      // The host holds only OpenAI; the container's Kimi login is its own.
      writeFileSync(
        mixed,
        JSON.stringify({ kimi: own, openai: { ...own, refresh: "SENTINEL-OLD" } }),
      );
      writeFileSync(unreadable, "not json");
      const source = join(dir, "source");
      mkdirSync(source);
      writeFileSync(
        join(source, "auth.json"),
        JSON.stringify({ openai: { type: "oauth", access: "a", refresh: "", expires: 1 } }),
      );
      // A symlinked source names no providers: the copy skipped it.
      const linkedSource = join(dir, "linked-source");
      mkdirSync(linkedSource);
      symlinkSync(join(source, "auth.json"), join(linkedSource, "auth.json"));
      writeFileSync(linked, JSON.stringify({ kimi: own, openai: own }));
      const result = runShell(
        agentCopyHelperHarness(`
restrict_imported_login ${shellQuote(restart)} pi Pi ${shellQuote(join(dir, "absent"))} auth.json
restrict_imported_login ${shellQuote(mixed)} opencode OpenCode ${shellQuote(source)} auth.json
restrict_imported_login ${shellQuote(linked)} opencode OpenCode ${shellQuote(linkedSource)} auth.json
restrict_imported_login ${shellQuote(unreadable)} pi Pi ${shellQuote(join(dir, "absent"))} auth.json
`),
        { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(restart, "utf8"))).toEqual({ kimi: own });
      expect(JSON.parse(readFileSync(mixed, "utf8"))).toEqual({
        kimi: own,
        openai: { ...own, refresh: "" },
      });
      expect(JSON.parse(readFileSync(linked, "utf8"))).toEqual({ kimi: own, openai: own });
      // With no host file to restrict it against, the container's own file is not judged.
      expect(readFileSync(unreadable, "utf8")).toBe("not json");
      expect(result.stdout + result.stderr).not.toContain("SENTINEL");
    });
  });

  test("imported Codex and Grok logins lose their single-use refresh tokens", () => {
    const entrypoint = read("docker/entrypoint.sh");
    expect(entrypoint).toContain('restrict_imported_login "$temporary_path" claude Claude');
    // Each import is restricted right after it is copied, before any agent runs.
    expect(entrypoint).toMatch(
      /chmod 600 "\$HOME\/\.codex\/auth\.json"[^\n]*\n\s*restrict_imported_login "\$HOME\/\.codex\/auth\.json" codex Codex/,
    );
    expect(entrypoint).toMatch(
      /chmod 600 "\$HOME\/\.grok\/auth\.json"[^\n]*\n\s*restrict_imported_login "\$HOME\/\.grok\/auth\.json" grok Grok/,
    );
    withTempDir((dir) => {
      // The image runs the helper with node; a host without node runs it with Bun.
      const bin = join(dir, "bin");
      mkdirSync(bin);
      if (!Bun.which("node")) {
        writeFileSync(join(bin, "node"), `#!/bin/sh\nexec ${shellQuote(process.execPath)} "$@"\n`);
        chmodSync(join(bin, "node"), 0o755);
      }
      const codex = join(dir, "codex.json");
      const grok = join(dir, "grok.json");
      const broken = join(dir, "broken.json");
      writeFileSync(
        codex,
        JSON.stringify({
          auth_mode: "chatgpt",
          last_refresh: "2026-10-01T00:00:00Z",
          tokens: { access_token: "a", refresh_token: "SENTINEL-CODEX" },
        }),
      );
      writeFileSync(
        grok,
        JSON.stringify({ one: { key: "k", refresh_token: "SENTINEL-GROK" }, two: { key: "j" } }),
      );
      writeFileSync(broken, "SENTINEL-NOT-JSON");
      const result = runShell(
        agentCopyHelperHarness(`
restrict_imported_login ${shellQuote(codex)} codex Codex
restrict_imported_login ${shellQuote(grok)} grok Grok
restrict_imported_login ${shellQuote(broken)} grok Grok
restrict_imported_login ${shellQuote(join(dir, "missing.json"))} grok Grok
`),
        { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
      );

      expect(result.exitCode).toBe(0);
      const restrictedCodex = JSON.parse(readFileSync(codex, "utf8"));
      expect(restrictedCodex.tokens).toEqual({ access_token: "a", refresh_token: "" });
      expect(Date.parse(restrictedCodex.last_refresh)).toBeGreaterThan(Date.now() - 60_000);
      expect(JSON.parse(readFileSync(grok, "utf8"))).toEqual({
        one: { key: "k", refresh_token: "" },
        two: { key: "j" },
      });
      expect((statSync(codex).mode & 0o777).toString(8)).toBe("600");
      expect(() => statSync(broken)).toThrow();
      expect(result.stdout).toContain("removed an unreadable Grok login");
      expect(result.stdout + result.stderr).not.toContain("SENTINEL");
    });
  });

  test("Codex configuration copy helpers skip missing and symlinked allowlist entries", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      mkdirSync(join(source, "sessions"), { recursive: true });
      writeFileSync(join(source, "sessions", "auth.json"), "excluded auth\n");
      writeFileSync(join(source, "sessions", "rollout.jsonl"), "excluded rollout\n");
      symlinkSync(join("sessions", "auth.json"), join(source, "auth.json"));
      symlinkSync("sessions", join(source, "skills"));

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" missing.toml Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" missing Codex
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" auth.json Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Warning: Skipping symlinked Codex file: auth.json");
      expect(result.stdout).toContain("Warning: Skipping symlinked Codex directory: skills");
      expect(result.stdout).toEndWith("continued");
      expect(result.stdout).not.toContain("missing.toml");
      expect(() => statSync(join(destination, "auth.json"))).toThrow();
      expect(() => statSync(join(destination, "skills"))).toThrow();
      expect(() => statSync(join(destination, "sessions"))).toThrow();
    });
  });

  test("Codex directory copy rejects nested absolute symlinks to excluded state", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      const excludedSessions = join(source, "sessions");
      mkdirSync(join(source, "skills", "review"), { recursive: true });
      mkdirSync(excludedSessions, { recursive: true });
      writeFileSync(join(source, "skills", "review", "SKILL.md"), "safe skill\n");
      writeFileSync(join(excludedSessions, "rollout.jsonl"), "excluded rollout\n");
      symlinkSync(excludedSessions, join(source, "skills", "review", "host-sessions"));

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        "Warning: Skipping Codex directory containing symlink: skills",
      );
      expect(result.stdout).not.toContain(excludedSessions);
      expect(result.stdout).toEndWith("continued");
      expect(() => statSync(join(destination, "skills"))).toThrow();
      expect(() => statSync(join(destination, "sessions"))).toThrow();
    });
  });

  test("Codex configuration copy helpers reject symlinked parents of nested allowlist entries", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      mkdirSync(join(source, "sessions", "cache"), { recursive: true });
      writeFileSync(join(source, "sessions", "cache", "rollout.jsonl"), "excluded rollout\n");
      writeFileSync(join(source, "sessions", "config.toml"), "excluded config\n");
      // Only the "plugins" parent is a link; "cache" beneath it is a real
      // directory. A guard that inspects the final component alone walks
      // straight through this into the excluded session state.
      symlinkSync("sessions", join(source, "plugins"));

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" plugins/cache Codex
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" plugins/config.toml Codex
printf "continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Warning: Skipping symlinked Codex directory: plugins/cache");
      expect(result.stdout).toContain(
        "Warning: Skipping symlinked Codex file: plugins/config.toml",
      );
      expect(result.stdout).toEndWith("continued");
      expect(() => statSync(destination)).toThrow();
    });
  });

  test("Codex configuration copy helpers reject destination root, parent, and file symlinks", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const external = join(dir, "external");
      mkdirSync(join(source, "plugins", "cache"), { recursive: true });
      mkdirSync(external);
      writeFileSync(join(source, "auth.json"), "host auth\n");
      writeFileSync(join(source, "config.toml"), "host root config\n");
      writeFileSync(join(source, "plugins", "config.toml"), "host config\n");
      writeFileSync(join(source, "plugins", "cache", "index.json"), "host cache\n");

      const rootLink = join(dir, "destination-root-link");
      symlinkSync(external, rootLink);
      const rootResult = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" auth.json Codex
printf "root-continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: rootLink,
        },
      );
      expect(rootResult.exitCode).toBe(0);
      expect(rootResult.stdout).toContain(
        "Warning: Skipping Codex file with symlinked destination: auth.json",
      );
      expect(rootResult.stdout).toContain("root-continued");
      expect(() => statSync(join(external, "auth.json"))).toThrow();

      const parentDestination = join(dir, "parent-destination");
      const linkedParentTarget = join(dir, "linked-parent-target");
      mkdirSync(parentDestination);
      mkdirSync(linkedParentTarget);
      symlinkSync(linkedParentTarget, join(parentDestination, "plugins"));
      const parentResult = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" plugins/config.toml Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" plugins/cache Codex
printf "parent-continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: parentDestination,
        },
      );
      expect(parentResult.exitCode).toBe(0);
      expect(parentResult.stdout).toContain(
        "Warning: Skipping Codex file with symlinked destination: plugins/config.toml",
      );
      expect(parentResult.stdout).toContain(
        "Warning: Skipping Codex directory with symlinked destination: plugins/cache",
      );
      expect(parentResult.stdout).toContain("parent-continued");
      expect(() => statSync(join(linkedParentTarget, "config.toml"))).toThrow();
      expect(() => statSync(join(linkedParentTarget, "cache"))).toThrow();

      const leafDestination = join(dir, "leaf-destination");
      const linkedAuthTarget = join(dir, "linked-auth-target");
      const linkedConfigTarget = join(dir, "linked-config-target");
      mkdirSync(leafDestination);
      writeFileSync(linkedAuthTarget, "workload data\n");
      writeFileSync(linkedConfigTarget, "workload config\n");
      symlinkSync(linkedAuthTarget, join(leafDestination, "auth.json"));
      symlinkSync(linkedConfigTarget, join(leafDestination, "config.toml"));
      const leafResult = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" auth.json Codex
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" config.toml Codex
printf "leaf-continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: leafDestination,
        },
      );
      expect(leafResult.exitCode).toBe(0);
      expect(leafResult.stdout).toContain(
        "Warning: Skipping Codex file with symlinked destination: auth.json",
      );
      expect(leafResult.stdout).toContain(
        "Warning: Skipping Codex file with symlinked destination: config.toml",
      );
      expect(leafResult.stdout).toContain("leaf-continued");
      expect(readFileSync(linkedAuthTarget, "utf8")).toBe("workload data\n");
      expect(readFileSync(linkedConfigTarget, "utf8")).toBe("workload config\n");
    });
  });

  test("Codex directory copy rejects symlinks nested inside an existing destination", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      const external = join(dir, "external");
      mkdirSync(join(source, "skills", "review"), { recursive: true });
      mkdirSync(join(destination, "skills"), { recursive: true });
      mkdirSync(external);
      writeFileSync(join(source, "skills", "review", "SKILL.md"), "host skill\n");
      writeFileSync(join(external, "preserved.txt"), "workload data\n");
      symlinkSync(external, join(destination, "skills", "review"));

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        "Warning: Skipping Codex directory containing destination symlink: skills",
      );
      expect(result.stdout).toEndWith("continued");
      expect(readFileSync(join(external, "preserved.txt"), "utf8")).toBe("workload data\n");
      expect(() => statSync(join(external, "SKILL.md"))).toThrow();
    });
  });

  test("Codex configuration copy helpers enforce file and directory bounds", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      mkdirSync(join(source, "skills"), { recursive: true });
      writeFileSync(join(source, "config.toml"), "12345");
      writeFileSync(join(source, "skills", "one"), "1");
      writeFileSync(join(source, "skills", "two"), "2");

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" config.toml Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
          AGENT_COPY_MAX_FILE_BYTES: "4",
          AGENT_COPY_MAX_DIRECTORY_ENTRIES: "1",
          AGENT_COPY_MAX_DIRECTORY_KIB: "1024",
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Warning: Skipping oversized Codex file: config.toml");
      expect(result.stdout).toContain("Warning: Skipping oversized Codex directory: skills");
      expect(result.stdout).toEndWith("continued");
      expect(() => statSync(join(destination, "config.toml"))).toThrow();
      expect(() => statSync(join(destination, "skills"))).toThrow();
    });
  });

  test("Codex directory entry inspection stops after the configured bound", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      const fakeBin = join(dir, "fake-bin");
      const visitLog = join(dir, "visited");
      const completionMarker = join(dir, "completed");
      mkdirSync(join(source, "skills"), { recursive: true });
      mkdirSync(fakeBin);
      for (let index = 0; index < 1000; index += 1) {
        writeFileSync(join(source, "skills", `entry-${index.toString().padStart(4, "0")}`), "x");
      }
      writeFileSync(
        join(fakeBin, "find"),
        // One line per entry, as the helper's walk prints them, after the
        // directory itself.
        `#!/bin/bash
/usr/bin/printf 'd 8\\n' || exit 141
for entry in "$AGENT_TEST_SOURCE"/skills/*; do
  if ! /usr/bin/printf 'f 8\\n'; then
    exit 141
  fi
  /usr/bin/printf '%s\\n' "$entry" >> "$CODEX_VISIT_LOG"
done
touch "$CODEX_COMPLETION_MARKER"
`,
      );
      chmodSync(join(fakeBin, "find"), 0o755);

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
        {
          PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
          AGENT_COPY_MAX_DIRECTORY_ENTRIES: "3",
          CODEX_VISIT_LOG: visitLog,
          CODEX_COMPLETION_MARKER: completionMarker,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Warning: Skipping oversized Codex directory: skills");
      expect(result.stdout).toEndWith("continued");
      const visitedCount = readFileSync(visitLog, "utf8").trim().split("\n").length;
      expect(visitedCount).toBeLessThan(1000);
      expect(() => statSync(completionMarker)).toThrow();
      expect(() => statSync(join(destination, "skills"))).toThrow();
    });
  });

  test("Codex directory copy enforces the size cap independently of the entry cap", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      mkdirSync(join(source, "skills"), { recursive: true });
      writeFileSync(join(source, "skills", "big.bin"), "x".repeat(256 * 1024));

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
          // Generous entry cap so only the size cap can reject this directory.
          AGENT_COPY_MAX_DIRECTORY_ENTRIES: "1000",
          AGENT_COPY_MAX_DIRECTORY_KIB: "8",
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Warning: Skipping oversized Codex directory: skills");
      expect(result.stdout).toEndWith("continued");
      expect(() => statSync(join(destination, "skills"))).toThrow();
    });
  });

  test("Codex directory copy counts entries robustly when a filename contains a newline", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      mkdirSync(join(source, "skills"), { recursive: true });
      writeFileSync(join(source, "skills", "plain.md"), "plain\n");
      writeFileSync(join(source, "skills", "new\nline.md"), "newline\n");

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
          // Exactly the real entry count. A line-based count sees four.
          AGENT_COPY_MAX_DIRECTORY_ENTRIES: "2",
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain("Warning");
      expect(result.stdout).toEndWith("continued");
      expect(readFileSync(join(destination, "skills", "plain.md"), "utf8")).toBe("plain\n");
      expect(readFileSync(join(destination, "skills", "new\nline.md"), "utf8")).toBe("newline\n");
    });
  });

  test.skipIf(NO_FIND_PRINTF !== undefined)(
    titleWithSkip(
      "a copied directory starts a handful of processes, not one per check",
      NO_FIND_PRINTF,
    ),
    () => {
      withTempDir((dir) => {
        const source = join(dir, "source");
        const destination = join(dir, "destination");
        const fakeBin = join(dir, "counting-bin");
        const log = join(dir, "started");
        mkdirSync(fakeBin);
        for (const skill of ["one", "two", "three"]) {
          mkdirSync(join(source, "skills", skill, "references"), { recursive: true });
          writeFileSync(join(source, "skills", skill, "SKILL.md"), `${skill}\n`);
          writeFileSync(join(source, "skills", skill, "references", "notes.md"), "notes\n");
        }
        // Every external program the helpers could start logs its name first.
        for (const name of ["find", "awk", "head", "du", "mkdir", "cp", "cat", "printf", "wc"]) {
          const real = Bun.which(name);
          if (!real) continue;
          writeFileSync(
            join(fakeBin, name),
            `#!/bin/sh\necho ${name} >> "$STARTED_LOG"\nexec ${shellQuote(real)} "$@"\n`,
          );
          chmodSync(join(fakeBin, name), 0o755);
        }
        mkdirSync(join(destination, "skills"), { recursive: true });
        const copied = join(dir, "copied");
        writeFileSync(copied, "");

        const result = runShell(
          agentCopyHelperHarness(`
AGENT_INPUT_COPIED_PATHS="$COPIED"
copy_agent_directory_entries "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
          {
            PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            AGENT_TEST_SOURCE: source,
            AGENT_TEST_DESTINATION: destination,
            STARTED_LOG: log,
            COPIED: copied,
          },
        );

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain("Warning");
        expect(
          readFileSync(join(destination, "skills", "two", "references", "notes.md"), "utf8"),
        ).toBe("notes\n");
        const started = readFileSync(log, "utf8").trim().split("\n");
        const count = (name: string) => started.filter((entry) => entry === name).length;
        // The entries walker's own listing, then one walk per directory.
        expect(count("find")).toBe(1 + 3);
        expect(count("awk")).toBe(3);
        expect(count("mkdir")).toBe(3);
        expect(count("cp")).toBe(3);
        expect(count("cat")).toBe(3);
        expect(count("du") + count("head") + count("wc") + count("printf")).toBe(0);
        // About 5 per directory, from about 15 (to-do 6740 (retired), task 3).
        expect(started.length).toBe(1 + 3 * 5);
        // The listing the stamp records is what find lists from the source root.
        const listing = readFileSync(copied, "utf8").split("\0").filter(Boolean).sort();
        expect(listing).toEqual(
          ["one", "two", "three"]
            .flatMap((skill) => [
              `dskills/${skill}`,
              `fskills/${skill}/SKILL.md`,
              `dskills/${skill}/references`,
              `fskills/${skill}/references/notes.md`,
            ])
            .sort(),
        );
      });
    },
  );

  describe("without GNU find's -printf", () => {
    const run = (dir: string, body: string, env: Record<string, string> = {}) => {
      const fakeBin = join(dir, "bsd-bin");
      bsdLikeFind(fakeBin);
      return runShell(agentCopyHelperHarness(body), {
        PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        AGENT_TEST_SOURCE: join(dir, "source"),
        AGENT_TEST_DESTINATION: join(dir, "destination"),
        ...env,
      });
    };

    test("a directory is still copied and listed for the stamp", () => {
      withTempDir((dir) => {
        const source = join(dir, "source");
        for (const skill of ["one", "two"]) {
          mkdirSync(join(source, "skills", skill, "references"), { recursive: true });
          writeFileSync(join(source, "skills", skill, "SKILL.md"), `${skill}\n`);
          writeFileSync(join(source, "skills", skill, "references", "new\nline.md"), "notes\n");
        }
        const copied = join(dir, "copied");
        writeFileSync(copied, "");
        const result = run(
          dir,
          `
AGENT_INPUT_COPIED_PATHS="$COPIED"
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills/one Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills/two Codex
printf "continued"
`,
          // Exactly the entries below skills/one; a line-based count sees one more.
          { COPIED: copied, AGENT_COPY_MAX_DIRECTORY_ENTRIES: "4" },
        );
        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain("Warning");
        expect(result.stdout).toEndWith("continued");
        expect(
          readFileSync(
            join(dir, "destination", "skills", "two", "references", "new\nline.md"),
            "utf8",
          ),
        ).toBe("notes\n");
        const listing = readFileSync(copied, "utf8").split("\0").filter(Boolean).sort();
        expect(listing).toEqual(
          ["one", "two"]
            .flatMap((skill) => [
              `dskills/${skill}`,
              `fskills/${skill}/SKILL.md`,
              `dskills/${skill}/references`,
              `fskills/${skill}/references/new\nline.md`,
            ])
            .sort(),
        );
      });
    });

    test("the entry, link and size bounds still refuse a directory", () => {
      withTempDir((dir) => {
        const source = join(dir, "source");
        mkdirSync(join(source, "many"), { recursive: true });
        for (const name of ["a", "b", "c", "d"]) writeFileSync(join(source, "many", name), "x");
        mkdirSync(join(source, "linked"), { recursive: true });
        symlinkSync(join(dir, "elsewhere"), join(source, "linked", "out"));
        mkdirSync(join(source, "big"), { recursive: true });
        writeFileSync(join(source, "big", "big.bin"), "x".repeat(64 * 1024));
        const result = run(
          dir,
          `
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" many Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" linked Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" big Codex
printf "continued"
`,
          { AGENT_COPY_MAX_DIRECTORY_ENTRIES: "3", AGENT_COPY_MAX_DIRECTORY_KIB: "8" },
        );
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Warning: Skipping oversized Codex directory: many");
        expect(result.stdout).toContain(
          "Warning: Skipping Codex directory containing symlink: linked",
        );
        expect(result.stdout).toContain("Warning: Skipping oversized Codex directory: big");
        expect(result.stdout).toEndWith("continued");
        for (const name of ["many", "linked", "big"]) {
          expect(() => statSync(join(dir, "destination", name))).toThrow();
        }
      });
    });
  });

  test("a copy into a directory that was already there still refuses its links", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      const external = join(dir, "external");
      mkdirSync(join(source, "skills", "one"), { recursive: true });
      writeFileSync(join(source, "skills", "one", "SKILL.md"), "one\n");
      mkdirSync(join(destination, "skills", "one", "nested"), { recursive: true });
      mkdirSync(external);
      symlinkSync(external, join(destination, "skills", "one", "nested", "out"));

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills/one Codex
printf "continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        "Warning: Skipping Codex directory containing destination symlink: skills/one",
      );
      expect(() => statSync(join(destination, "skills", "one", "SKILL.md"))).toThrow();
    });
  });

  test("Codex configuration copy helpers fall back to defaults for non-numeric bounds", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      mkdirSync(join(source, "skills"), { recursive: true });
      writeFileSync(join(source, "config.toml"), "config\n");
      writeFileSync(join(source, "skills", "SKILL.md"), "skill\n");

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" config.toml Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
          AGENT_COPY_MAX_FILE_BYTES: "not-a-number",
          AGENT_COPY_MAX_DIRECTORY_ENTRIES: "many",
          AGENT_COPY_MAX_DIRECTORY_KIB: "1e6",
        },
      );

      expect(result.exitCode).toBe(0);
      // Without the fallbacks the comparisons would be a `test` usage error, so
      // an empty stderr is what proves the defaults took effect.
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toContain("Warning");
      expect(result.stdout).toEndWith("continued");
      expect(readFileSync(join(destination, "config.toml"), "utf8")).toBe("config\n");
      expect(readFileSync(join(destination, "skills", "SKILL.md"), "utf8")).toBe("skill\n");
    });
  });

  test("Codex configuration copy warnings reach the progress file the terminal replays", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      const progressFile = join(dir, "entrypoint-progress");
      mkdirSync(join(source, "sessions"), { recursive: true });
      writeFileSync(join(source, "sessions", "auth.json"), "excluded auth\n");
      symlinkSync(join("sessions", "auth.json"), join(source, "auth.json"));
      writeFileSync(progressFile, "");

      const result = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" auth.json Codex
printf "continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
          PROGRESS_FILE: progressFile,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toEndWith("continued");
      const progress = readFileSync(progressFile, "utf8");
      expect(progress).toContain("Warning: Skipping symlinked Codex file: auth.json");
      expect(progress).not.toContain("excluded auth");
    });
  });

  test("Codex configuration copy failures warn and do not stop startup", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const destination = join(dir, "destination");
      mkdirSync(join(source, "skills"), { recursive: true });
      mkdirSync(destination);
      writeFileSync(join(source, "auth.json"), "auth\n");
      writeFileSync(join(source, "skills", "SKILL.md"), "skill\n");
      mkdirSync(join(destination, "auth.json"));
      writeFileSync(join(destination, "skills"), "destination conflict\n");

      const conflictResult = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" auth.json Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: destination,
        },
      );

      expect(conflictResult.exitCode).toBe(0);
      expect(conflictResult.stdout).toContain("destination is a directory");
      expect(conflictResult.stdout).toContain("destination is not a directory");
      expect(conflictResult.stdout).toEndWith("continued");

      const blockedDestination = join(dir, "blocked-destination");
      writeFileSync(blockedDestination, "not a directory\n");
      const mkdirResult = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" auth.json Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
        {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: blockedDestination,
        },
      );

      expect(mkdirResult.exitCode).toBe(0);
      expect(mkdirResult.stdout).toContain(
        "Failed to create destination for Codex file: auth.json",
      );
      expect(mkdirResult.stdout).toContain(
        "Failed to create destination for Codex directory: skills",
      );
      expect(mkdirResult.stdout).toEndWith("continued");

      const fakeBin = join(dir, "fake-bin");
      const copyFailureDestination = join(dir, "copy-failure-destination");
      mkdirSync(fakeBin);
      writeFileSync(join(fakeBin, "cp"), "#!/bin/sh\nexit 1\n");
      chmodSync(join(fakeBin, "cp"), 0o755);
      const copyResult = runShell(
        agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" auth.json Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
        {
          PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_DESTINATION: copyFailureDestination,
        },
      );

      expect(copyResult.exitCode).toBe(0);
      expect(copyResult.stdout).toContain("Warning: Failed to copy Codex file: auth.json");
      expect(copyResult.stdout).toContain("Warning: Failed to copy Codex directory: skills");
      expect(copyResult.stdout).toEndWith("continued");
    });
  });

  test("Codex configuration copy inspection failures warn and skip the entry", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      mkdirSync(join(source, "skills"), { recursive: true });
      writeFileSync(join(source, "auth.json"), "auth\n");
      writeFileSync(join(source, "skills", "SKILL.md"), "skill\n");

      // Shadow one real binary at a time so each inspection step fails on its
      // own; a failed summary may still print a plausible total, so the size
      // cap has to be driven by the exit status rather than the output.
      function pathWithFake(name: string, script: string): string {
        const fakeBin = join(dir, `fake-${name}`);
        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(join(fakeBin, name), script);
        chmodSync(join(fakeBin, name), 0o755);
        return `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`;
      }

      function run(name: string, script: string, destinationName: string) {
        const destination = join(dir, destinationName);
        const result = runShell(
          agentCopyHelperHarness(`
copy_agent_file "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" auth.json Codex
copy_agent_directory "$AGENT_TEST_SOURCE" "$AGENT_TEST_DESTINATION" skills Codex
printf "continued"
`),
          {
            PATH: pathWithFake(name, script),
            AGENT_TEST_SOURCE: source,
            AGENT_TEST_DESTINATION: destination,
          },
        );
        return { result, destination };
      }

      const wcFailure = run("wc", "#!/bin/sh\nexit 1\n", "wc-destination");
      expect(wcFailure.result.exitCode).toBe(0);
      expect(wcFailure.result.stdout).toContain("Warning: Failed to inspect Codex file: auth.json");
      expect(wcFailure.result.stdout).toEndWith("continued");
      expect(() => statSync(join(wcFailure.destination, "auth.json"))).toThrow();

      const findFailure = run("find", "#!/bin/sh\nexit 1\n", "find-destination");
      expect(findFailure.result.exitCode).toBe(0);
      expect(findFailure.result.stdout).toContain(
        "Warning: Failed to inspect Codex directory: skills",
      );
      expect(() => statSync(join(findFailure.destination, "skills"))).toThrow();

      // The walk's summary (entries, links, blocks) comes from awk.
      const awkFailure = run("awk", "#!/bin/sh\nprintf '0 0 0'\nexit 1\n", "awk-destination");
      expect(awkFailure.result.exitCode).toBe(0);
      expect(awkFailure.result.stdout).toContain(
        "Warning: Failed to inspect Codex directory: skills",
      );
      expect(() => statSync(join(awkFailure.destination, "skills"))).toThrow();

      for (const summary of ["unknown 0 0", "1 0", "1 0 2e3", ""]) {
        const nonNumeric = run(
          "awk",
          `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${summary}'\n`,
          `awk-summary-${summary.replaceAll(" ", "-") || "empty"}`,
        );
        expect(nonNumeric.result.exitCode).toBe(0);
        expect(nonNumeric.result.stdout).toContain(
          "Warning: Failed to inspect Codex directory: skills",
        );
        expect(nonNumeric.result.stdout).toEndWith("continued");
        expect(() => statSync(join(nonNumeric.destination, "skills"))).toThrow();
      }
    });
  });

  test("Codex setup copies the complete allowlist, secures auth, and excludes plugin runtime state", () => {
    withTempDir((dir) => {
      const source = join(dir, "source");
      const home = join(dir, "home");
      const destination = join(home, ".codex");
      const marker = join(dir, "account-marker");
      writeFileSync(marker, "previous-account", { mode: 0o600 });
      const files = [
        "auth.json",
        "config.toml",
        "AGENTS.md",
        "hooks.json",
        "models_cache.json",
        ".codex-global-state.json",
        "cloud-config-bundle-cache.json",
        "cloud-requirements-cache.json",
      ];
      const directories = ["rules", "skills", "prompts", "vendor_imports", "plugins/cache"];
      // The import is restricted after copying, so auth.json must be a login.
      const contents = (file: string) =>
        file === "auth.json" ? '{"OPENAI_API_KEY":"auth.json"}' : `${file}\n`;
      mkdirSync(source, { recursive: true });
      for (const file of files) {
        writeFileSync(join(source, file), contents(file), { mode: 0o644 });
      }
      for (const directory of directories) {
        mkdirSync(join(source, directory), { recursive: true });
        writeFileSync(join(source, directory, "copied.txt"), `${directory}\n`);
      }
      mkdirSync(join(source, "plugins", ".plugin-appserver"), { recursive: true });
      writeFileSync(join(source, "plugins", ".plugin-appserver", "host-binary"), "excluded\n");
      mkdirSync(join(source, "sessions"), { recursive: true });
      writeFileSync(join(source, "sessions", "rollout.jsonl"), "excluded\n");

      const entrypoint = join(repoRoot, "docker", "entrypoint.sh");
      const result = runShell(
        `
set -e
log_progress() { :; }
eval "$(sed -n '/^agent_copy_warn() {/,/^}$/p; /^report_agent_copy_skips() {/,/^}$/p; /^agent_source_path_has_symlink() {/,/^}$/p; /^agent_destination_path_has_symlink() {/,/^}$/p; /^agent_input_[a-z_]*() {/,/^}$/p; /^import_agent_input() {/,/^}$/p; /^forget_unchanged_agent_login() {/,/^}$/p; /^remember_agent_login() {/,/^}$/p; /^copy_agent_file() {/,/^}$/p; /^copy_agent_directory() {/,/^}$/p; /^copy_agent_directory_entries() {/,/^}$/p; /^restrict_imported_login() {/,/^}$/p' ${shellQuote(entrypoint)})"
codex_setup="$(sed -n '/^# Set up Codex configuration$/,/^log_progress "Codex configuration ready"$/p' ${shellQuote(entrypoint)} | sed "s#/codex-home#\\$AGENT_TEST_SOURCE#g; s#/tmp/orkestrator-codex-account#\\$AGENT_TEST_MARKER#g")"
eval "$codex_setup"
`,
        {
          HOME: home,
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
          AGENT_TEST_MARKER: marker,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(readFileSync(marker, "utf8")).toBe("unstaged");
      expect(statSync(marker).mode & 0o777).toBe(0o600);
      for (const file of files) {
        expect(readFileSync(join(destination, file), "utf8")).toBe(contents(file));
      }
      for (const directory of directories) {
        expect(readFileSync(join(destination, directory, "copied.txt"), "utf8")).toBe(
          `${directory}\n`,
        );
      }
      expect(statSync(join(destination, "auth.json")).mode & 0o777).toBe(0o600);
      expect(() => statSync(join(destination, "plugins", ".plugin-appserver"))).toThrow();
      expect(() => statSync(join(destination, "sessions"))).toThrow();
    });
  });

  test("Grok setup copies portable inputs while leaving its runtime home writable", () => {
    withTempDir((dir) => {
      const grokSource = join(dir, "grok-home");
      const grokConfig = join(dir, "grok-config");
      const home = join(dir, "home");

      mkdirSync(join(grokSource, "hooks"), { recursive: true });
      mkdirSync(join(grokSource, "skills"), { recursive: true });
      mkdirSync(join(grokSource, "sessions"), { recursive: true });
      const contents = (file: string) =>
        file === "auth.json" ? '{"login":{"key":"auth.json"}}' : `${file}\n`;
      for (const file of ["auth.json", "config.toml", "trusted_folders.toml", "agent_id"]) {
        writeFileSync(join(grokSource, file), contents(file), { mode: 0o644 });
      }
      writeFileSync(join(grokSource, "hooks", "hook.sh"), "hook\n");
      writeFileSync(join(grokSource, "skills", "skill.md"), "grok skill\n");
      writeFileSync(join(grokSource, "sessions", "host-session.json"), "excluded\n");
      mkdirSync(grokConfig, { recursive: true });
      writeFileSync(join(grokConfig, "settings.json"), '{"portable":true}\n');

      const entrypoint = join(repoRoot, "docker", "entrypoint.sh");
      const result = runShell(
        agentCopyHelperHarness(`
grok_setup="$(sed -n '/^# Set up Grok configuration./,/^log_progress "Grok configuration ready"$/p' ${shellQuote(entrypoint)} | sed "s#/grok-home#\\$AGENT_TEST_GROK_HOME#g; s#/grok-config#\\$AGENT_TEST_GROK_CONFIG#g")"
[ -n "$grok_setup" ] || { echo "harness failed to extract the Grok block"; exit 9; }
eval "$grok_setup"
`),
        {
          HOME: home,
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_GROK_HOME: grokSource,
          AGENT_TEST_GROK_CONFIG: grokConfig,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      for (const file of ["auth.json", "config.toml", "trusted_folders.toml", "agent_id"]) {
        expect(readFileSync(join(home, ".grok", file), "utf8")).toBe(contents(file));
      }
      expect(statSync(join(home, ".grok", "auth.json")).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(home, ".grok", "hooks", "hook.sh"), "utf8")).toBe("hook\n");
      expect(readFileSync(join(home, ".grok", "skills", "skill.md"), "utf8")).toBe("grok skill\n");
      expect(readFileSync(join(home, ".config", "grok", "settings.json"), "utf8")).toBe(
        '{"portable":true}\n',
      );
      expect(() => statSync(join(home, ".grok", "sessions"))).toThrow();

      // The home is an ordinary directory created under HOME, not a read-only
      // bind mount target, so Grok can create the session state ACP needs.
      writeFileSync(join(home, ".grok", "runtime-write"), "ok\n");
    });
  });

  test("Grok names every dropped entry, including its whole-mount config", () => {
    withTempDir((dir) => {
      const grokSource = join(dir, "grok-home");
      const grokConfig = join(dir, "grok-config");
      const outside = join(dir, "outside");
      const home = join(dir, "home");

      mkdirSync(join(outside, "real"), { recursive: true });
      writeFileSync(join(outside, "real", "leaked.md"), "host-only\n");

      // An oversized file sits next to the allowlist, plus a link inside
      // ~/.config/grok, which is copied whole rather than per entry.
      mkdirSync(grokSource, { recursive: true });
      writeFileSync(join(grokSource, "auth.json"), '{"login":{"key":"auth.json"}}');
      writeFileSync(join(grokSource, "config.toml"), "x".repeat(64), { mode: 0o644 });
      mkdirSync(grokConfig, { recursive: true });
      writeFileSync(join(grokConfig, "settings.json"), '{"portable":true}\n');
      symlinkSync(join(outside, "real"), join(grokConfig, "linked"));

      const entrypoint = join(repoRoot, "docker", "entrypoint.sh");
      const result = runShell(
        agentCopyHelperHarness(`
grok_setup="$(sed -n '/^# Set up Grok configuration./,/^log_progress "Grok configuration ready"$/p' ${shellQuote(entrypoint)} | sed "s#/grok-home#\\$AGENT_TEST_GROK_HOME#g; s#/grok-config#\\$AGENT_TEST_GROK_CONFIG#g")"
eval "$grok_setup"
`),
        {
          HOME: home,
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          // Small enough that the 64-byte config.toml above trips the file cap,
          // while every other fixture file stays comfortably under it.
          AGENT_COPY_MAX_FILE_BYTES: "32",
          AGENT_TEST_GROK_HOME: grokSource,
          AGENT_TEST_GROK_CONFIG: grokConfig,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");

      expect(result.stdout).toContain("Skipping oversized Grok file: config.toml");
      // The mount is copied whole, so the entry the helper walks is ".". A
      // summary reading "NOT copied into this container: ." would name nothing
      // the user could act on.
      expect(result.stdout).toContain(
        "Grok host config NOT copied into this container: config.toml, .config/grok",
      );
      expect(result.stdout).not.toContain("container: .\n");

      // Dropping one entry does not cost the others, and no link was followed.
      expect(readFileSync(join(home, ".grok", "auth.json"), "utf8")).toBe(
        '{"login":{"key":"auth.json"}}',
      );
      expect(() => statSync(join(home, ".grok", "config.toml"))).toThrow();
      // The whole-directory helper is all-or-nothing, so the link takes the
      // portable sibling with it rather than resolving out of the mount.
      expect(() => statSync(join(home, ".config", "grok", "settings.json"))).toThrow();
      expect(() => statSync(join(home, ".config", "grok", "linked"))).toThrow();
    });
  });

  test("Claude setup block copies the allowlist, skips history, and drops only the symlinked command", () => {
    withTempDir((dir) => {
      const source = join(dir, "claude-config");
      const home = join(dir, "home");
      const outside = join(dir, "outside");
      mkdirSync(join(source, "commands"), { recursive: true });
      mkdirSync(join(source, "projects"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(source, "CLAUDE.md"), "global instructions\n");
      writeFileSync(join(source, "settings.local.json"), '{"local":true}\n');
      writeFileSync(join(source, "history.jsonl"), '{"display":"secret prompt"}\n');
      writeFileSync(join(source, "daemon.log"), "log\n");
      writeFileSync(
        join(source, ".credentials.json"),
        '{"claudeAiOauth":{"accessToken":"from-mount"}}',
      );
      writeFileSync(join(source, "commands", "kept.md"), "kept\n");
      writeFileSync(join(outside, "secret.md"), "host content outside the tree\n");
      symlinkSync(join(outside, "secret.md"), join(source, "commands", "linked.md"));
      writeFileSync(join(source, "projects", "host.jsonl"), "host state\n");

      const entrypoint = join(repoRoot, "docker", "entrypoint.sh");
      const result = runShell(
        agentCopyHelperHarness(`
claude_setup="$(sed -n '/^log_progress "Setting up Claude Code configuration..."$/,/^log_progress "Claude Code configuration ready"$/p' ${shellQuote(entrypoint)} | sed "s#/claude-config#\\$AGENT_TEST_SOURCE#g")"
[ -n "$claude_setup" ] || { echo "harness failed to extract the Claude block"; exit 9; }
eval "$claude_setup"
`),
        {
          HOME: home,
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_SOURCE: source,
        },
      );

      expect(result.exitCode).toBe(0);
      // The allowlisted config lands in the container home.
      expect(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8")).toBe(
        "global instructions\n",
      );
      expect(readFileSync(join(home, ".claude", "settings.local.json"), "utf8")).toBe(
        '{"local":true}\n',
      );
      // settings.json is rewritten by the block with the container's own settings.
      expect(readFileSync(join(home, ".claude", "settings.json"), "utf8")).toContain(
        "bypassPermissions",
      );
      // No backend sync has run, so the mounted credential is the fallback source.
      expect(readFileSync(join(home, ".claude", ".credentials.json"), "utf8")).toContain(
        "from-mount",
      );
      expect(statSync(join(home, ".claude", ".credentials.json")).mode & 0o777).toBe(0o600);
      // The real command survives; only the symlinked one is skipped.
      expect(readFileSync(join(home, ".claude", "commands", "kept.md"), "utf8")).toBe("kept\n");
      expect(() => statSync(join(home, ".claude", "commands", "linked.md"))).toThrow();
      expect(() => statSync(join(home, ".claude", "commands", "secret.md"))).toThrow();
      // Host history and per-project transcripts never enter the container. The
      // entrypoint itself creates an empty `projects` scratch dir for Claude, so
      // it is the host's per-project content that must be absent, not the dir.
      for (const excluded of ["history.jsonl", "daemon.log"]) {
        expect(() => statSync(join(home, ".claude", excluded))).toThrow();
      }
      expect(() => statSync(join(home, ".claude", "projects", "host.jsonl"))).toThrow();
      // The per-entry skip is surfaced in the consolidated summary.
      expect(result.stdout).toContain("commands/linked.md");
    });
    // The block runs the whole copy-helper set, dozens of short processes. It
    // takes the shared default budget (tests/default-test-timeout.ts), a hang
    // watchdog, so a starved runner cannot fail it (flake 0160).
  });

  test("OpenCode setup block merges user config and copies only the login", () => {
    withTempDir((dir) => {
      const config = join(dir, "opencode-config");
      const data = join(dir, "opencode-data");
      const state = join(dir, "opencode-state");
      const model = join(dir, "opencode-model");
      const home = join(dir, "home");
      const outside = join(dir, "outside");
      mkdirSync(join(config, "plugin"), { recursive: true });
      mkdirSync(join(config, "node_modules", "some-dep"), { recursive: true });
      mkdirSync(join(data, "storage"), { recursive: true });
      mkdirSync(join(data, "snapshot"), { recursive: true });
      mkdirSync(join(data, "log"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(config, "opencode.json"), '{"config":true}\n');
      writeFileSync(join(config, "plugin", "custom.ts"), "export default {}\n");
      writeFileSync(join(config, "node_modules", "some-dep", "binary.node"), "mach-o\n");
      writeFileSync(
        join(data, "auth.json"),
        JSON.stringify({
          opencode: { type: "api", key: "k" },
          openai: { type: "oauth", access: "a", refresh: "r", expires: 1 },
        }),
        { mode: 0o600 },
      );
      writeFileSync(join(data, "account.json"), '{"account":"test"}\n');
      writeFileSync(join(data, "opencode.db"), "x".repeat(1024 * 1024));
      writeFileSync(join(data, "storage", "kept.json"), "kept\n");
      writeFileSync(join(data, "snapshot", "kept.json"), "kept\n");
      writeFileSync(join(outside, "leaked.json"), "outside\n");
      symlinkSync(join(outside, "leaked.json"), join(data, "storage", "linked.json"));
      writeFileSync(join(data, "log", "huge.log"), "runtime log\n");

      const entrypoint = join(repoRoot, "docker", "entrypoint.sh");
      const result = runShell(
        agentCopyHelperHarness(`
opencode_setup="$(sed -n '/^log_progress "Setting up OpenCode configuration..."$/,/^log_progress "OpenCode configuration ready"$/p' ${shellQuote(entrypoint)} | sed "s#/opencode-config#\\$AGENT_TEST_CONFIG#g; s#/opencode-data#\\$AGENT_TEST_DATA#g; s#/opencode-state#\\$AGENT_TEST_STATE#g; s#/opencode-model.json#\\$AGENT_TEST_MODEL.json#g")"
[ -n "$opencode_setup" ] || { echo "harness failed to extract the OpenCode block"; exit 9; }
eval "$opencode_setup"
`),
        {
          HOME: home,
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          AGENT_TEST_CONFIG: config,
          AGENT_TEST_DATA: data,
          AGENT_TEST_STATE: state,
          AGENT_TEST_MODEL: model,
        },
      );

      expect(result.exitCode).toBe(0);
      // User-authored config merges; Mach-O node_modules is the one exclusion.
      expect(readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8")).toBe(
        '{"config":true}\n',
      );
      expect(readFileSync(join(home, ".config", "opencode", "plugin", "custom.ts"), "utf8")).toBe(
        "export default {}\n",
      );
      expect(() => statSync(join(home, ".config", "opencode", "node_modules"))).toThrow();
      // Credential rides the mount, access-only; the multi-GB session database does not.
      expect(
        JSON.parse(readFileSync(join(home, ".local", "share", "opencode", "auth.json"), "utf8")),
      ).toEqual({
        opencode: { type: "api", key: "k" },
        openai: { type: "oauth", access: "a", refresh: "", expires: 1 },
      });
      // Nothing else in the data directory reaches the container: OpenCode
      // never reads a host's snapshot/, storage/ or account.json there.
      for (const excluded of ["opencode.db", "account.json", "storage", "snapshot", "log"]) {
        expect(() => statSync(join(home, ".local", "share", "opencode", excluded))).toThrow();
      }
    });
  });

  test("workspace setup exits early when a prior setup already completed", () => {
    const setup = read("docker/workspace-setup.sh");
    const completionGuard = setup.indexOf("if [ -f /tmp/.workspace-setup-complete ]; then");
    const cloneBlock = setup.indexOf('if [ -n "$GIT_URL" ] && { [ ! -d "/workspace/.git" ] ||');

    expect(completionGuard).toBeGreaterThan(0);
    expect(cloneBlock).toBeGreaterThan(completionGuard);
    expect(setup).toContain("Workspace already set up.");
    expect(setup).toContain("exit 0");
  });

  test("container native launch paths source the captured runtime environment", () => {
    const backend = [
      read("apps/backend/src/core/commands/registry-servers.ts"),
      read("apps/backend/src/core/commands/servers.ts"),
      read("apps/backend/src/core/containers/scripts.ts"),
      read("apps/backend/src/core/commands/containers.ts"),
    ].join("\n");

    // Some launch paths inline the start script, others delegate to a shared
    // `*_START_COMMAND` constant. Resolve the constant body so the invariant is
    // enforced regardless of which form a given command uses.
    function startCommandConstant(name: string): string {
      const marker = `const ${name} = \``;
      const start = backend.indexOf(marker);
      expect(start).toBeGreaterThan(0);
      const bodyStart = start + marker.length;
      const end = backend.indexOf("`", bodyStart);
      expect(end).toBeGreaterThan(bodyStart);
      return backend.slice(bodyStart, end);
    }

    // Bridges that need an auth token delegate the whole start sequence to a
    // `startContainer*Server` helper, so the script lives there rather than in
    // the register block. Fold the helper body in the same way.
    function startHelperBody(name: string): string {
      const marker = `function ${name}(`;
      const start = backend.indexOf(marker);
      expect(start).toBeGreaterThan(0);
      // Helpers are top-level, so the next top-level declaration ends the body.
      const nextDeclaration = backend
        .slice(start + 1)
        .search(/\n(?:export )?(?:async )?function \w+\(|\n(?:export )?const \w+ = /);
      return nextDeclaration === -1
        ? backend.slice(start)
        : backend.slice(start, start + 1 + nextDeclaration);
    }

    // OpenCode's container server (2.x) is started by `opencode2/container-server-lifecycle.ts`
    // from one of two scripts: the launcher's preparation and the login-shell start.
    for (const file of [
      "apps/backend/src/core/opencode2/container-launch.ts",
      "apps/backend/src/core/opencode2/container-server.ts",
    ]) {
      const script = read(file);
      expect(script).toContain("source /usr/local/bin/orkestrator-runtime-env.sh");
      expect(script).toContain("orkestrator_source_runtime_env");
    }

    const commands = ["start_claude_server", "start_codex_server"];

    for (const command of commands) {
      // Bridge-backed starts register through `registerBridgeStart`, which
      // wraps `register` with the bridge's start lifecycle. Each registers
      // with its contract definition (`startOpencodeServerCommand`, plan
      // item 7009) or, before it had one, by name.
      const definition = `${command.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase())}Command`;
      const start = backend.search(
        new RegExp(`\\bregister(?:BridgeStart)?\\((?:"${command}"|${definition}\\b)`),
      );
      expect(start).toBeGreaterThan(0);
      // Bound the block at the next register(...) call, regardless of its
      // indentation, so these assertions can only be satisfied by THIS
      // command's block and never leak into a neighbouring one.
      const nextRegister = backend.slice(start + 1).search(/\n\s*register(?:BridgeStart)?\(/);
      const registerBlock =
        nextRegister === -1 ? backend.slice(start) : backend.slice(start, start + 1 + nextRegister);
      // If the block references a shared start-command constant or delegates to
      // a start helper, fold that body into the searchable text.
      const referencedConstant = registerBlock.match(/[A-Z0-9_]+_START_COMMAND/);
      const referencedHelper = registerBlock.match(/startContainer\w+Server/);
      let block = registerBlock;
      if (referencedConstant) {
        block += `\n${startCommandConstant(referencedConstant[0])}`;
      }
      if (referencedHelper) {
        block += `\n${startHelperBody(referencedHelper[0])}`;
      }
      expect(block).toContain("source /usr/local/bin/orkestrator-runtime-env.sh");
      expect(block).toContain("orkestrator_source_runtime_env");
    }
  });

  test("runtime helper prepends existing directories without duplicating PATH entries", () => {
    withTempDir((dir) => {
      const helper = join(repoRoot, "docker/runtime-env.sh");
      const home = join(dir, "home");
      const localBin = join(home, ".local", "bin");
      const bunBin = join(home, ".bun", "bin");
      mkdirSync(localBin, { recursive: true });
      mkdirSync(bunBin, { recursive: true });

      const result = runShell(
        `
          . ${shellQuote(helper)}
          PATH="/usr/bin:/bin"
          orkestrator_prepend_path ${shellQuote(localBin)}
          orkestrator_prepend_path ${shellQuote(localBin)}
          orkestrator_add_common_runtime_paths
          printf "%s" "$PATH"
        `,
        {
          HOME: home,
          PATH: "/usr/bin:/bin",
          ORKESTRATOR_RUNTIME_ENV_FILE: join(dir, "runtime-env.sh"),
          ORKESTRATOR_BASH_ENV_FILE: join(dir, "bash-env.sh"),
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      const entries = result.stdout.split(":");
      expect(entries.filter((entry) => entry === localBin)).toHaveLength(1);
      expect(entries.filter((entry) => entry === bunBin)).toHaveLength(1);
      expect(entries).toContain("/usr/bin");
      expect(entries).toContain("/bin");
    });
  });

  test("runtime helper puts mise shims before image binaries without displacing caller paths", () => {
    withTempDir((dir) => {
      const helper = join(repoRoot, "docker/runtime-env.sh");
      const home = join(dir, "home");
      const callerBin = join(dir, "project", "node_modules", ".bin");
      const miseData = join(home, ".local", "share", "mise");
      const miseShims = join(miseData, "shims");
      mkdirSync(callerBin, { recursive: true });
      mkdirSync(miseShims, { recursive: true });

      const result = runShell(
        `
          . ${shellQuote(helper)}
          export MISE_DATA_DIR=${shellQuote(miseData)}
          export PATH=${shellQuote(`${callerBin}:/usr/local/bin:/usr/bin:/bin`)}
          orkestrator_source_runtime_env
          printf "%s" "$PATH"
        `,
        {
          HOME: home,
          PATH: "/usr/bin:/bin",
          ORKESTRATOR_RUNTIME_ENV_FILE: join(dir, "runtime-env.sh"),
          ORKESTRATOR_BASH_ENV_FILE: join(dir, "bash-env.sh"),
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      const entries = result.stdout.split(":");
      expect(entries.indexOf(callerBin)).toBeLessThan(entries.indexOf(miseShims));
      expect(entries.indexOf(miseShims)).toBeLessThan(entries.indexOf("/usr/local/bin"));
      expect(entries.filter((entry) => entry === miseShims)).toHaveLength(1);
    });
  });

  test("runtime helper captures and sources only whitelisted path variables", () => {
    withTempDir((dir) => {
      const helper = join(repoRoot, "docker/runtime-env.sh");
      const home = join(dir, "home");
      const snapshot = join(dir, "runtime-env.sh");
      const cargoHome = join(home, "cargo home's");
      const bunInstall = join(home, ".bun");
      const miseData = join(home, "mise-data");
      const miseShims = join(home, "mise shims");
      mkdirSync(join(cargoHome, "bin"), { recursive: true });
      mkdirSync(join(bunInstall, "bin"), { recursive: true });
      mkdirSync(miseShims, { recursive: true });

      const result = runShell(
        `
          . ${shellQuote(helper)}
          export CARGO_HOME=${shellQuote(cargoHome)}
          export BUN_INSTALL=${shellQuote(bunInstall)}
          export MISE_DATA_DIR=${shellQuote(miseData)}
          export MISE_SHIMS_DIR=${shellQuote(miseShims)}
          export SECRET_TOKEN="do-not-capture"
          export PATH="/usr/bin:/bin"
          orkestrator_capture_runtime_env
          unset CARGO_HOME BUN_INSTALL MISE_DATA_DIR MISE_SHIMS_DIR SECRET_TOKEN
          export PATH="/usr/bin:/bin"
          orkestrator_source_runtime_env
          printf "cargo=%s\\nbun=%s\\nmise_data=%s\\nmise_shims=%s\\npath=%s\\nsecret=%s\\n" "$CARGO_HOME" "$BUN_INSTALL" "$MISE_DATA_DIR" "$MISE_SHIMS_DIR" "$PATH" "\${SECRET_TOKEN:-}"
        `,
        {
          HOME: home,
          PATH: "/usr/bin:/bin",
          ORKESTRATOR_RUNTIME_ENV_FILE: snapshot,
          ORKESTRATOR_BASH_ENV_FILE: join(dir, "bash-env.sh"),
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain(`cargo=${cargoHome}`);
      expect(result.stdout).toContain(`bun=${bunInstall}`);
      expect(result.stdout).toContain(`mise_data=${miseData}`);
      expect(result.stdout).toContain(`mise_shims=${miseShims}`);
      expect(result.stdout).toContain(`${cargoHome}/bin`);
      expect(result.stdout).toContain(`${bunInstall}/bin`);
      expect(result.stdout).toContain(miseShims);
      expect(result.stdout).toContain("secret=");

      const captured = readFileSync(snapshot, "utf8");
      expect(captured).toContain("# orkestrator-runtime-env: v3");
      expect(captured).toContain("orkestrator_append_path ");
      expect(captured).not.toContain("export PATH=");
      expect(captured).toContain('if [ -z "${CARGO_HOME:-}" ]; then');
      expect(captured).toContain("    export CARGO_HOME");
      expect(captured).toContain('if [ -z "${BUN_INSTALL:-}" ]; then');
      expect(captured).toContain("    export BUN_INSTALL");
      expect(captured).toContain('if [ -z "${MISE_DATA_DIR:-}" ]; then');
      expect(captured).toContain("    export MISE_DATA_DIR");
      expect(captured).toContain('if [ -z "${MISE_SHIMS_DIR:-}" ]; then');
      expect(captured).toContain("    export MISE_SHIMS_DIR");
      expect(captured).toContain('if [ -z "${BASH_ENV:-}" ]; then');
      expect(captured).toContain("    export BASH_ENV");
      expect(captured).not.toContain("SECRET_TOKEN");
      expect(captured).not.toContain("do-not-capture");
    });
  });

  test("runtime helper applies the backend-managed GitHub credential override", () => {
    withTempDir((dir) => {
      const helper = join(repoRoot, "docker/runtime-env.sh");
      const credentialFile = join(dir, "github-token");
      writeFileSync(credentialFile, "host-gh-token", { mode: 0o600 });

      const selected = runShell(
        `
          . ${shellQuote(helper)}
          export GITHUB_TOKEN="stale-container-token"
          export GH_TOKEN="stale-container-token"
          export GITHUB_PERSONAL_ACCESS_TOKEN="stale-mcp-token"
          orkestrator_source_runtime_env
          printf "%s|%s|%s" "$GITHUB_TOKEN" "$GH_TOKEN" "$GITHUB_PERSONAL_ACCESS_TOKEN"
        `,
        {
          HOME: join(dir, "home"),
          PATH: "/usr/bin:/bin",
          ORKESTRATOR_RUNTIME_ENV_FILE: join(dir, "runtime-env.sh"),
          ORKESTRATOR_BASH_ENV_FILE: join(dir, "bash-env.sh"),
          ORKESTRATOR_GITHUB_CREDENTIAL_FILE: credentialFile,
        },
      );
      expect(selected.exitCode).toBe(0);
      expect(selected.stdout).toBe("host-gh-token|host-gh-token|host-gh-token");

      writeFileSync(credentialFile, "", { mode: 0o600 });
      const cleared = runShell(
        `
          . ${shellQuote(helper)}
          export GITHUB_TOKEN="stale-container-token"
          export GH_TOKEN="stale-container-token"
          export GITHUB_PERSONAL_ACCESS_TOKEN="stale-mcp-token"
          orkestrator_source_runtime_env
          printf "%s|%s|%s" "\${GITHUB_TOKEN:-}" "\${GH_TOKEN:-}" "\${GITHUB_PERSONAL_ACCESS_TOKEN:-}"
        `,
        {
          HOME: join(dir, "home"),
          PATH: "/usr/bin:/bin",
          ORKESTRATOR_RUNTIME_ENV_FILE: join(dir, "runtime-env.sh"),
          ORKESTRATOR_BASH_ENV_FILE: join(dir, "bash-env.sh"),
          ORKESTRATOR_GITHUB_CREDENTIAL_FILE: credentialFile,
        },
      );
      expect(cleared.exitCode).toBe(0);
      expect(cleared.stdout).toBe("||");
    });
  });

  test("runtime helper distinguishes a missing credential file from an unreadable authoritative file", () => {
    withTempDir((dir) => {
      const helper = join(repoRoot, "docker/runtime-env.sh");
      const credentialFile = join(dir, "github-token");
      const baseEnv = {
        HOME: join(dir, "home"),
        PATH: "/usr/bin:/bin",
        ORKESTRATOR_RUNTIME_ENV_FILE: join(dir, "runtime-env.sh"),
        ORKESTRATOR_BASH_ENV_FILE: join(dir, "bash-env.sh"),
        ORKESTRATOR_GITHUB_CREDENTIAL_FILE: credentialFile,
      };

      const missing = runShell(
        `
          . ${shellQuote(helper)}
          export GITHUB_TOKEN="inherited-token"
          export GH_TOKEN="inherited-token"
          orkestrator_source_runtime_env
          printf "%s|%s" "$GITHUB_TOKEN" "$GH_TOKEN"
        `,
        baseEnv,
      );
      expect(missing.exitCode).toBe(0);
      expect(missing.stdout).toBe("inherited-token|inherited-token");

      writeFileSync(credentialFile, "unreadable-token", { mode: 0o600 });
      const failingBin = join(dir, "failing-bin");
      mkdirSync(failingBin);
      writeFileSync(join(failingBin, "cat"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      const unreadable = runShell(
        `
          . ${shellQuote(helper)}
          export GITHUB_TOKEN="inherited-token"
          export GH_TOKEN="inherited-token"
          orkestrator_source_runtime_env
          printf "%s|%s" "\${GITHUB_TOKEN:-}" "\${GH_TOKEN:-}"
        `,
        { ...baseEnv, PATH: `${failingBin}:/usr/bin:/bin` },
      );
      expect(unreadable.exitCode).toBe(0);
      expect(unreadable.stdout).toBe("|");
      expect(unreadable.stderr).toBe("");
    });
  });

  test("runtime helper preserves caller PATH additions in non-interactive bash", () => {
    withTempDir((dir) => {
      const bashCheck = Bun.spawnSync({
        cmd: ["sh", "-c", "command -v bash"],
        stdout: "pipe",
        stderr: "pipe",
      });
      if (bashCheck.exitCode !== 0) {
        return;
      }

      const helper = join(repoRoot, "docker/runtime-env.sh");
      const home = join(dir, "home");
      const snapshot = join(dir, "runtime-env.sh");
      const bashEnv = join(dir, "bash-env.sh");
      const callerBin = join(dir, "node_modules", ".bin");
      const fakebin = join(callerBin, "fakebin");
      const bunInstall = join(home, ".bun");
      const overrideBunInstall = join(dir, "override-bun");
      const oldBun = join(bunInstall, "bin", "bun");
      const overrideBun = join(overrideBunInstall, "bin", "bun");
      mkdirSync(callerBin, { recursive: true });
      mkdirSync(join(bunInstall, "bin"), { recursive: true });
      mkdirSync(join(overrideBunInstall, "bin"), { recursive: true });
      writeFileSync(fakebin, "#!/bin/sh\nprintf FOUND\n");
      writeFileSync(oldBun, "#!/bin/sh\nprintf OLD_BUN\n");
      writeFileSync(overrideBun, "#!/bin/sh\nprintf OVERRIDE_BUN\n");
      chmodSync(fakebin, 0o755);
      chmodSync(oldBun, 0o755);
      chmodSync(overrideBun, 0o755);
      writeFileSync(
        bashEnv,
        `. ${shellQuote(helper)} 2>/dev/null || true\norkestrator_source_runtime_env 2>/dev/null || true\n`,
      );

      const result = runShell(
        `
          . ${shellQuote(helper)}
          export BUN_INSTALL=${shellQuote(bunInstall)}
          export PATH="/usr/bin:/bin"
          orkestrator_capture_runtime_env
          CALLER_BIN=${shellQuote(callerBin)}
          export CALLER_BIN
          PATH="$CALLER_BIN:/usr/bin:/bin" BUN_INSTALL=${shellQuote(overrideBunInstall)} bash -c '
            first="\${PATH%%:*}"
            [ "$first" = "$CALLER_BIN" ] || { printf "first=%s\\n" "$first"; exit 22; }
            fakebin
            printf "\\nbun=%s\\n" "$BUN_INSTALL"
            command -v bun
            bun
          '
        `,
        {
          HOME: home,
          PATH: "/usr/bin:/bin",
          ORKESTRATOR_RUNTIME_ENV_FILE: snapshot,
          ORKESTRATOR_BASH_ENV_FILE: bashEnv,
          BASH_ENV: bashEnv,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(`FOUND\nbun=${overrideBunInstall}\n${overrideBun}\nOVERRIDE_BUN`);
    });
  });

  test("runtime helper migrates old snapshots without clobbering caller PATH", () => {
    withTempDir((dir) => {
      const helper = join(repoRoot, "docker/runtime-env.sh");
      const snapshot = join(dir, "runtime-env.sh");
      const bashEnv = join(dir, "bash-env.sh");
      const callerBin = join(dir, "caller", "bin");
      const oldBin = join(dir, "old", "bin");
      const oldTool = join(oldBin, "old-tool");
      mkdirSync(callerBin, { recursive: true });
      mkdirSync(oldBin, { recursive: true });
      writeFileSync(oldTool, "#!/bin/sh\nprintf OLD\n");
      chmodSync(oldTool, 0o755);
      writeFileSync(
        snapshot,
        [
          "# Generated by Orkestrator. Do not edit.",
          `export PATH=${shellQuote(`${oldBin}:/usr/bin:/bin`)}`,
          `export BUN_INSTALL=${shellQuote(join(dir, "old-bun"))}`,
          "",
        ].join("\n"),
      );

      const result = runShell(
        `
          . ${shellQuote(helper)}
          CALLER_BIN=${shellQuote(callerBin)}
          export CALLER_BIN
          PATH="$CALLER_BIN:/usr/bin:/bin"
          BUN_INSTALL="/override-bun"
          export BUN_INSTALL
          orkestrator_source_runtime_env
          first="\${PATH%%:*}"
          [ "$first" = "$CALLER_BIN" ] || { printf "first=%s\\n" "$first"; exit 22; }
          command -v old-tool
          printf "bun=%s\\n" "$BUN_INSTALL"
        `,
        {
          HOME: join(dir, "home"),
          PATH: "/usr/bin:/bin",
          ORKESTRATOR_RUNTIME_ENV_FILE: snapshot,
          ORKESTRATOR_BASH_ENV_FILE: bashEnv,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(`${oldTool}\nbun=/override-bun\n`);

      const migrated = readFileSync(snapshot, "utf8");
      expect(migrated).toContain("# orkestrator-runtime-env: v3");
      expect(migrated).not.toContain("export PATH=");
    });
  });

  test("runtime helper falls back to caller paths when legacy snapshot migration fails", () => {
    withTempDir((dir) => {
      const helper = join(repoRoot, "docker/runtime-env.sh");
      const snapshot = join(dir, "runtime-env.sh");
      const bashEnv = join(dir, "bash-env.sh");
      const bunInstall = join(dir, "override-bun");
      const bunPath = join(bunInstall, "bin", "bun");
      mkdirSync(join(bunInstall, "bin"), { recursive: true });
      writeFileSync(bunPath, "#!/bin/sh\nprintf FALLBACK_BUN\n");
      chmodSync(bunPath, 0o755);
      writeFileSync(snapshot, "if true; then\n");

      const result = runShell(
        `
          . ${shellQuote(helper)}
          BUN_INSTALL=${shellQuote(bunInstall)}
          export BUN_INSTALL
          PATH="/usr/bin:/bin"
          orkestrator_source_runtime_env
          command -v bun
          bun
        `,
        {
          HOME: join(dir, "home"),
          PATH: "/usr/bin:/bin",
          ORKESTRATOR_RUNTIME_ENV_FILE: snapshot,
          ORKESTRATOR_BASH_ENV_FILE: bashEnv,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(`${bunPath}\nFALLBACK_BUN`);

      const snapshotContents = readFileSync(snapshot, "utf8");
      expect(snapshotContents).not.toContain("# orkestrator-runtime-env: v3");
    });
  });

  test("runtime helper creates a bash env file with expected contents and permissions", () => {
    withTempDir((dir) => {
      const helper = join(repoRoot, "docker/runtime-env.sh");
      const bashEnv = join(dir, "bash-env.sh");

      const result = runShell(
        `
          . ${shellQuote(helper)}
          orkestrator_source_runtime_env
          first="$BASH_ENV"
          orkestrator_source_runtime_env
          printf "%s\\n%s" "$first" "$BASH_ENV"
        `,
        {
          HOME: join(dir, "home"),
          PATH: "/usr/bin:/bin",
          ORKESTRATOR_RUNTIME_ENV_FILE: join(dir, "runtime-env.sh"),
          ORKESTRATOR_BASH_ENV_FILE: bashEnv,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(`${bashEnv}\n${bashEnv}`);

      const contents = readFileSync(bashEnv, "utf8");
      expect(contents).toContain(". /usr/local/bin/orkestrator-runtime-env.sh");
      expect(contents).toContain("orkestrator_source_runtime_env");
      expect(statSync(bashEnv).mode & 0o777).toBe(0o644);
    });
  });

  test("runtime helper makes bash login commands restore captured PATH", () => {
    withTempDir((dir) => {
      const bashCheck = Bun.spawnSync({
        cmd: ["sh", "-c", "command -v bash"],
        stdout: "pipe",
        stderr: "pipe",
      });
      if (bashCheck.exitCode !== 0) {
        return;
      }

      const helper = join(repoRoot, "docker/runtime-env.sh");
      const home = join(dir, "home");
      const bunBin = join(home, ".bun", "bin");
      const bashEnv = join(dir, "bash-env.sh");
      // A name no host has: a login shell puts the system directories first, so
      // a host with its own /usr/local/bin/bun would answer for "bun".
      const toolName = "orkestrator-captured-path-tool";
      const toolPath = join(bunBin, toolName);
      mkdirSync(bunBin, { recursive: true });
      writeFileSync(toolPath, "#!/bin/sh\nprintf tool\n");
      chmodSync(toolPath, 0o755);
      // The generated file sources the helper from the image's /usr/local/bin,
      // which a host has not got. Without it nothing is restored after an
      // /etc/profile that resets PATH, as Debian's does.
      writeFileSync(
        bashEnv,
        `. ${shellQuote(helper)} 2>/dev/null || true\norkestrator_source_runtime_env 2>/dev/null || true\n`,
      );

      const result = runShell(
        `
          . ${shellQuote(helper)}
          export PATH="/usr/bin:/bin"
          orkestrator_source_runtime_env
          bash -lc 'command -v ${toolName}'
        `,
        {
          HOME: home,
          PATH: "/usr/bin:/bin",
          ORKESTRATOR_RUNTIME_ENV_FILE: join(dir, "runtime-env.sh"),
          ORKESTRATOR_BASH_ENV_FILE: bashEnv,
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout.trim()).toBe(toolPath);
    });
  });

  test("workspace setup shell pattern reloads zshrc PATH changes between setup steps", () => {
    withTempDir((dir) => {
      const zshCheck = Bun.spawnSync({
        cmd: ["sh", "-c", "command -v zsh"],
        stdout: "pipe",
        stderr: "pipe",
      });
      if (zshCheck.exitCode !== 0) {
        return;
      }

      const helper = join(repoRoot, "docker/runtime-env.sh");
      const home = join(dir, "home");
      const toolHome = join(home, ".new-tool");
      const toolBin = join(toolHome, "bin");
      mkdirSync(toolBin, { recursive: true });
      const toolPath = join(toolBin, "new-tool");
      writeFileSync(toolPath, "#!/bin/sh\nprintf new-tool\n");
      chmodSync(toolPath, 0o755);
      writeFileSync(
        join(home, ".zshrc"),
        `export NEW_TOOL_HOME=${shellQuote(toolHome)}\nexport PATH="$NEW_TOOL_HOME/bin:$PATH"\n`,
      );

      const command = [
        `source ${shellQuote(helper)} 2>/dev/null || true`,
        "orkestrator_source_runtime_env 2>/dev/null || true",
        "source ~/.zshrc 2>/dev/null || true",
        "orkestrator_add_common_runtime_paths 2>/dev/null || true",
        "command -v new-tool",
      ].join("; ");

      const result = Bun.spawnSync({
        cmd: ["zsh", "-lc", command],
        env: {
          HOME: home,
          PATH: "/usr/bin:/bin",
          ORKESTRATOR_RUNTIME_ENV_FILE: join(dir, "runtime-env.sh"),
          ORKESTRATOR_BASH_ENV_FILE: join(dir, "bash-env.sh"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stderr.toString()).toBe("");
      expect(result.stdout.toString().trim()).toBe(toolPath);
    });
  });
});
